import { Option, type Command } from "commander";
import {
  UnreadableConfigError,
  checkConfigSavable,
  readSavedAccount,
  readTradeSettings,
  unreadableConfigText,
  writeDefaultAccount,
  type ConfigProblem,
} from "./account-config.js";
import type { CommandDeps } from "./command-deps.js";
import type { AuthContext } from "./context.js";
import { readCredential, type FoundCredential } from "./credentials.js";
import { CliError, usage } from "./errors.js";
import { ExitCode } from "./exit-codes.js";
import { GatewayStatusError, gatewayData, notSignedIn, type GatewayCredential } from "./gateway.js";
import { bufferWriter, writeData, type Row, type Writer } from "./output.js";
import { successLine } from "./style.js";
import { toRow, toRows, unreadableReply } from "./public-api.js";
import type { JsonValue } from "./raw-json.js";
import { afterDone, checkWriter } from "./secrets.js";
import { README_URL, onFor } from "./trade-safety.js";
import { hasUnsafe } from "./unsafe-text.js";

export const ACCOUNTS_PATH = "/trading/v1/options/accounts";

export interface Account {
  id: string;
  type: string;
  active: boolean;
  /** The account as the API sent it. */
  record: Row;
}

/** The global options every command can read with `optsWithGlobals()`. */
export interface GlobalOptions {
  account?: string;
}

/** Reads the token as `deriv auth status` does, or fails with "Not signed in". */
export async function signedIn(auth: AuthContext, stderr: Writer): Promise<FoundCredential> {
  const credential = await readCredential(auth, stderr);
  if (credential === undefined) throw notSignedIn();
  return credential;
}

/** The error for a command that needs an account when the user has no Options accounts. */
export const NO_ACCOUNTS = "This Deriv user has no Options accounts yet. Create one with `deriv accounts create --type demo`.";

/** Fetches the client's accounts, in the order the API sent them; a `404` means the user has none. */
export async function listAccounts(
  auth: AuthContext,
  credential: GatewayCredential,
  timeoutMs: number,
  stderr: Writer,
  signal?: AbortSignal,
): Promise<Account[]> {
  return accountsFrom(await accountListData(auth, credential, timeoutMs, stderr, signal));
}

/** The account list reply's `data`, or an empty list for a `404`, which means the user has no Options accounts. */
export async function accountListData(
  auth: AuthContext,
  credential: GatewayCredential,
  timeoutMs: number,
  stderr: Writer,
  signal?: AbortSignal,
): Promise<JsonValue | undefined> {
  try {
    return await gatewayData(auth, credential, { method: "GET", path: ACCOUNTS_PATH, timeoutMs, stderr, ...(signal !== undefined && { signal }) });
  } catch (error) {
    if (error instanceof GatewayStatusError && error.status === 404) return [];
    throw error;
  }
}

/** Reads the accounts from the account list's `data`, failing as unreadable when it isn't a list of accounts or an ID holds a control or format character. */
function accountsFrom(data: JsonValue | undefined): Account[] {
  return toRows(data).map((record) => {
    const { account_id: id, account_type: type, status } = record;
    if (typeof id !== "string" || typeof type !== "string" || hasUnsafe(id) || hasUnsafe(type)) throw unreadableReply();
    return { id, type, active: status === "active", record };
  });
}

/** The chosen account, or why there is none. */
export type AccountChoice =
  | { account: Account }
  | { reason: "no-accounts" | "requested-not-found" | "no-demo" }
  | { reason: "saved-inactive"; id: string }
  | { reason: "unreadable-config"; path: string; problem: ConfigProblem }
  | { reason: "several-demos"; ids: string[] };

/** Chooses `requested`, then the saved default, then the only active demo account, reading `config.json` at most once. */
export function resolveAccount(auth: AuthContext, accounts: Account[], requested?: string): AccountChoice {
  if (accounts.length === 0) return { reason: "no-accounts" };
  const active = accounts.filter((account) => account.active);
  if (requested !== undefined) {
    const found = active.find((account) => account.id === requested);
    return found === undefined ? { reason: "requested-not-found" } : { account: found };
  }
  const saved = readSavedAccount(auth);
  if ("unreadablePath" in saved) return { reason: "unreadable-config", path: saved.unreadablePath, problem: saved.problem };
  if (saved.id !== undefined) {
    const found = active.find((account) => account.id === saved.id);
    return found === undefined ? { reason: "saved-inactive", id: saved.id } : { account: found };
  }
  const demos = active.filter((account) => account.type === "demo");
  const [only] = demos;
  if (only === undefined) return { reason: "no-demo" };
  if (demos.length > 1) return { reason: "several-demos", ids: demos.map((account) => account.id) };
  return { account: only };
}

/** The account `resolveAccount` chooses; each failure is a usage error, except no accounts and an unreadable `config.json` (exit `1`). */
export function chooseAccount(auth: AuthContext, accounts: Account[], requested?: string): Account {
  const choice = resolveAccount(auth, accounts, requested);
  if ("account" in choice) return choice.account;
  throw choiceError(choice);
}

