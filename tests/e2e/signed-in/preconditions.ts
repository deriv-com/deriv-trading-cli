import { chmod, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ExitCode } from "../../../src/exit-codes.js";
import {
  apiCodeNote,
  check,
  checkExit,
  commandLabel,
  lastErrorRecord,
  parseJsonRecord,
  parseJsonRecords,
  tryJsonRecord,
  type JsonRecord,
} from "../support/check.js";
import { CLI_TIMEOUT_MS, cliLabel, runCli, type CliResult } from "../support/cli.js";
import { e2eAccountNames, parseE2EEnvironment, type BuildEnv } from "../support/environment.js";

export interface PreconditionInput {
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  /** Whether the CLI the suites run (`CLI_PATH`) exists. */
  distExists: boolean;
  /** What the CLI's `build-env.js` exports; `undefined` when it can't be imported. */
  build?: BuildEnv | undefined;
}

/** The unmet conditions for the signed-in suite, by name only, never a variable's value. */
export function signedInPreconditions({ platform, env, distExists, build }: PreconditionInput): string[] {
  const missing: string[] = [];
  if (platform !== "linux") missing.push(`the platform is ${platform}, not linux`);
  if (env.CI !== "true") missing.push("CI is not true");
  const environment = parseE2EEnvironment(env.DERIV_CLI_ENV);
  if (environment === undefined) missing.push("DERIV_CLI_ENV is not production or staging");
  const names = environment === undefined ? undefined : e2eAccountNames(environment);
  if (names !== undefined) {
    if (!env.E2E_EMAIL) missing.push(`${names.email} is not set`);
    if (!env.E2E_PASSWORD) missing.push(`${names.password} is not set`);
  }
  if (!env.E2E_USER_AGENT) missing.push("E2E_USER_AGENT is not set");
  const cli = cliLabel(env);
  if (!distExists) missing.push(`${cli} does not exist`);
  else if (names !== undefined) {
    if (build === undefined || build.environment !== environment) missing.push(`${cli} is not built for ${environment}`);
    if (build !== undefined && !build.clientId)
      missing.push(environment === "production" && !env.E2E_CLI ? `${names.clientId} is not set` : `${cli} has no client ID`);
  }
  return missing;
}

/** Throws, naming every unmet condition, unless the suite may sign in here. */
export function assertSignedInPreconditions(input: PreconditionInput): void {
  const missing = signedInPreconditions(input);
  if (missing.length > 0) {
    throw new Error(`The signed-in E2E suite runs only on a Linux CI runner with the test account: ${missing.join("; ")}.`);
  }
}

/** Writes an `xdg-open` into `binDir` that saves the URL it gets to `urlFile` and exits 0; resolves its path. */
export async function writeFakeXdgOpen(binDir: string, urlFile: string): Promise<string> {
  const path = join(binDir, "xdg-open");
  const quoted = `'${urlFile.replaceAll("'", "'\\''")}'`;
  await writeFile(path, `#!/bin/sh\nprintf '%s' "$1" > ${quoted}\nexit 0\n`, { mode: 0o700 });
  await chmod(path, 0o700);
  return path;
}

/** Whether `<configHome>/deriv/credentials.json` exists with mode 0600. */
export async function checkCredentialsFile(configHome: string): Promise<boolean> {
  try {
    const file = await stat(join(configHome, "deriv", "credentials.json"));
    return file.isFile() && (file.mode & 0o777) === 0o600;
  } catch {
    return false;
  }
}

/** A failed sign-in step, named by `step`; its message holds no URL, page text or credential. */
export class SignInStepError extends Error {
  constructor(
    readonly step: string,
    message = `E2E sign-in: ${step} failed`,
  ) {
    super(message);
  }
}

/** The browser page a sign-in step ended on. */
export interface PageState {
  url: string;
  title: string;
}

