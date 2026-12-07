import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { AuthContext } from "./context.js";
import { writeJsonFile } from "./credentials.js";
import { CliError } from "./errors.js";
import { ExitCode } from "./exit-codes.js";
import { isPlainObject } from "./objects.js";
import { isRawNumber, PLAIN_DECIMAL, parseReply, rawNumber, type JsonValue } from "./raw-json.js";

type ConfigFile = Record<string, unknown>;

/** Why a config file can't be used: a read error other than a missing file, a JSON syntax error, or another shape. */
export type ConfigProblem = "read" | "json" | "shape";

/** A config file that can't be read or isn't the saved shape. */
export interface UnreadableConfig {
  unreadablePath: string;
  problem: ConfigProblem;
}

/** The trade settings kept in the config file. */
export type SettingKey = "real_trading" | "allow_real_with_yes" | "max_stake";

/** Every key `deriv config` shows, in order. */
export const CONFIG_KEYS = ["default_account", "real_trading", "allow_real_with_yes", "max_stake"] as const;

export type ConfigKey = (typeof CONFIG_KEYS)[number];

/** The stake limit of a real-account `buy` when `max_stake` isn't set. */
export const DEFAULT_MAX_STAKE = "500.00";

/** The stake limit in effect: the amount, the default when unset, `NO_STAKE_LIMIT` or `INVALID_STAKE`. */
export function stakeLimitInEffect(maxStake: TradeSettings["maxStake"]): string | typeof NO_STAKE_LIMIT | typeof INVALID_STAKE {
  return maxStake ?? DEFAULT_MAX_STAKE;
}

/** The build's own config file: `config.json` for the published build, `config.<environment>.json` for any other. */
export function configPath(auth: AuthContext): string {
  return join(auth.configDir, auth.environment === "production" ? "config.json" : `config.${auth.environment}.json`);
}

/** The saved default account, or why the config file can't be read; never throws on a bad file. */
export function readSavedAccount(auth: AuthContext): { id: string | undefined } | UnreadableConfig {
  const config = readConfig(auth);
  if (isUnreadable(config)) return unreadable(auth, config);
  const id = config?.default_account;
  return { id: typeof id === "string" ? id : undefined };
}

/** Throws `UnreadableConfigError` when the config file isn't valid JSON, so saving to it would lose its settings. */
export function checkConfigSavable(auth: AuthContext): void {
  const config = readJsonObject(auth);
  if (isUnreadable(config) && config.problem === "json") throw new UnreadableConfigError(configPath(auth), "json");
}

/** Replaces the config file with `{}`, so every setting is its default; creates no file. Returns false when the file can't be replaced. */
export function resetConfig(auth: AuthContext): boolean {
  const path = configPath(auth);
  if (!existsSync(path)) return true;
  try {
    writeJsonFile(auth.configDir, path, {});
    return true;
  } catch {
    return false;
  }
}

/** Saves `id` as `default_account`, keeping every other key; refuses a file that isn't valid JSON, and replaces one that can't be read or isn't a JSON object. */
export function writeDefaultAccount(auth: AuthContext, id: string): void {
  const config = readJsonObject(auth);
  if (isUnreadable(config) && config.problem === "json") throw new UnreadableConfigError(configPath(auth), "json");
  const kept = isUnreadable(config) || config === undefined ? {} : config;
  try {
    writeJsonFile(auth.configDir, configPath(auth), { ...kept, default_account: id });
  } catch {
    throw new CliError(
      ExitCode.Unexpected,
      `The CLI can't save the config file ${configPath(auth)}. Delete it, then run \`deriv accounts use\` again.`,
    );
  }
}

/** A per-account setting: on for every real account, on for the listed IDs, or off. */
export type AccountSetting = true | string[] | false;

/** A `max_stake` that isn't a plain decimal, as a JSON string or number. */
export const INVALID_STAKE = Symbol("invalid max_stake");

/** A `max_stake` of JSON `false`: a real-account `buy` has no stake limit. */
export const NO_STAKE_LIMIT = Symbol("no max_stake");

export interface TradeSettings {
  realTrading: AccountSetting;
  allowRealWithYes: AccountSetting;
  /** Undefined when unset, which means the default limit. */
  maxStake: string | undefined | typeof NO_STAKE_LIMIT | typeof INVALID_STAKE;
  path: string;
  exists: boolean;
  /** Why each invalid setting in the file isn't valid, and what it does. */
  problems: Partial<Record<SettingKey, string>>;
}

/** One setting as `deriv config` shows it: the value in effect, where it comes from, and any problem with it. */
export type ConfigSetting = {
  key: ConfigKey;
  value: JsonValue;
  source: "file" | "default";
  problem: string | null;
};

/** The config file as `deriv config` shows it, with the trade settings read from the same parse. */
export interface ConfigDescription {
  path: string;
  exists: boolean;
  settings: ConfigSetting[];
  trade: TradeSettings;
}

/** The trade settings in the build's config file, or why the file can't be read or isn't the saved shape. */
export function readTradeSettings(auth: AuthContext): TradeSettings | UnreadableConfig {
  const config = readConfig(auth);
  if (isUnreadable(config)) return unreadable(auth, config);
  return tradeSettings(configPath(auth), config);
}

