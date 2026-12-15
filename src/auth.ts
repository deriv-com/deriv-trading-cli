import type { Command } from "commander";
import { INVALID_STAKE, NO_STAKE_LIMIT, configPath, describeConfig, resetConfig, stakeLimitInEffect, type AccountSetting } from "./account-config.js";
import { accountListData, listAccounts, resolveAccount, type Account } from "./accounts.js";
import type { CommandDeps } from "./command-deps.js";
import type { AuthContext, Environment } from "./context.js";
import {
  credentialsPath,
  deleteCredential,
  readCredential,
  secretTokens,
  storedCredentials,
  writeCredential,
  type Credential,
  type CredentialSource,
} from "./credentials.js";
import { CliError } from "./errors.js";
import { ExitCode } from "./exit-codes.js";
import { noClientId, notSignedIn, withTimeout } from "./gateway.js";
import { CALLBACK_REDIRECT, browserLogin, revokeOrWarn, revokeToken } from "./oauth.js";
import { writeData, writeSummary, type OutputFormat, type Row, type Writer } from "./output.js";
import { successLine } from "./style.js";
import type { JsonValue } from "./raw-json.js";
import { CURRENCY } from "./real-money-card.js";
import { afterDone } from "./secrets.js";
import { withCredentialLock, withCredentialLockIfWritable } from "./token-refresh.js";
import { resetYesWarned, yesWarnedPath } from "./yes-warning.js";

export function addAuthCommand(program: Command, { io, format, context }: CommandDeps): void {
  const { auth } = context;
  const group = program.command("auth").description("Sign in to Deriv, check your sign-in, or sign out.");

  group
    .command("login")
    .description("Sign in through your browser.")
    .action(async () => {
      if (auth.clientId === undefined) throw noClientId();
      const failed = resetSettings(auth);
      if (failed.length > 0) {
        throw new CliError(
          ExitCode.Unexpected,
          `Couldn't reset your settings in ${failed.join(" and ")}, so you weren't signed in. Delete the file, or make its folder writable, then run \`deriv auth login\` again.`,
        );
      }
      const store = async (credential: Credential, interrupted: AbortSignal) => {
        const accounts = await listAccounts(auth, credential, context.timeoutMs, io.stderr, interrupted).catch((error: unknown) => {
          if (interrupted.aborted) throw error;
          if (error instanceof CliError && error.exitCode !== ExitCode.Unauthorized && error.exitCode !== ExitCode.Forbidden) return undefined;
          throw error;
        });
        const { previous, kept, source } = await withCredentialLock(auth, context.timeoutMs, interrupted, async () => {
          const previous = await storedCredentials(auth);
          const source = await writeCredential(auth, credential, io.stderr);
          return { previous, source, kept: new Set([...secretTokens(credential), ...(await storedCredentials(auth)).flatMap(secretTokens)]) };
        });
        const replaced = [...new Set(previous.flatMap(secretTokens))].filter((token) => !kept.has(token));
        await Promise.all(replaced.map((token) => revokeToken(auth, token, withTimeout(context.timeoutMs, interrupted))));
        return { credential, accounts, source };
      };
      const signedIn = await browserLogin(context, (url) => openSignIn(auth, url, io.stderr), store, io.stderr);
      const { credential, accounts, source } = signedIn;
      const summary = signInSummary(auth, accounts);
      const risk = RISK_LINES.map((line) => `${line}\n`).join("");
      afterDone(
        () => {
          if (format === "table") {
            io.stdout.write(summary.lines.map((line) => `${line}\n`).join(""));
          } else {
            writeData({ ...statusRecord(auth.environment, source, credential), ...summary.fields }, format, io.stdout);
            io.stderr.write(risk);
          }
        },
        `${SIGNED_IN_NOTE}${risk}`,
        io.stderr,
      );
    });

  group
    .command("status")
    .description("Check that you're signed in, and show where your token is stored, its scopes, and when your sign-in expires.")
    .action(async () => {
      const credential = await readCredential(auth, io.stderr);
      if (credential === undefined) throw notSignedIn();
      const listData = await accountListData(auth, credential, context.timeoutMs, io.stderr);
      const first: [string, string][] = [["Signed in", "yes"]];
      if (Array.isArray(listData) && listData.length === 0) first.push(["Options accounts", NO_ACCOUNTS_YET]);
      writeStatus(auth, `${deriv(auth)} sign-in`, first, credential.source, credential, format, io.stdout);
    });

  group
    .command("logout")
    .summary("Sign out of Deriv on this computer.")
    .description(
      "Revoke your access token and refresh token on the Deriv sign-in server, then delete them from this computer. A revoked token may keep working until it expires.",
    )
    .action(async () => {
      const deletedFrom = await withCredentialLockIfWritable(auth, context.timeoutMs, undefined, () =>
        deleteCredential(
          auth,
          (stored) => revokeOrWarn(auth, [...new Set(stored.flatMap(secretTokens))], AbortSignal.timeout(context.timeoutMs), io.stderr),
          io.stderr,
        ),
      );
      for (const path of resetSettings(auth)) {
        io.stderr.write(`Warning: couldn't reset your settings in ${path}. Delete the file to go back to the defaults.\n`);
      }
      if (format !== "table") {
        writeData({ signedIn: false, environment: auth.environment }, format, io.stdout);
      } else {
        const stores = deletedFrom.map((source) => `${source === "keychain" ? "the " : ""}${sourceName(auth, source)}`);
        const deleted = stores.length > 0 ? ` Deleted the ${stores.length > 1 ? "tokens" : "token"} from ${stores.join(" and ")}.` : "";
        io.stdout.write(`${successLine(`✓ Signed out of ${deriv(auth)}.${deleted}`, io.stdout)}\n`);
      }
    });
}