/** Whether `url` is the CLI's sign-in callback page: `http://127.0.0.1:<port>/callback`. */
export function isCallbackPage(url: string): boolean {
  const parsed = URL.parse(url);
  return (
    parsed !== null &&
    parsed.protocol === "http:" &&
    parsed.hostname === "127.0.0.1" &&
    parsed.port !== "" &&
    parsed.pathname.toLowerCase() === "/callback"
  );
}

/** The fixed label of a known sign-in page, or `undefined` for any other page; never text, a path or a number from the page. */
export function pageLabel(page: PageState): string | undefined {
  if (/\bwaf\b|access denied/i.test(page.title)) return "bot-protection block";
  let url: URL;
  try {
    url = new URL(page.url);
  } catch {
    return undefined;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return undefined;
  const path = url.pathname.toLowerCase();
  if (isCallbackPage(page.url)) return "callback page";
  if (path.includes("consent")) return "consent page";
  if (path.includes("password")) return "password page";
  if (/log-?in|sign-?in|oauth2\/auth|authori[sz]e/.test(path)) return "sign-in page";
  return undefined;
}

/** `<step> on <page label>` for a known page (`pageLabel`), otherwise the step's name alone. */
export function stepOnPage(step: string, page?: PageState): string {
  const shown = page === undefined ? undefined : pageLabel(page);
  return shown === undefined ? step : `${step} on ${shown}`;
}

/** How long a failed step waits to read the browser page before reporting the step's name alone. */
export const PAGE_STATE_TIMEOUT_MS = 5_000;

/**
 * Runs one sign-in step, replacing any error with `E2E sign-in: <name> failed`, or `<name> on <page>` through `stepOnPage` when
 * `page` gives the browser page within 5 seconds; a `SignInStepError` thrown inside names the step instead of `name`.
 */
export async function runStep<T>(name: string, fn: () => Promise<T>, page?: () => Promise<PageState>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    const step = error instanceof SignInStepError ? error.step : name;
    throw new SignInStepError(
      stepOnPage(step, page === undefined ? undefined : await withinLimit(page, PAGE_STATE_TIMEOUT_MS).catch(() => undefined)),
    );
  }
}

/** The whole name of the OAuth consent button, never a cookie, social, passkey or code button's. */
export const CONSENT_BUTTON = /^\s*(?:allow(?: access)?|accept|authori[sz]e|consent|grant(?: access)?|continue)\s*$/i;

/** The whole name of a sign-in page's submit button, never a social or passkey button's (`Continue with Google`). */
export const SUBMIT_BUTTON = /^\s*(?:log ?in|sign ?in|continue|next|submit)\s*$/i;

/** Runs the sign-in steps and resolves `null`, or, after `onFailure`, the failed step's name; it never rejects. */
export async function trySignIn(steps: () => Promise<void>, onFailure: () => Promise<void>): Promise<string | null> {
  try {
    await steps();
    return null;
  } catch (error) {
    await onFailure().catch(() => undefined);
    return error instanceof SignInStepError ? error.step : "sign-in";
  }
}

/** Fails with `deriv auth login: the <step> step passes` when sign-in failed at `step`. */
export function checkSignIn(signInFailure: string | null): void {
  check("deriv auth login", `the ${signInFailure ?? "sign-in"} step passes`, signInFailure === null);
}

export type LogoutRunner = (configHome: string) => Promise<unknown>;

/** The time limit of the setup's `deriv auth logout` runs, the token check's and the teardown's. */
export const LOGOUT_TIMEOUT_MS = 30_000;

/** Fails, after running logout with `configHome`, when the token isn't in the temporary credentials file. */
export async function requireTokenInFolder(configHome: string, runLogout: LogoutRunner): Promise<void> {
  if (await checkCredentialsFile(configHome)) return;
  await runLogout(configHome).catch(() => undefined);
  throw new SignInStepError("token check", "E2E sign-in: the token was not stored in the temporary credentials file");
}

/** The suite's teardown: runs logout once with `configHome`, whatever it returns, then removes the folder. */
export function makeTeardown(runLogout: LogoutRunner, configHome: string): () => Promise<void> {
  let done = false;
  return async () => {
    if (done) return;
    done = true;
    try {
      await runLogout(configHome).catch(() => undefined);
    } finally {
      await rm(configHome, { recursive: true, force: true });
    }
  };
}

