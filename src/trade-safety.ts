import {
  DEFAULT_MAX_STAKE,
  INVALID_STAKE,
  NO_STAKE_LIMIT,
  stakeLimitInEffect,
  unreadableConfigText,
  UnreadableConfigError,
  type AccountSetting,
  type SettingKey,
  type TradeSettings,
  type UnreadableConfig,
} from "./account-config.js";
import type { Account } from "./accounts.js";
import type { Terminal } from "./context.js";
import { CliError } from "./errors.js";
import { ExitCode } from "./exit-codes.js";
import type { LiveCard, Prompts } from "./prompts.js";
import { isPlainObject } from "./objects.js";
import type { Writer } from "./output.js";
import type { Payload } from "./public-api.js";
import { isRawNumber, PLAIN_DECIMAL, rawNumber, type JsonValue } from "./raw-json.js";
import { checkWriter } from "./secrets.js";

/** Whether a per-account setting is on for `accountId`. */
export function onFor(setting: AccountSetting, accountId: string): boolean {
  return setting === true || (Array.isArray(setting) && setting.includes(accountId));
}

/** Whether to ask before the money-moving request, and the settings a real account was checked against. */
export interface Gate {
  ask: boolean;
  settings?: TradeSettings;
}

/** The README's "Real-money trading" subsection. */
export const README_URL = "https://github.com/deriv-com/deriv-trading-cli#real-money-trading";

/** The sentence every trade refusal ends with. */
export const CONFIG_LIST = "Run `deriv config list` to see all your settings.";

/** The help text of the money-moving trade commands; it never depends on the config file. */
export const SAFETY_HELP = `On a real account, trades follow the real_trading and allow_real_with_yes settings, and a buy follows max_stake, a stake limit of ${DEFAULT_MAX_STAKE} in the account's currency by default. --yes works on a real account unless allow_real_with_yes turns it off.\n\nRun \`deriv config list\` or \`deriv config get <key>\` to see the values in effect. To change a setting, edit the config file; \`deriv config list\` shows where it is.`;

export const RUN_STOP_LOSS_HELP =
  "Deriv's server stops the run once its loss reaches the strategy's stop_loss threshold. The last stake can take the loss above it.";

/** The help text of `deriv auto start` and `deriv auto resume`; it never depends on the config file. */
export const RUN_SAFETY_HELP = `A run keeps buying until it stops or you run \`deriv auto stop <run_id>\`. ${RUN_STOP_LOSS_HELP}\n\nOn a real account, it follows the real_trading and allow_real_with_yes settings, and the CLI keeps each stake in the run at or below max_stake, a stake limit of ${DEFAULT_MAX_STAKE} in the account's currency by default. It limits each stake, not the run's total. --yes works on a real account unless allow_real_with_yes turns it off.\n\nRun \`deriv config list\` to see the values in effect.`;

/** The "Built-in safety" paragraph that ends `deriv --help` and starts the README's "Trading" section. */
export const BUILT_IN_SAFETY = `Real-money trading is off until you turn it on. Each real trade, and each stake in an automated run, is capped at ${DEFAULT_MAX_STAKE} in the account's currency by default. The limit applies to each stake. When a run has a stop loss, Deriv stops it once the loss reaches that threshold. The last stake can take the loss above it. An automated run keeps trading on Deriv's server until it stops or you stop it, even if you close the terminal. Run \`deriv config list\` to see these settings.`;

/** The short reason of a refusal or an unreadable config file; any other error is thrown again. */
export function refusalReason(error: unknown): string {
  if (error instanceof TradeRefusal) return error.reason;
  if (error instanceof UnreadableConfigError) return `the ${unreadableConfigText(error.path, error.problem)}`;
  throw error;
}

/** A real-account trade refused by its settings, a missing terminal or the stake limit; `reason` is one short clause. */
export class TradeRefusal extends CliError {
  constructor(
    message: string,
    readonly reason: string,
  ) {
    super(ExitCode.Usage, `${message}${message.includes("\n") ? "\n" : " "}${CONFIG_LIST}`, { code: "trade_refused" });
  }
}