/** Resets the config file to `{}` and deletes the `yes-warned` state file; returns the paths that couldn't be reset. */
function resetSettings(auth: AuthContext): string[] {
  const failed: string[] = [];
  if (!resetConfig(auth)) failed.push(configPath(auth));
  if (!resetYesWarned(auth)) failed.push(yesWarnedPath(auth));
  return failed;
}

/** Tells the user to sign in in the browser before opening it, then prints the URL if it doesn't open. */
async function openSignIn(auth: AuthContext, url: string, stderr: Writer): Promise<void> {
  stderr.write("Waiting for you to sign in in the browser… Press Ctrl+C to cancel.\n");
  if (auth.environment === "staging") {
    stderr.write(
      `If the browser shows an error instead of the Deriv sign-in page, check that the app allows the redirect ${CALLBACK_REDIRECT} and the requested scopes.\n`,
    );
  }
  await auth.openBrowser(url).catch(() => void stderr.write(`Open this URL in your browser to sign in:\n${url}\n`));
}

const NO_ACCOUNTS_YET = "none yet. Create a demo one with `deriv accounts create --type demo`.";

const SIGNED_IN_NOTE =
  "You're signed in, but the Deriv API's reply holds a secret, so the CLI won't print the sign-in summary. Run `deriv auth status` to see it.\n";

/** The lines every sign-in ends with; in JSON output they go to stderr. */
const RISK_LINES = [
  "You could lose all the money in your trading accounts. Only keep what you",
  "can afford to lose. This is not investment advice.",
  "Risk disclosure: https://deriv.com/terms-and-conditions/risk-disclosure",
];

/** The sign-in summary's table lines and the fields it adds to the JSON record; `accounts` is undefined when the list couldn't be read. */
function signInSummary(auth: AuthContext, accounts: Account[] | undefined): { lines: string[]; fields: Row } {
  const path = configPath(auth);
  const unknown = `unknown: fix the config file ${path}`;
  const config = describeConfig(auth);
  const rows: [string, string][] = [];
  let defaultAccount: string | null = null;
  if (accounts === undefined) {
    rows.push(["Default account:", "unknown. Run `deriv accounts list` to see your accounts."]);
  } else if (accounts.length === 0) {
    rows.push(["Options accounts:", NO_ACCOUNTS_YET]);
  } else {
    const choice = resolveAccount(auth, accounts);
    if ("account" in choice) defaultAccount = choice.account.id;
    const text =
      "account" in choice
        ? `${choice.account.id} (${choice.account.type})`
        : choice.reason === "unreadable-config"
          ? unknown
          : "none chosen. Run `deriv accounts use <id>` to choose one.";
    rows.push(["Default account:", text]);
  }
  if ("unreadablePath" in config) {
    rows.push(["Real-money trading:", unknown], ["Trades with --yes:", unknown], ["Real stake limit:", unknown]);
  } else {
    const { realTrading, allowRealWithYes, maxStake } = config.trade;
    rows.push(
      ["Real-money trading:", realTrading === false ? `off   (turn on in ${path})` : settingText(realTrading)],
      ["Trades with --yes:", settingText(allowRealWithYes)],
      ["Real stake limit:", stakeLimitLine(stakeLimitInEffect(maxStake), path, sharedCurrency(accounts))],
    );
  }
  const value = (key: string): JsonValue =>
    "unreadablePath" in config ? null : (config.settings.find((setting) => setting.key === key)?.value ?? null);
  return {
    lines: [
      `Signed in to ${deriv(auth)}`,
      "This CLI can trade on your accounts, including real money.",
      ...rows.map(([label, text]) => `  ${label.padEnd(21)}${text}`),
      ...RISK_LINES,
    ],
    fields: {
      default_account: defaultAccount,
      real_trading: value("real_trading"),
      allow_real_with_yes: value("allow_real_with_yes"),
      max_stake: value("max_stake"),
    },
  };
}