function choiceError(choice: Exclude<AccountChoice, { account: Account }>): CliError {
  switch (choice.reason) {
    case "no-accounts":
      return new CliError(ExitCode.Unexpected, NO_ACCOUNTS);
    case "requested-not-found":
      return usage("No active account has the ID given with --account. Run `deriv accounts list` to see your accounts.");
    case "saved-inactive":
      return usage(
        `The account ${choice.id} saved with \`deriv accounts use\` isn't active. Run \`deriv accounts use\` with another account, or pass --account.`,
      );
    case "unreadable-config":
      return new UnreadableConfigError(choice.path, choice.problem);
    case "no-demo":
      return usage("You have no active demo account. Run `deriv accounts create --type demo` to create one.");
    case "several-demos":
      return usage(`You have several active demo accounts: ${choice.ids.join(", ")}. Choose one with --account <id> or \`deriv accounts use <id>\`.`);
  }
}

/** Warns on stderr, when it's a terminal, that `account` is a real account. */
export function realBanner(account: Pick<Account, "id" | "type">, auth: AuthContext, stderr: Writer): void {
  if (account.type === "real" && auth.terminal.stderr) stderr.write(`Using REAL account ${account.id}: real money.\n`);
}

/** Signs in, lists the accounts, chooses one with `requested` and warns about a real one in a terminal. */
export async function signedInAccount(
  auth: AuthContext,
  stderr: Writer,
  timeoutMs: number,
  requested?: string,
): Promise<{ credential: FoundCredential; account: Account }> {
  const credential = await signedIn(auth, stderr);
  const accounts = await listAccounts(auth, credential, timeoutMs, stderr);
  const account = chooseAccount(auth, accounts, requested);
  realBanner(account, auth, stderr);
  return { credential, account };
}

/** `row` with `account_id` and `account_type` first, dropping any same-named field it has. */
export function withAccount(account: Account, row: Row = {}): Row {
  const rest = Object.fromEntries(Object.entries(row).filter(([key]) => key !== "account_id" && key !== "account_type"));
  return { account_id: account.id, account_type: account.type, ...rest };
}