/** Decides, before the account session opens, whether a money-moving command may go on; throws when it may not. */
export function preflight({
  account,
  yes,
  settingsFor,
  terminal,
  subject,
}: {
  account: Pick<Account, "id" | "type">;
  yes: boolean;
  settingsFor: () => TradeSettings | UnreadableConfig;
  terminal: Terminal;
  /** The run being started or resumed; with none, the refusals are a trade's. */
  subject?: RunSubject;
}): Gate {
  if (account.type === "demo") return { ask: false };
  const { noun, verb } = words(subject);
  const settings = settingsFor();
  if ("unreadablePath" in settings) throw new UnreadableConfigError(settings.unreadablePath, settings.problem);
  if (!onFor(settings.realTrading, account.id)) {
    throw new TradeRefusal(turnOnMessage("real_trading", settings, account.id, yes, verb), `real-money trading is turned off for ${account.id}`);
  }
  const yesAllowed = onFor(settings.allowRealWithYes, account.id);
  if (yes && !yesAllowed) {
    throw new TradeRefusal(turnOnMessage("allow_real_with_yes", settings, account.id, false, verb), `--yes doesn't work on ${account.id}`);
  }
  if (yes) return { ask: false, settings };
  if (!terminal.stdin || !terminal.stderr) {
    throw new TradeRefusal(
      `A real-account ${noun} needs confirmation in a terminal, so nothing was ${verb}.${yesAllowed ? " Or add --yes." : ""}`,
      `a real-account ${noun} needs confirmation in a terminal`,
    );
  }
  return { ask: true, settings };
}

/** What a refusal calls the action and what it says nothing happened to. */
function words(subject: RunSubject | undefined): { noun: string; verb: string } {
  if (subject === undefined) return { noun: "trade", verb: "traded" };
  return { noun: "run", verb: subject === "start" ? "started" : "resumed" };
}

/** Refuses a real-account `buy` whose `askPrice` is above the stake limit, or that can't be compared with it; `max_stake` false skips it. */
export function checkStake(askPrice: JsonValue | undefined, currency: string, settings: TradeSettings): void {
  const limit = stakeLimitInEffect(settings.maxStake);
  if (limit === INVALID_STAKE) throw invalidStake(settings, "Nothing was traded.");
  if (limit === NO_STAKE_LIMIT) return;
  const price = isRawNumber(askPrice) ? askPrice.rawJSON : undefined;
  if (price === undefined || !PLAIN_DECIMAL.test(price)) {
    const reason = `the Deriv API sent a price the CLI can't compare with your stake limit of ${limit} ${currency}`;
    throw new TradeRefusal(`${capitalize(reason)}, so nothing was traded.`, reason);
  }
  if (compareDecimals(price, limit) > 0) {
    const reason = `the price ${price} ${currency} is above your stake limit of ${limit} ${currency}`;
    throw new TradeRefusal(`${capitalize(reason)}, so nothing was traded.\n${turnOnMessage("max_stake", settings)}`, reason);
  }
}

function invalidStake(settings: TradeSettings, nothing: string): TradeRefusal {
  const problem = settings.problems.max_stake ?? "";
  return new TradeRefusal(
    `Fix "max_stake" in ${settings.path}: ${problem.charAt(0).toLowerCase()}${problem.slice(1)} ${nothing}\nFor details, see ${README_URL}`,
    `"max_stake" in ${settings.path} isn't a valid amount`,
  );
}

/** A run being started, or the paused run with this ID being resumed. */
export type RunSubject = "start" | { resume: string };

