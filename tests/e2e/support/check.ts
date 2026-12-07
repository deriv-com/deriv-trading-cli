import type { CliResult } from "./cli.js";

/** A failed E2E check; its message is only `<command words>: <check name>`. */
export class E2ECheckError extends Error {
  override name = "E2ECheckError";
}

/** The CLI's commands, each group with its subcommands; a command with none is a leaf. */
export const COMMAND_PATHS: Readonly<Record<string, readonly string[]>> = {
  accounts: ["list", "create", "use", "reset-demo"],
  api: ["ws", "rest"],
  auth: ["login", "status", "logout"],
  auto: ["strategies", "start", "list", "get", "pause", "stop", "resume"],
  balance: [],
  config: ["list", "get"],
  market: ["symbols", "ticks", "history", "times", "contracts"],
  portfolio: [],
  "profit-table": [],
  quote: [],
  schema: [],
  statement: [],
  trade: ["buy", "sell", "cancel", "update", "watch"],
};

/** `deriv` plus the longest known command path that `args` starts with, so no operand or option value is kept. */
export function commandLabel(args: readonly string[]): string {
  const [first = "", second = ""] = args;
  const subcommands = Object.hasOwn(COMMAND_PATHS, first) ? COMMAND_PATHS[first] : undefined;
  if (subcommands === undefined) return "deriv";
  return subcommands.includes(second) ? `deriv ${first} ${second}` : `deriv ${first}`;
}

/** Throws `<label>: <name>` when `ok` is false. */
export function check(label: string, name: string, ok: boolean): asserts ok {
  if (!ok) throw new E2ECheckError(`${label}: ${name}`);
}

/** `JSON.parse`'s reviver with the source text of a primitive value (ES2025 JSON.parse source text access). */
type SourceReviver = (this: unknown, key: string, value: unknown, context?: { source?: string }) => unknown;

/** Parses `text`, keeping the number under each of `rawKeys` as the digits sent, so a long ID isn't rounded. */
function parse(text: string, rawKeys: readonly string[] = []): unknown {
  const reviver: SourceReviver = (key, value, context) =>
    typeof value === "number" && rawKeys.includes(key) && context?.source !== undefined ? context.source : value;
  try {
    return JSON.parse(text, reviver as (this: unknown, key: string, value: unknown) => unknown) as unknown;
  } catch {
    return undefined;
  }
}

export type JsonRecord = Record<string, unknown>;

export function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Parses stdout as a JSON list, failing with `<label>: stdout is a JSON list` and never the parse error. */
export function parseJsonList(label: string, stdout: string, rawKeys: readonly string[] = []): unknown[] {
  const value = parse(stdout, rawKeys);
  check(label, "stdout is a JSON list", Array.isArray(value));
  return value;
}

/** Parses `text` as one JSON record, or `undefined` when it isn't one. */
export function tryJsonRecord(text: string): JsonRecord | undefined {
  const value = parse(text);
  return isRecord(value) ? value : undefined;
}

/** Parses stdout as one JSON record, failing with `<label>: stdout is a JSON record`. */
export function parseJsonRecord(label: string, stdout: string): JsonRecord {
  const value = tryJsonRecord(stdout);
  check(label, "stdout is a JSON record", value !== undefined);
  return value;
}

/** Parses stdout as a JSON list of records, each number under `rawKeys` kept as the digits sent. */
export function parseJsonRecords(label: string, stdout: string, rawKeys: readonly string[] = []): JsonRecord[] {
  const list = parseJsonList(label, stdout, rawKeys);
  check(label, "every item is a record", list.every(isRecord));
  return list as JsonRecord[];
}

/** The `error` record in stderr's last line, or `undefined` when that line isn't a JSON error record. */
export function lastErrorRecord(stderr: string): JsonRecord | undefined {
  const value = parse(stderr.trimEnd().split("\n").at(-1) ?? "");
  return isRecord(value) && isRecord(value.error) ? value.error : undefined;
}

/** ` (got <code>)` for an exit code the CLI chose (a whole number from 0 to 255), otherwise nothing. */
export function exitNote(code: number | null): string {
  return code !== null && Number.isInteger(code) && code >= 0 && code <= 255 ? ` (got ${code})` : "";
}

const API_CODE = /^[A-Z][A-Za-z]{2,40}$/;

/** ` (got <code>)` for an API error code of 3 to 41 letters that starts with a capital, never a message, ID or value; otherwise nothing. */
export function apiCodeNote(code: unknown): string {
  return typeof code === "string" && API_CODE.test(code) ? ` (got ${code})` : "";
}

/** Fails with `<label>: exits <code>`, and the exit code it got, unless the run exited with `code`. */
export function checkExit(label: string, result: Pick<CliResult, "code">, code: number): void {
  check(label, `exits ${code}${exitNote(result.code)}`, result.code === code);
}

/** Whether `record`'s keys start with `keys`, in that order. */
export function keysStartWith(record: JsonRecord, keys: readonly string[]): boolean {
  return Object.keys(record).slice(0, keys.length).join("\n") === keys.join("\n");
}

/** The cells of each non-empty line of a table, split on runs of two or more spaces. */
export function tableRows(stdout: string): string[][] {
  return stdout
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => line.trim().split(/\s{2,}/));
}

/** Whether `record` starts with `account_id` and `account_type`, for an account of `accountType` (and `accountId` when given). */
export function isAccountRecord(record: JsonRecord, accountType: "demo" | "real", accountId?: unknown): boolean {
  return (
    keysStartWith(record, ["account_id", "account_type"]) &&
    record.account_type === accountType &&
    (accountId === undefined || record.account_id === accountId)
  );
}

/** Whether an `accounts list` record is a demo account marked in use, with `real_trading` `null` (ACCT-003). */
export function isDemoInUse(record: JsonRecord | undefined): boolean {
  return record !== undefined && record.account_type === "demo" && record.in_use === true && record.real_trading === null;
}