export function addAccountsCommand(program: Command, { io, format, context }: CommandDeps): void {
  const { auth, timeoutMs } = context;
  const group = program.command("accounts").description("List, create, choose, and reset your Options accounts.");

  group
    .command("list")
    .description("List your Options accounts, and mark the one commands use.")
    .action(async (_options: object, command: Command) => {
      const credential = await signedIn(auth, io.stderr);
      const accounts = await listAccounts(auth, credential, timeoutMs, io.stderr);
      const requested = command.optsWithGlobals<GlobalOptions>().account;
      if (accounts.length === 0) {
        if (requested !== undefined) throw choiceError({ reason: "requested-not-found" });
        const saved = readSavedAccount(auth);
        if ("unreadablePath" in saved) io.stderr.write(`${noDefaultWarning(saved.unreadablePath, saved.problem)}\n`);
        if (format === "table") {
          io.stdout.write("You have no Options accounts yet. Create a demo one with `deriv accounts create --type demo`.\n");
        } else {
          writeData([], format, io.stdout);
        }
        return;
      }
      const choice = resolveAccount(auth, accounts, requested);
      let inUse: Account | undefined;
      if ("account" in choice) {
        inUse = choice.account;
        realBanner(inUse, auth, io.stderr);
      } else if (choice.reason === "requested-not-found") {
        throw choiceError(choice);
      } else if (choice.reason === "saved-inactive") {
        io.stderr.write(
          `Warning: the account ${choice.id} saved with \`deriv accounts use\` isn't active, so no account is marked. Run \`deriv accounts use\` with another account.\n`,
        );
      } else if (choice.reason === "unreadable-config") {
        io.stderr.write(`${noDefaultWarning(choice.path, choice.problem)}\n`);
      }
      const settings = readTradeSettings(auth);
      if ("unreadablePath" in settings && !("reason" in choice && choice.reason === "unreadable-config")) {
        io.stderr.write(
          `Warning: the ${unreadableConfigText(settings.unreadablePath, settings.problem)}, so real_trading can't be read. Fix it and keep your settings; delete it only as a last resort.\n`,
        );
      }
      const realTrading = "unreadablePath" in settings ? false : settings.realTrading;
      const tradingOn = (account: Account) => (account.type === "real" ? onFor(realTrading, account.id) : null);
      const ordered = inUse === undefined ? accounts : [inUse, ...accounts.filter((account) => account !== inUse)];
      writeData(
        ordered.map((account) => ({ ...account.record, in_use: account === inUse, real_trading: tradingOn(account) })),
        format,
        io.stdout,
      );
      const refused = ordered.filter((account) => tradingOn(account) === false).map((account) => account.id);
      if (format === "table" && refused.length > 0 && !("unreadablePath" in settings)) {
        io.stderr.write(
          `Trades on ${refused.join(", ")} are refused because real_trading is false. Run \`deriv config list\` to see your settings, and see ${README_URL} to turn it on.\n`,
        );
      }
    });

  group
    .command("create")
    .description("Create a demo or real account.")
    .addOption(new Option("--type <type>", "Account type.").choices(["demo", "real"]).makeOptionMandatory())
    .addOption(new Option("--currency <currency>", "Account currency.").choices(["USD"]).default("USD"))
    .addOption(new Option("--group <group>", "Account group.").choices(["row"]).default("row"))
    .action(async (options: { type: string; currency: string; group: string }) => {
      const credential = await signedIn(auth, io.stderr);
      const data = await gatewayData(auth, credential, {
        method: "POST",
        path: ACCOUNTS_PATH,
        timeoutMs,
        stderr: io.stderr,
        body: { account_type: options.type, currency: options.currency, group: options.group },
      });
      if (data === undefined) {
        writeData({ account_type: options.type, currency: options.currency, group: options.group }, format, io.stdout);
        io.stderr.write("The Deriv API didn't return the new account's ID. Run `deriv accounts list` to see it.\n");
        return;
      }
      const alreadyExisted = !Array.isArray(data);
      const records = alreadyExisted ? [toRow(data)] : toRows(data);
      const [created] = records;
      afterDone(
        () => {
          if (created === undefined || records.length > 1) {
            writeData(records, format, io.stdout, io.stderr);
            io.stderr.write("Run `deriv accounts list` to see your accounts.\n");
            return;
          }
          const buffer = bufferWriter(io.stdout);
          writeData(created, format, buffer.writer);
          checkWriter(io.stdout, buffer.text());
          if (typeof created.account_id === "string") realBanner({ id: created.account_id, type: options.type }, auth, io.stderr);
          if (alreadyExisted) io.stderr.write(`You already have a ${options.type} account, so no new account was created.\n`);
          io.stdout.write(buffer.text());
        },
        `${alreadyExisted ? `You already have a ${options.type} account, but` : "The account was created, but"} the Deriv API's reply holds a secret, so the CLI won't print it. Run \`deriv accounts list\` to see it.\n`,
        io.stderr,
      );
    });

  group
    .command("use")
    .description("Save the account commands use by default.")
    .argument("<id>", "Account ID, such as DOT90000001.")
    .action(async (id: string) => {
      const credential = await signedIn(auth, io.stderr);
      checkConfigSavable(auth);
      const accounts = await listAccounts(auth, credential, timeoutMs, io.stderr);
      const account = chooseById(auth, accounts, id);
      writeDefaultAccount(auth, account.id);
      realBanner(account, auth, io.stderr);
      if (format === "table") {
        io.stdout.write(`${successLine(`✓ Commands now use account ${account.id} (${account.type}) by default.`, io.stdout)}\n`);
      } else {
        writeData({ account_id: account.id, account_type: account.type }, format, io.stdout);
      }
    });

  group
    .command("reset-demo")
    .description("Reset a demo account's balance. Default: the account commands use.")
    .argument("[id]", "Demo account ID, such as DOT90000001.")
    .action(async (id: string | undefined, _options: object, command: Command) => {
      const requested = command.optsWithGlobals<GlobalOptions>().account;
      if (id !== undefined && requested !== undefined && id !== requested) {
        throw usage("Give the account once: as reset-demo's argument or with --account.");
      }
      const credential = await signedIn(auth, io.stderr);
      const accounts = await listAccounts(auth, credential, timeoutMs, io.stderr);
      const account = id !== undefined ? chooseById(auth, accounts, id) : chooseAccount(auth, accounts, requested);
      if (account.type !== "demo") {
        throw usage(`\`deriv accounts reset-demo\` resets demo accounts only; ${account.id} is a real account.`);
      }
      const data = await gatewayData(auth, credential, {
        method: "POST",
        path: `${ACCOUNTS_PATH}/${encodeURIComponent(account.id)}/reset-demo-balance`,
        timeoutMs,
        stderr: io.stderr,
      });
      afterDone(
        () => writeData(withAccount(account, data === undefined ? {} : toRow(data)), format, io.stdout),
        "The demo balance was reset, but the Deriv API's reply holds a secret, so the CLI won't print it. Run `deriv balance` to see it.\n",
        io.stderr,
      );
    });
}

function noDefaultWarning(path: string, problem: ConfigProblem): string {
  return `Warning: the ${unreadableConfigText(path, problem)}, so no default account is marked. Fix it and keep your settings; delete it only as a last resort.`;
}

/** The active account with the ID given as an argument, chosen through `resolveAccount`. */
function chooseById(auth: AuthContext, accounts: Account[], id: string): Account {
  const choice = resolveAccount(auth, accounts, id);
  if ("account" in choice) return choice.account;
  if (choice.reason === "no-accounts") throw choiceError(choice);
  throw usage("No active account has that ID. Run `deriv accounts list` to see your accounts.");
}