/** Keeps a real-account run within the stake limit through its `max_stake` parameter; returns the parameters with any `max_stake` filled in, or refuses. */
export function checkRunStakes({
  schema,
  params,
  settings,
  currency,
  subject,
}: {
  /** The strategy's `parameters` schema when starting; `undefined` when resuming. */
  schema: unknown;
  params: Payload;
  settings: TradeSettings;
  currency: string;
  subject: RunSubject;
}): Payload {
  const resuming = subject === "start" ? undefined : subject.resume;
  const verb = resuming === undefined ? "started" : "resumed";
  const limit = stakeLimitInEffect(settings.maxStake);
  if (limit === INVALID_STAKE) throw invalidStake(settings, `Nothing was ${verb}.`);
  if (limit === NO_STAKE_LIMIT) return params;
  if (compareDecimals(limit, "0") <= 0) {
    const reason = `your stake limit is ${limit} ${currency}`;
    throw new TradeRefusal(
      `${capitalize(reason)}, so the CLI can't keep a run within it. Nothing was ${verb}.\n${turnOnMessage("max_stake", settings)}`,
      reason,
    );
  }
  const property = properties(schema).max_stake;
  if (resuming === undefined && property === undefined) {
    throw new TradeRefusal(
      "This strategy has no stake limit, so the CLI can't keep it within max_stake on a real account. It works on demo.",
      "this strategy has no stake limit",
    );
  }
  if (resuming !== undefined && !Object.hasOwn(params, "max_stake")) {
    throw new TradeRefusal(
      `Run ${resuming} has no stake limit, so the CLI can't keep it within max_stake on a real account. Nothing was resumed.`,
      `run ${resuming} has no stake limit`,
    );
  }
  if (resuming === undefined && hasProperty(schema, "initial_stake") && !Object.hasOwn(params, "initial_stake")) {
    throw new TradeRefusal(
      "Give the initial stake with --amount or --param initial_stake, so the CLI can check it against your stake limit. Nothing was started.",
      "the initial stake is missing, so the CLI can't check it against your stake limit",
    );
  }
  const what = (key: "initial_stake" | "max_stake") =>
    resuming !== undefined ? `run ${resuming}'s ${key}` : key === "initial_stake" ? "the initial stake" : "the strategy's max_stake";
  for (const key of ["initial_stake", "max_stake"] as const) {
    if (!Object.hasOwn(params, key)) continue;
    const amount = amountText(params[key]);
    if (amount === undefined || !PLAIN_DECIMAL.test(amount)) {
      const reason = `the CLI can't compare ${key} with your stake limit of ${limit} ${currency}`;
      throw new TradeRefusal(`${capitalize(reason)}, so nothing was ${verb}.\n${turnOnMessage("max_stake", settings)}`, reason);
    }
    if (compareDecimals(amount, limit) > 0) {
      const reason = `${what(key)} ${amount} ${currency} is above your stake limit of ${limit} ${currency}`;
      throw new TradeRefusal(`${capitalize(reason)}, so nothing was ${verb}.\n${turnOnMessage("max_stake", settings)}`, reason);
    }
  }
  const max = amountText(params.max_stake);
  if (max !== undefined) {
    if (compareDecimals(max, "0") <= 0) {
      const reason = `${what("max_stake")} ${max} ${currency} isn't above 0`;
      throw new TradeRefusal(`${capitalize(reason)}, so the CLI can't keep the run within your stake limit. Nothing was ${verb}.`, reason);
    }
    const initial = amountText(params.initial_stake);
    if (initial !== undefined && compareDecimals(max, initial) < 0) {
      const reason = `${what("max_stake")} ${max} ${currency} is below the initial stake of ${initial} ${currency}`;
      throw new TradeRefusal(`${capitalize(reason)}, so nothing was ${verb}.`, reason);
    }
    return params;
  }
  const type = isPlainObject(property) ? property.type : undefined;
  if (type === "string") return { ...params, max_stake: limit };
  if (type !== "integer") return { ...params, max_stake: rawNumber(limit) };
  const whole = wholeAmount(limit);
  if (whole === undefined) {
    const reason = `this strategy takes max_stake as a whole number, but your stake limit is ${limit} ${currency}`;
    throw new TradeRefusal(`${capitalize(reason)}. Set max_stake to a whole number in ${settings.path}. Nothing was ${verb}.`, reason);
  }
  return { ...params, max_stake: rawNumber(whole) };
}

/** An amount without its fraction when that is only zeros, such as `500.00` as `500`; undefined when it isn't whole. */
function wholeAmount(amount: string): string | undefined {
  const [whole = "", fraction = ""] = amount.split(".");
  return /^0*$/.test(fraction) ? whole : undefined;
}

function properties(schema: unknown): Record<string, JsonValue> {
  return isPlainObject(schema) && isPlainObject(schema.properties) ? (schema.properties as Record<string, JsonValue>) : {};
}

function hasProperty(schema: unknown, name: string): boolean {
  return Object.hasOwn(properties(schema), name);
}

/** An amount's digits: a string as it is, a number as the API or the user wrote it. */
export function amountText(value: JsonValue | undefined): string | undefined {
  if (typeof value === "string") return value;
  return isRawNumber(value) ? value.rawJSON : undefined;
}

/** Asks `question`; only `y` or `yes`, in any case and with spaces around it, goes on; anything else exits 1 with `cancelled`. */
export async function confirm(prompts: Prompts, question: string, cancelled = "Cancelled. Nothing was traded.", signal?: AbortSignal): Promise<void> {
  await answeredYes(() => prompts.confirmTrade(question, signal), cancelled);
}

