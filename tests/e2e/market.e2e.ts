import { test } from "vitest";
import { check, checkExit, commandLabel, keysStartWith, parseJsonRecord, parseJsonRecords } from "./support/check.js";
import { runCli, streamCli, withConfigHome } from "./support/cli.js";

const run = (args: string[]) => withConfigHome((configHome) => runCli(args, { configHome }));
const isNumber = (value: unknown) => typeof value === "number" && Number.isFinite(value);

test("[MKT-002] Symbols as JSON", async () => {
  const args = ["market", "symbols", "--output", "json"];
  const label = commandLabel(args);
  const result = await run(args);
  checkExit(label, result, 0);
  const records = parseJsonRecords(label, result.stdout);
  check(
    label,
    "every record has an underlying_symbol",
    records.every((record) => typeof record.underlying_symbol === "string"),
  );
  check(
    label,
    "the list holds R_100",
    records.some((record) => record.underlying_symbol === "R_100"),
  );
});

test("[MKT-003] Latest tick", async () => {
  const args = ["market", "ticks", "R_100", "--output", "json"];
  const label = commandLabel(args);
  const result = await run(args);
  checkExit(label, result, 0);
  const record = parseJsonRecord(label, result.stdout);
  check(label, "the record's symbol is R_100", record.symbol === "R_100");
  check(label, "the record has a numeric quote", isNumber(record.quote));
});

test("[MKT-004] NDJSON stream", async () => {
  const args = ["market", "ticks", "R_100", "--follow", "--output", "ndjson"];
  const label = commandLabel(args);
  const result = await withConfigHome((configHome) => streamCli(args, { configHome, lines: 3 }));
  check(label, "three lines arrive", result.lines.length === 3);
  const ticks = result.lines.map((line) => parseJsonRecord(label, line));
  check(
    label,
    "every line is an R_100 tick",
    ticks.every((tick) => tick.symbol === "R_100" && isNumber(tick.quote)),
  );
  check(
    label,
    "ticks arrive in order",
    ticks.every((tick, index) => index === 0 || Number(tick.epoch) >= Number(ticks[index - 1]?.epoch)),
  );
  checkExit(label, result, 0);
});

test("[MKT-005] Default history", async () => {
  const args = ["market", "history", "R_100", "--output", "json"];
  const label = commandLabel(args);
  const result = await run(args);
  checkExit(label, result, 0);
  const records = parseJsonRecords(label, result.stdout);
  check(label, "between 1 and 100 ticks", records.length > 0 && records.length <= 100);
  check(
    label,
    "every record is an epoch and quote",
    records.every((record) => Object.keys(record).join() === "epoch,quote" && isNumber(record.epoch) && isNumber(record.quote)),
  );
});

test("[MKT-005] Candles", async () => {
  const args = ["market", "history", "R_100", "--style", "candles", "--granularity", "60", "--count", "10", "--output", "json"];
  const label = commandLabel(args);
  const result = await run(args);
  checkExit(label, result, 0);
  const records = parseJsonRecords(label, result.stdout);
  check(label, "between 1 and 10 candles", records.length > 0 && records.length <= 10);
  const fields = ["epoch", "open", "high", "low", "close"];
  check(
    label,
    "every candle has epoch, open, high, low and close",
    records.every((record) => fields.every((field) => isNumber(record[field]))),
  );
});

test("[MKT-006] Default date", async () => {
  const args = ["market", "times", "--output", "json"];
  const label = commandLabel(args);
  const result = await run(args);
  checkExit(label, result, 0);
  const records = parseJsonRecords(label, result.stdout);
  check(label, "the list is not empty", records.length > 0);
  const fields = ["market", "submarket", "underlying_symbol", "name", "open", "close", "settlement", "trading_days", "events"];
  check(
    label,
    "every record has the trading-time fields in order",
    records.every((record) => keysStartWith(record, fields)),
  );
});

test("[MKT-006] Invalid date", async () => {
  const args = ["market", "times", "--date", "tomorrow", "--output", "json"];
  const label = commandLabel(args);
  const result = await run(args);
  checkExit(label, result, 2);
  check(label, "stdout is empty", result.stdout === "");
});

test("[MKT-007] Contracts for a symbol", async () => {
  const args = ["market", "contracts", "R_100", "--output", "json"];
  const label = commandLabel(args);
  const result = await run(args);
  checkExit(label, result, 0);
  const records = parseJsonRecords(label, result.stdout);
  check(label, "the list is not empty", records.length > 0);
  check(
    label,
    "every record has a contract_type and contract_category",
    records.every((record) => typeof record.contract_type === "string" && typeof record.contract_category === "string"),
  );
});
