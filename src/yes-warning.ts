import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { configPath, readTradeSettings, type TradeSettings, type UnreadableConfig } from "./account-config.js";
import type { AuthContext } from "./context.js";
import { writeJsonFile } from "./credentials.js";
import { isPlainObject } from "./objects.js";
import type { Writer } from "./output.js";

/** Which accounts, and whether `allow_real_with_yes: true`, the `--yes` warning has been shown for. */
interface YesWarned {
  accounts: string[];
  all: boolean;
}

/** The state file next to the config file: `yes-warned.json` in the published build, `yes-warned.<environment>.json` in any other. */
export function yesWarnedPath(auth: AuthContext): string {
  return join(auth.configDir, auth.environment === "production" ? "yes-warned.json" : `yes-warned.${auth.environment}.json`);
}

/** Deletes the `--yes` warning state, so the warning shows again; returns false when the file can't be deleted. */
export function resetYesWarned(auth: AuthContext): boolean {
  try {
    rmSync(yesWarnedPath(auth), { force: true });
    return true;
  } catch {
    return false;
  }
}

/** Reads the trade settings for a real-account command and forgets what `allow_real_with_yes` no longer allows, even when the command is then refused. */
export function readSettingsForgettingYes(auth: AuthContext): TradeSettings | UnreadableConfig {
  const settings = readTradeSettings(auth);
  if (!("unreadablePath" in settings)) updateWarned(auth, settings);
  return settings;
}

/** Forgets what `allow_real_with_yes` no longer allows, then warns once on stderr when `--yes` trades on a newly allowed account; never fails the command. */
export function warnYesOnce(auth: AuthContext, settings: TradeSettings, accountId: string, yes: boolean, stderr: Writer): void {
  updateWarned(auth, settings, yes ? { accountId, stderr } : undefined);
}

function updateWarned(auth: AuthContext, settings: TradeSettings, yes?: { accountId: string; stderr: Writer }): void {
  const path = yesWarnedPath(auth);
  const before = readWarned(path);
  const allowed = settings.allowRealWithYes;
  const after: YesWarned = {
    accounts: before.accounts.filter((id) => Array.isArray(allowed) && allowed.includes(id)),
    all: before.all && allowed === true,
  };
  if (yes && allowed === true && !after.all) {
    yes.stderr.write(allAccountsWarning(configPath(auth)));
    after.all = true;
  } else if (yes && Array.isArray(allowed) && allowed.includes(yes.accountId) && !after.accounts.includes(yes.accountId)) {
    yes.stderr.write(accountWarning(yes.accountId, configPath(auth)));
    after.accounts.push(yes.accountId);
  }
  if (JSON.stringify(after) === JSON.stringify(before)) return;
  try {
    writeJsonFile(auth.configDir, path, after);
  } catch {
    // The warning shows again next time, which is safer than blocking the trade.
  }
}

function accountWarning(id: string, path: string): string {
  return (
    `Warning: --yes is placing real-money trades on ${id} without asking.\n` +
    "Scripts and AI agents using this setting can lose all the money in this\n" +
    `account. To stop it, remove ${id} from allow_real_with_yes in\n` +
    `${path}. This warning shows once.\n`
  );
}

function allAccountsWarning(path: string): string {
  return (
    "Warning: --yes is placing real-money trades on all your real accounts without\n" +
    "asking. Scripts and AI agents using --yes can lose all the money in these\n" +
    `accounts. To stop it, set allow_real_with_yes to false in ${path}. This\n` +
    "warning shows once.\n"
  );
}

/** The state file, or no warning given when it is missing, can't be read or isn't the expected shape. */
function readWarned(path: string): YesWarned {
  try {
    const state: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (
      isPlainObject(state) &&
      Array.isArray(state.accounts) &&
      state.accounts.every((id) => typeof id === "string") &&
      typeof state.all === "boolean"
    ) {
      return { accounts: state.accounts as string[], all: state.all };
    }
  } catch {
    // Read as no warning given.
  }
  return { accounts: [], all: false };
}