/** Asks a live card's question, with the answer rules of `confirm()`; an abort through `signal` is rethrown. */
export async function confirmLive(
  prompts: Prompts,
  card: LiveCard,
  signal: AbortSignal,
  cancelled = "Cancelled. Nothing was traded.",
): Promise<void> {
  await answeredYes(() => prompts.confirmTradeLive(card, signal), cancelled);
}

/** Waits for `ask`'s answer; anything but `y` or `yes`, or Ctrl+C, throws `cancelled` as a plain cancel. */
async function answeredYes(ask: () => Promise<string>, cancelled: string): Promise<void> {
  let answer: string;
  try {
    answer = await ask();
  } catch (error) {
    if (error instanceof Error && error.name === "ExitPromptError") throw cancel(cancelled);
    throw error;
  }
  if (!/^(y|yes)$/i.test(answer.trim())) throw cancel(cancelled);
}

/** The error a cancelled real-money question exits with. */
export function cancel(message: string): CliError {
  return new CliError(ExitCode.Unexpected, message, { plain: true });
}

/** Writes every line of a real-money card but the last to stderr, then asks the last through `confirm()`. */
export async function confirmCard(
  prompts: Prompts,
  stderr: Writer,
  lines: readonly string[],
  cancelled?: string,
  signal?: AbortSignal,
): Promise<void> {
  checkWriter(stderr, lines.join("\n"));
  if (lines.length > 1)
    stderr.write(
      lines
        .slice(0, -1)
        .map((line) => `${line}\n`)
        .join(""),
    );
  await confirm(prompts, lines.at(-1) ?? "", cancelled, signal);
}

/** Compares two plain decimal strings exactly: negative, zero or positive as `a` is below, equal to or above `b`. */
export function compareDecimals(a: string, b: string): number {
  const [aWhole = "", aFraction = ""] = a.split(".");
  const [bWhole = "", bFraction = ""] = b.split(".");
  const wholeA = aWhole.replace(/^0+(?=\d)/, "");
  const wholeB = bWhole.replace(/^0+(?=\d)/, "");
  if (wholeA.length !== wholeB.length) return Math.sign(wholeA.length - wholeB.length);
  const width = Math.max(aFraction.length, bFraction.length);
  const digitsA = wholeA + aFraction.padEnd(width, "0");
  const digitsB = wholeB + bFraction.padEnd(width, "0");
  return digitsA === digitsB ? 0 : digitsA < digitsB ? -1 : 1;
}

/** How to turn a setting on in the build's config file; `accountId` names the refused account, `yes` adds that `--yes` also needs `allow_real_with_yes`, and `verb` says what didn't happen. */
export function turnOnMessage(key: SettingKey, settings: TradeSettings, accountId = "", yes = false, verb = "traded"): string {
  const edit = settings.exists ? "edit" : "create";
  if (key === "max_stake") {
    return `To change the limit, ${edit} ${settings.path} and set "max_stake" to an amount, such as "1000.00" or 1000.00, or to false to remove it.\nFor details, see ${README_URL}`;
  }
  const current = key === "real_trading" ? settings.realTrading : settings.allowRealWithYes;
  const ids = [...(Array.isArray(current) ? current : []), accountId];
  const listed = `"${key}": [${ids.map((id) => JSON.stringify(id)).join(", ")}]`;
  const all = `"${key}": true`;
  const width = Math.max(listed.length, all.length) + 4;
  const problem = settings.problems[key];
  const lead =
    key === "real_trading"
      ? [`Real-money trading is turned off for ${accountId}, so nothing was ${verb}.`, `To turn it on, ${edit} ${settings.path} and set either:`]
      : [
          `--yes doesn't work on ${accountId}, so nothing was ${verb}.`,
          `Run the command in a terminal to confirm it, or ${edit} ${settings.path} and set either:`,
        ];
  const alsoYes = key === "real_trading" && yes && !onFor(settings.allowRealWithYes, accountId);
  return [
    lead[0],
    ...(problem === undefined ? [] : [problem]),
    lead[1],
    "",
    `  ${listed.padEnd(width)}(listed accounts only)`,
    `  ${all.padEnd(width)}(all your real accounts)`,
    "",
    ...(alsoYes ? ['--yes also needs "allow_real_with_yes", set the same way.'] : []),
    `You only need to do this once. For details, see ${README_URL}`,
  ].join("\n");
}

function capitalize(text: string): string {
  return `${text.charAt(0).toUpperCase()}${text.slice(1)}`;
}