/** Each setting in effect, its source and problem, from one read of the config file. */
export function describeConfig(auth: AuthContext): ConfigDescription | UnreadableConfig {
  const config = readConfig(auth);
  if (isUnreadable(config)) return unreadable(auth, config);
  const trade = tradeSettings(configPath(auth), config);
  const defaultAccount = config?.default_account;
  const values: Record<ConfigKey, JsonValue> = {
    default_account: typeof defaultAccount === "string" ? defaultAccount : null,
    real_trading: trade.realTrading,
    allow_real_with_yes: trade.allowRealWithYes,
    max_stake: stakeValue(trade.maxStake),
  };
  const settings = CONFIG_KEYS.map((key) => ({
    key,
    value: values[key],
    source: config?.[key] === undefined ? ("default" as const) : ("file" as const),
    problem: key === "default_account" ? null : (trade.problems[key] ?? null),
  }));
  return { path: trade.path, exists: trade.exists, settings, trade };
}

/** The stake limit a `buy` uses, as JSON: the amount with its digits, `false` for no limit, or `null` when `max_stake` isn't valid. */
export function stakeValue(maxStake: TradeSettings["maxStake"]): JsonValue {
  const limit = stakeLimitInEffect(maxStake);
  if (limit === INVALID_STAKE) return null;
  if (limit === NO_STAKE_LIMIT) return false;
  return rawNumber(limit);
}

function tradeSettings(path: string, config: ConfigFile | undefined): TradeSettings {
  const problems: TradeSettings["problems"] = {};
  const realTrading = accountSetting(config?.real_trading);
  const allowRealWithYes = config?.allow_real_with_yes === undefined ? true : accountSetting(config.allow_real_with_yes);
  const maxStake = stakeLimit(config?.max_stake);
  for (const key of ["real_trading", "allow_real_with_yes", "max_stake"] as const) {
    const problem = settingProblem(key, config?.[key]);
    if (problem !== undefined) problems[key] = problem;
  }
  return { realTrading, allowRealWithYes, maxStake, path, exists: config !== undefined, problems };
}

function stakeLimit(value: unknown): TradeSettings["maxStake"] {
  if (value === undefined) return undefined;
  if (value === false) return NO_STAKE_LIMIT;
  const text = typeof value === "string" ? value : isRawNumber(value) ? value.rawJSON : undefined;
  return text !== undefined && PLAIN_DECIMAL.test(text) ? text : INVALID_STAKE;
}

/** JSON `true`, or a non-empty list of strings; anything else is off. */
function accountSetting(value: unknown): AccountSetting {
  if (value === true) return true;
  if (Array.isArray(value) && value.length > 0 && value.every((id) => typeof id === "string")) return value as string[];
  return false;
}

function isValidAccountSetting(value: unknown): boolean {
  return value === true || value === false || (Array.isArray(value) && value.every((id) => typeof id === "string"));
}

/** Why a setting's value in the file isn't valid and what it does, in one sentence; undefined when it is valid or unset. */
function settingProblem(key: SettingKey, value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (key === "max_stake") {
    if (stakeLimit(value) !== INVALID_STAKE) return undefined;
    if (value === "false") {
      return 'Write false without quotes to remove the limit; "false" in quotes is text, so every real-account buy, auto start and auto resume is refused until you fix it.';
    }
    return 'Write an amount such as 1000.00 or "1000.00", or false for no limit; until you fix it, every real-account buy, auto start and auto resume is refused.';
  }
  if (isValidAccountSetting(value)) return undefined;
  if (value === "true") return `Use true or a list of account IDs; "true" in quotes is text, so ${key} is off until you fix it.`;
  return `Use true or a list of account IDs in quotes, such as ["ROT90000002"]; any other value means ${key} is off.`;
}

const PROBLEM_TEXT: Record<ConfigProblem, string> = {
  read: "can't be read",
  json: "isn't valid JSON (look for a missing comma or quote)",
  shape: 'isn\'t in the expected shape: one JSON object, with "default_account" as an account ID in quotes',
};

/** Says what is wrong with the config file, as `config file <path> <problem>`. */
export function unreadableConfigText(path: string, problem: ConfigProblem): string {
  return `config file ${path} ${PROBLEM_TEXT[problem]}`;
}

class Unreadable {
  constructor(readonly problem: ConfigProblem) {}
}

function isUnreadable(value: unknown): value is Unreadable {
  return value instanceof Unreadable;
}

function unreadable(auth: AuthContext, { problem }: Unreadable): UnreadableConfig {
  return { unreadablePath: configPath(auth), problem };
}

/** The config file in the saved shape; undefined when there is no file, or why it can't be used. */
function readConfig(auth: AuthContext): ConfigFile | undefined | Unreadable {
  const file = readJsonObject(auth);
  if (isUnreadable(file) || file === undefined) return file;
  return file.default_account === undefined || typeof file.default_account === "string" ? file : new Unreadable("shape");
}

/** The parsed file when it is a JSON object, numbers keeping their digits; undefined when there is no file, or why it can't be used. */
function readJsonObject(auth: AuthContext): ConfigFile | undefined | Unreadable {
  let text: string;
  try {
    text = readFileSync(configPath(auth), "utf8");
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? undefined : new Unreadable("read");
  }
  let file: unknown;
  try {
    file = parseReply(text);
  } catch {
    return new Unreadable("json");
  }
  return isPlainObject(file) ? file : new Unreadable("shape");
}

/** The error for a config file that can't be read or isn't the saved shape. */
export class UnreadableConfigError extends CliError {
  constructor(
    readonly path: string,
    readonly problem: ConfigProblem,
  ) {
    super(
      ExitCode.Unexpected,
      `The ${unreadableConfigText(path, problem)}. Fix it and keep your settings, such as "real_trading"; delete it only as a last resort, then run \`deriv accounts use\` again.`,
    );
  }
}