/** `off`, `on for all real accounts`, or `on for <id>, <id> and <id> only`. */
function settingText(setting: AccountSetting): string {
  if (setting === false) return "off";
  if (setting === true) return "on for all real accounts";
  const ids = setting.length === 1 ? setting[0] : `${setting.slice(0, -1).join(", ")} and ${setting.at(-1)}`;
  return `on for ${ids} only`;
}

function stakeLimitLine(limit: ReturnType<typeof stakeLimitInEffect>, path: string, currency: string | undefined): string {
  if (limit === NO_STAKE_LIMIT) return "no limit";
  if (limit === INVALID_STAKE) return `invalid: fix "max_stake" in ${path}`;
  return currency === undefined ? `${limit} per trade, in each account's currency` : `${limit} ${currency} per trade`;
}

/** The currency every active account shares, when it is a plain currency code. */
function sharedCurrency(accounts: Account[] | undefined): string | undefined {
  const currencies = new Set((accounts ?? []).filter((account) => account.active).map((account) => account.record.currency));
  const [only] = currencies;
  return currencies.size === 1 && typeof only === "string" && CURRENCY.test(only) ? only : undefined;
}

type Expiring = Pick<Credential, "scopes" | "expiresAt" | "refreshToken" | "refreshExpiresAt">;

/** When the sign-in ends: the refresh token's expiry when one is stored, else the access token's. */
function signInExpiry({ refreshToken, refreshExpiresAt, expiresAt }: Expiring): string | null {
  return refreshToken !== undefined ? (refreshExpiresAt ?? null) : expiresAt;
}

/** The status record `login` and `status` print; it takes the credential's scopes and expiry, never its token. */
function statusRecord(environment: Environment, source: CredentialSource, credential: Expiring): Row {
  return { signedIn: true, environment, source, scopes: credential.scopes, expiresAt: signInExpiry(credential) };
}

/** Prints the status record, or in a table a heading and rows that leave out what isn't known. */
function writeStatus(
  auth: AuthContext,
  heading: string,
  first: [string, string][],
  source: CredentialSource,
  credential: Expiring,
  format: OutputFormat,
  out: Writer,
): void {
  if (format !== "table") return writeData(statusRecord(auth.environment, source, credential), format, out);
  const rows: [string, string][] = [...first, ["Stored in", sourceName(auth, source)]];
  if (credential.scopes.length > 0) rows.push(["Scopes", credential.scopes.join(", ")]);
  const expiry = signInExpiry(credential);
  if (expiry !== null) rows.push(["Expires", formatExpiry(expiry, auth.timeZone)]);
  writeSummary(heading, rows, out);
}

/** Names the product in a table heading, adding the environment only in a staging build. */
function deriv(auth: AuthContext): string {
  return auth.environment === "staging" ? "Deriv (staging)" : "Deriv";
}

/** Where a token is stored, as the summaries name it: `OS keychain` or the credentials file's path. */
function sourceName(auth: AuthContext, source: CredentialSource): string {
  return source === "keychain" ? "OS keychain" : credentialsPath(auth);
}

/** Formats an ISO time in `timeZone`, or in UTC when ICU can't resolve it, as `3 Dec 2026, 10:07 UTC`; returns it unchanged when it isn't a valid time. */
function formatExpiry(iso: string, timeZone: string): string {
  const time = new Date(iso);
  if (Number.isNaN(time.getTime())) return iso;
  const formatIn = (zone: string) =>
    new Intl.DateTimeFormat("en-GB", {
      day: "numeric",
      month: "short",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
      timeZone: zone,
      timeZoneName: "short",
    });
  let format: Intl.DateTimeFormat;
  try {
    format = formatIn(timeZone);
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    format = formatIn("UTC");
  }
  const parts = format.formatToParts(time);
  const part = (type: Intl.DateTimeFormatPartTypes) => parts.find((each) => each.type === type)?.value ?? "";
  return `${part("day")} ${part("month")} ${part("year")}, ${part("hour")}:${part("minute")} ${part("timeZoneName")}`;
}