/** A time limit and the pause between polls. */
export interface PollOptions {
  timeoutMs: number;
  intervalMs: number;
}

/** Resolves `true` once `predicate` holds, or `false` when it hasn't within `timeoutMs`. */
export async function pollUntil(predicate: () => Promise<boolean>, { timeoutMs, intervalMs }: PollOptions): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await predicate()) return true;
    if (Date.now() + intervalMs > deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

/** The wait until a new contract can be sold. */
export const SELLABLE_WAIT = { timeoutMs: 30_000, intervalMs: 2_000 };
/** The longest the sellable wait takes: its limit plus one last poll. */
export const SELLABLE_WAIT_MS = SELLABLE_WAIT.timeoutMs + CLI_TIMEOUT_MS;
/** A test's time limit above the sum of its `calls` CLI calls' limits and `extraMs`. */
export const timeoutFor = (calls: number, extraMs = 0) => calls * CLI_TIMEOUT_MS + extraMs + 15_000;

/** The `contract_id` in a buy's stdout, as the digits the API sent. */
export const contractIdIn = (stdout: string) => /"contract_id":\s*(\d+)/.exec(stdout)?.[1];

/** The leftover cleanup's time limit. */
export const LEFTOVERS_HOOK_MS = 600_000;
/** A leftover cleanup's budget within `limitMs`: a contract started within it, and the last listing, end within the limit. */
export const leftoversBudget = (limitMs: number) => limitMs - (2 * CLI_TIMEOUT_MS + SELLABLE_WAIT_MS) - CLI_TIMEOUT_MS - 15_000;

/** The records `args` prints as JSON, with `extraArgs` (such as an account) added, failing unless it exits 0; numbers under `rawKeys` keep their digits. */
async function listed(configHome: string, args: string[], extraArgs: string[], rawKeys: readonly string[] = []): Promise<JsonRecord[]> {
  const all = [...args, ...extraArgs];
  const label = commandLabel(all);
  const result = await runCli(all, { configHome });
  checkExit(label, result, 0);
  return parseJsonRecords(label, result.stdout, rawKeys);
}

/** The runs `deriv auto list` prints, with `extraArgs` added. */
export const runs = (configHome: string, extraArgs: string[] = []) => listed(configHome, ["auto", "list", "--output", "json"], extraArgs);

/** The number of runs `deriv auto list` prints, with `extraArgs` added. */
export const runCount = async (configHome: string, extraArgs: string[] = []) => (await runs(configHome, extraArgs)).length;

/** The open contracts `deriv portfolio` prints, with `extraArgs` added, each `contract_id` as the digits the API sent. */
export const openContracts = (configHome: string, extraArgs: string[] = []) =>
  listed(configHome, ["portfolio", "--output", "json"], extraArgs, ["contract_id"]);

/** The number of open contracts `deriv portfolio` prints, with `extraArgs` added. */
export const openCount = async (configHome: string, extraArgs: string[] = []) => (await openContracts(configHome, extraArgs)).length;

export type ContractField = "is_valid_to_sell" | "is_valid_to_cancel" | "limit_order";

/** The `proposal_open_contract` call that reads a contract, with `extraArgs` added. */
const contractArgs = (contractId: string, extraArgs: string[]) => [
  "api",
  "ws",
  `{"proposal_open_contract":1,"contract_id":${contractId}}`,
  "--output",
  "json",
  ...extraArgs,
];

/** A field of the contract, or `undefined` when it can't be read. */
export async function contractField(configHome: string, contractId: string, field: ContractField, extraArgs: string[] = []): Promise<unknown> {
  const args = contractArgs(contractId, extraArgs);
  const result = await runCli(args, { configHome });
  if (result.code !== 0) return undefined;
  return parseJsonRecord(commandLabel(args), result.stdout)[field];
}

/** A field of the contract, failing unless the read exits 0 and the field is there. */
export async function readContractField(configHome: string, contractId: string, field: ContractField, extraArgs: string[] = []): Promise<unknown> {
  const args = contractArgs(contractId, extraArgs);
  const label = commandLabel(args);
  const result = await runCli(args, { configHome });
  checkExit(label, result, 0);
  const value = parseJsonRecord(label, result.stdout)[field];
  check(label, "the contract was read", value !== undefined);
  return value;
}

/** The smallest multiplier in the MULTUP row of `deriv market contracts R_100`'s stdout. */
export function smallestMultiplier(label: string, stdout: string): string {
  const range = parseJsonRecords(label, stdout).find((record) => record.contract_type === "MULTUP")?.multiplier_range;
  const values = Array.isArray(range) ? range.filter((value): value is number => typeof value === "number") : [];
  check(label, "the MULTUP row has a multiplier_range", values.length > 0);
  return String(Math.min(...values));
}

/** The ID of the first real Options account in `deriv accounts list`'s records whose currency is USD, the stakes' currency. */
export function realUsdAccount(records: JsonRecord[]): string | undefined {
  const id = records.find((record) => record.account_type === "real" && record.currency === "USD")?.account_id;
  return typeof id === "string" ? id : undefined;
}

/** Polls until `poll` reports `is_valid_to_sell` 1, failing with the sell check's name after `timeoutMs`. */
export async function waitUntilSellable(
  configHome: string,
  contractId: string,
  options: PollOptions,
  poll: (configHome: string, contractId: string) => Promise<unknown>,
): Promise<void> {
  const sellable = await pollUntil(async () => (await poll(configHome, contractId).catch(() => undefined)) === 1, options);
  check("deriv trade sell", `contract became sellable within ${options.timeoutMs / 1000} seconds`, sellable);
}

/** What closing what earlier runs left open needs: the runs to stop, the open contract IDs, and how to stop or close one. */
export interface Leftovers {
  runningRuns: () => Promise<string[]>;
  /** Stops the run and resolves the `status` its record holds, `undefined` when the stop failed. */
  stopRun: (runId: string) => Promise<unknown>;
  /** The run's `status` from a fresh read, `undefined` when the read failed. */
  runStatus: (runId: string) => Promise<unknown>;
  /** Every open contract on the account, from a fresh read; rejects when it can't be read. */
  list: () => Promise<string[]>;
  /** The contracts to try when the first `list` fails; never proof that they closed. */
  fallback?: (() => string[]) | undefined;
  cancellable: (contractId: string) => Promise<boolean>;
  cancel: (contractId: string) => Promise<unknown>;
  waitUntilSellable: (contractId: string) => Promise<void>;
  sell: (contractId: string) => Promise<unknown>;
}

/** Whether the run is stopped: its stop record says `stopped`, or, while the budget lasts, a fresh read does. */
async function runStopped(leftovers: Leftovers, runId: string, spent: () => boolean): Promise<boolean> {
  if ((await leftovers.stopRun(runId).catch(() => undefined)) === "stopped") return true;
  return !spent() && (await leftovers.runStatus(runId).catch(() => undefined)) === "stopped";
}

/**
 * Stops each run listed, then cancels each open contract still in its deal cancellation period and sells the rest once sellable,
 * then reads the whole account again. Starts nothing once `budgetMs` is spent; resolves how many runs stayed unstopped and
 * contracts stayed open (those not tried, every contract the last read shows, or at least 1 when it fails), or `null` when the
 * runs couldn't be listed, after still stopping the `fallbackRuns` and closing the contracts.
 */
export async function closeLeftovers(
  leftovers: Leftovers,
  { budgetMs, fallbackRuns }: { budgetMs: number; fallbackRuns?: () => string[] },
): Promise<number | null> {
  const deadline = Date.now() + budgetMs;
  const spent = () => Date.now() >= deadline;
  let stillOpen = 0;
  const runIds = await leftovers.runningRuns().catch(() => null);
  const runList = runIds ?? fallbackRuns?.() ?? [];
  for (const [index, runId] of runList.entries()) {
    if (spent()) {
      stillOpen += runList.length - index;
      break;
    }
    if (!(await runStopped(leftovers, runId, spent))) stillOpen += 1;
  }
  const { fallback } = leftovers;
  const ids = await leftovers.list().catch((error: unknown) => {
    if (fallback === undefined) throw error;
    return fallback();
  });
  const untried = new Set<string>();
  for (const [index, id] of ids.entries()) {
    if (spent()) {
      for (const each of ids.slice(index)) untried.add(each);
      break;
    }
    try {
      if (await leftovers.cancellable(id)) await leftovers.cancel(id);
      else {
        await leftovers.waitUntilSellable(id);
        await leftovers.sell(id);
      }
    } catch {
      // Counted below if it is still open.
    }
  }
  stillOpen += untried.size;
  const open = await leftovers.list().catch(() => null);
  if (open === null) stillOpen = Math.max(stillOpen + ids.length - untried.size, 1);
  else stillOpen += open.filter((id) => !untried.has(id)).length;
  return runIds === null ? null : stillOpen;
}

/** Runs `cleanup` once `earlier`, a cleanup that may still run on the same account, settles within `waitMs`; otherwise starts nothing and resolves `null`. */
export async function cleanupAfter(
  earlier: Promise<unknown> | undefined,
  waitMs: number,
  cleanup: () => Promise<number | null>,
): Promise<number | null> {
  const settled =
    earlier === undefined ||
    (await withinLimit(
      () =>
        earlier.then(
          () => true,
          () => true,
        ),
      waitMs,
    ).catch(() => false));
  return settled ? cleanup() : null;
}

export interface LeftoversOptions {
  /** The run statuses to stop. */
  statuses: readonly string[];
  /** Sells or cancels the contract. */
  close: (action: "sell" | "cancel", contractId: string) => Promise<unknown>;
  /** The contract IDs to try when the first `deriv portfolio` listing fails; none by default. */
  fallback?: (() => string[]) | undefined;
}

/** The `status` in the run record a `deriv auto` command printed, or `undefined` unless it exited 0 with a JSON record. */
export function runStatusIn(result: Pick<CliResult, "code" | "stdout">): unknown {
  return result.code === 0 ? tryJsonRecord(result.stdout)?.status : undefined;
}

/** The cleanup's commands on the account `extraArgs` names (none: the account the CLI picks). */
export function leftoversOn(configHome: string, extraArgs: string[], { statuses, close, fallback }: LeftoversOptions): Leftovers {
  const sellable = (home: string, id: string) => contractField(home, id, "is_valid_to_sell", extraArgs);
  return {
    runningRuns: async () =>
      (await runs(configHome, extraArgs)).filter((record) => statuses.includes(String(record.status))).map((record) => String(record.run_id)),
    stopRun: async (id) => runStatusIn(await runCli(["auto", "stop", id, "--output", "json", ...extraArgs], { configHome })),
    runStatus: async (id) => runStatusIn(await runCli(["auto", "get", id, "--output", "json", ...extraArgs], { configHome })),
    list: async () => (await openContracts(configHome, extraArgs)).map((record) => String(record.contract_id)),
    fallback,
    cancellable: async (id) => (await contractField(configHome, id, "is_valid_to_cancel", extraArgs)) === 1,
    cancel: (id) => close("cancel", id),
    waitUntilSellable: (id) => waitUntilSellable(configHome, id, SELLABLE_WAIT, sellable),
    sell: (id) => close("sell", id),
  };
}

/** The `apiCode`s of the `api_error` that `deriv auto pause` exits 1 with when the run is no longer running. */
export const ENDED_RUN_CODES: readonly unknown[] = ["RunNotRunning", "RunAlreadyStopped", "InvalidState"];

/** Whether the last line of a failed `deriv auto pause --output json`'s stderr is the API's error for a run that has ended. */
export function runEnded(stderr: string): boolean {
  const error = lastErrorRecord(stderr);
  return error !== undefined && error.code === "api_error" && ENDED_RUN_CODES.includes(error.apiCode);
}

/** Fails with `<label>: stopping it again is an ended run's error`, naming a well-formed API code it got, unless `stderr` is the API's error for an ended run. */
export function checkRunEnded(label: string, stderr: string): void {
  const error = lastErrorRecord(stderr);
  const apiCode = error?.code === "api_error" ? error.apiCode : undefined;
  check(label, `stopping it again is an ended run's error${apiCodeNote(apiCode)}`, runEnded(stderr));
}

/** How long a transient failure waits before its one retry. */
export const ACCOUNT_LIST_RETRY_MS = 5_000;

/** Runs `attempt`, and once more after `waitMs` when it exits `ExitCode.Unexpected`, the CLI's code for a rate limit or a failed connection; never for an auth, permission or usage exit. */
export async function runWithRetry(
  attempt: () => Promise<CliResult>,
  wait: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
): Promise<CliResult> {
  const first = await attempt();
  if (first.code !== ExitCode.Unexpected) return first;
  await wait(ACCOUNT_LIST_RETRY_MS);
  return attempt();
}

/** Runs `steps`, then `stop`, even when a step fails; a failed stop leaves the run to the final cleanup, which counts it. */
export async function stopRunAfter(steps: () => Promise<void>, stop: () => Promise<unknown>): Promise<void> {
  try {
    await steps();
  } finally {
    await stop().catch(() => undefined);
  }
}

/** Fails once, naming only how many runs and contracts the final cleanup didn't stop or close, or that it couldn't list them (`null`). */
export function checkClosed(failed: number | null): void {
  const label = "deriv trade";
  check(label, "the cleanup listed the runs and contracts", failed !== null);
  check(label, `the cleanup stops every run and closes every contract (${failed} not closed)`, failed === 0);
}

/** Fails naming only how many runs and contracts earlier runs left open stayed open, or that the cleanup failed (`null`). */
export function checkLeftovers(stayedOpen: number | null): void {
  const label = "deriv portfolio";
  check(label, "the contracts earlier runs left open were checked", stayedOpen !== null);
  check(label, `the contracts earlier runs left open were closed (${stayedOpen} stayed open)`, stayedOpen === 0);
}

/** The whole name of Partners Hub's optional passkey offer heading. */
export const PASSKEY_OFFER_HEADING = /^\s*log in faster next time\s*$/i;

/** The `consent` step's time limit, covering the redirect, the passkey offer and consent; below `LOGIN_TIMEOUT_MS`. */
export const CONSENT_TIMEOUT_MS = 75_000;

/** How long the setup waits for the fake `xdg-open` to save the sign-in URL. */
export const SIGN_IN_URL_TIMEOUT_MS = 30_000;
/** The browser page's default time limit, for opening the sign-in page and each submit click. */
export const PAGE_TIMEOUT_MS = 30_000;
/** How long the setup waits for a sign-in field to show. */
export const FIELD_TIMEOUT_MS = 30_000;
/** How long the setup waits for Chromium to start. */
export const BROWSER_LAUNCH_TIMEOUT_MS = 60_000;
/** How long the setup waits for the browser context and its page. */
export const BROWSER_PAGE_TIMEOUT_MS = 30_000;

/** The time limit of each sign-in step that runs while `auth login` waits for the callback. */
export const SIGN_IN_STEP_LIMITS_MS = {
  "sign-in URL": SIGN_IN_URL_TIMEOUT_MS,
  "launch browser": BROWSER_LAUNCH_TIMEOUT_MS,
  "open browser page": BROWSER_PAGE_TIMEOUT_MS,
  "open sign-in page": PAGE_TIMEOUT_MS,
  "fill email": FIELD_TIMEOUT_MS,
  "submit email": PAGE_TIMEOUT_MS,
  "fill password": FIELD_TIMEOUT_MS,
  "submit password": PAGE_TIMEOUT_MS,
  consent: CONSENT_TIMEOUT_MS,
} as const;

/** How long `auth login` may run in the signed-in setup: every sign-in step's limit and 30 seconds more. */
export const LOGIN_TIMEOUT_MS = Object.values(SIGN_IN_STEP_LIMITS_MS).reduce((sum, limit) => sum + limit, 0) + 30_000;

/** How long `deriv auth login` waits for the browser's callback before it gives up (`loginTimeoutMs` in `src/context.ts`). */
export const CLI_CALLBACK_DEADLINE_MS = 300_000;

/** `start()`'s value, or a rejection once `timeoutMs` passes first. */
export async function withinLimit<T>(start: () => Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<never>(
    (_resolve, reject) => (timer = setTimeout(() => reject(new Error(`timed out after ${timeoutMs} ms`)), timeoutMs)),
  );
  try {
    return await Promise.race([Promise.resolve().then(start), timedOut]);
  } finally {
    clearTimeout(timer);
  }
}

/** `start()`'s value, or a rejection once `deadline` (epoch milliseconds) passes first; past the deadline it never starts. */
export function beforeDeadline<T>(deadline: number, start: () => Promise<T>): Promise<T> {
  const left = deadline - Date.now();
  return left > 0 ? withinLimit(start, left) : Promise.reject(new Error("the sign-in deadline passed"));
}

/** How long a consent click that resolved waits, on the same URL, before clicking once more. */
export const CONSENT_RETRY_MS = 5_000;

export interface ConsentPage {
  /** The page's current URL. */
  url: () => string;
  consentVisible: () => Promise<boolean>;
  /** Whether a password or email input, or a field labelled e-mail or password, shows. */
  signInFieldVisible: () => Promise<boolean>;
  /** Whether the passkey offer's heading shows, whose own `Continue` is never clicked. */
  offerVisible: () => Promise<boolean>;
  clickNotNow: () => Promise<void>;
  clickConsent: () => Promise<void>;
  /** Whether the browser reached the CLI's callback page or `auth login` exited 0; a killed or failed `auth login` doesn't count. */
  callbackReached: () => boolean;
}

export interface ConsentOptions extends PollOptions {
  retryAfterMs?: number;
}

/**
 * Polls until the callback page comes: clicks `Not now` while the passkey offer shows, and otherwise, with no sign-in field
 * showing, clicks the consent button, at most twice per URL and `retryAfterMs` apart, whether the first click threw or not.
 * Each click is bounded by the time left of `timeoutMs`, and one that lands after it doesn't count.
 * Fails as the `passkey offer` step when the offer still shows at `timeoutMs`, otherwise with a plain error.
 */
export async function acceptConsent(page: ConsentPage, { retryAfterMs = CONSENT_RETRY_MS, ...options }: ConsentOptions): Promise<void> {
  const deadline = Date.now() + options.timeoutMs;
  let offerShowing = false;
  let clickFailed = false;
  let clickedOn: string | undefined;
  let clicks = 0;
  let clickedAt = 0;
  const done = await pollUntil(async () => {
    if (Date.now() >= deadline) return false;
    if (page.callbackReached()) return true;
    offerShowing = await page.offerVisible().catch(() => false);
    if (offerShowing) {
      await page.clickNotNow().catch(() => undefined);
      return false;
    }
    const url = page.url();
    if (url === clickedOn && (clicks >= 2 || Date.now() - clickedAt < retryAfterMs)) return false;
    if (await page.signInFieldVisible().catch(() => true)) return false;
    if (!(await page.consentVisible().catch(() => false))) return false;
    clicks = url === clickedOn ? clicks + 1 : 1;
    clickedOn = url;
    clickedAt = Date.now();
    clickFailed = await beforeDeadline(deadline, () => page.clickConsent()).then(
      () => false,
      () => true,
    );
    return Date.now() < deadline && page.callbackReached();
  }, options);
  if (done) return;
  if (offerShowing) throw new SignInStepError("passkey offer");
  if (clickFailed) throw new Error("the consent click failed");
  throw new Error("neither the consent button nor the callback page came");
}
