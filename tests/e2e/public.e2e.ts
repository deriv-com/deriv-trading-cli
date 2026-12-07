import { test } from "vitest";
import { check, checkExit, commandLabel, isRecord, parseJsonRecord, parseJsonRecords } from "./support/check.js";
import { runCli, withConfigHome } from "./support/cli.js";

const run = (args: string[]) => withConfigHome((configHome) => runCli(args, { configHome }));
const NOT_SIGNED_IN = '{"error":{"code":"unauthorized","message":"Not signed in. Run `deriv auth login`.","exitCode":3}}';
const KEYCHAIN_NOTE = "Note: couldn't reach the OS keychain, so a token stored there wasn't checked.";

test("[QTE-001] Quote printed", async () => {
  const args = ["quote", "R_100", "--type", "CALL", "--duration", "5t", "--amount", "10", "--output", "json"];
  const label = commandLabel(args);
  const result = await run(args);
  checkExit(label, result, 0);
  const record = parseJsonRecord(label, result.stdout);
  check(label, "the record has a numeric ask_price", typeof record.ask_price === "number");
  check(label, "the record has a numeric payout", typeof record.payout === "number");
});

test("[PAPI-003] Unknown symbol in a quote", async () => {
  const args = ["quote", "R_999", "--type", "CALL", "--duration", "5t", "--amount", "10", "--output", "json"];
  const label = commandLabel(args);
  const result = await run(args);
  checkExit(label, result, 1);
  check(label, "stdout is empty", result.stdout === "");
  check(label, "stderr is one line", result.stderr.trimEnd().split("\n").length === 1);
  const error = parseJsonRecord(label, result.stderr).error;
  check(label, "stderr is an api_error", isRecord(error) && error.code === "api_error" && error.exitCode === 1);
  check(label, "the error has the API's code", isRecord(error) && typeof error.apiCode === "string" && error.apiCode !== "");
});

test("[PAPI-003] JSON error", async () => {
  const args = ["market", "contracts", "R_999", "--output", "json"];
  const label = commandLabel(args);
  const result = await run(args);
  checkExit(label, result, 1);
  check(label, "stdout is empty", result.stdout === "");
  check(label, "stderr is one line", result.stderr.trimEnd().split("\n").length === 1);
  const error = parseJsonRecord(label, result.stderr).error;
  check(label, "stderr is an api_error", isRecord(error) && error.code === "api_error" && error.exitCode === 1);
});

test("[AUTO-002] List with no sign-in", async () => {
  const args = ["auto", "strategies", "--output", "json"];
  const label = commandLabel(args);
  const result = await run(args);
  checkExit(label, result, 0);
  const records = parseJsonRecords(label, result.stdout);
  const fields = "strategy_id,display_name,description,supported_contract_types";
  check(
    label,
    "every record has the four fields and no parameters",
    records.every((record) => Object.keys(record).join() === fields),
  );
  check(
    label,
    "the list holds martingale",
    records.some((record) => record.strategy_id === "martingale"),
  );
});

test("[AUTO-002] One strategy's parameters", async () => {
  const args = ["auto", "strategies", "martingale", "--output", "table"];
  const label = commandLabel(args);
  const result = await run(args);
  checkExit(label, result, 0);
  const lines = result.stdout.trimEnd().split("\n");
  check(label, "the header is name, type, required, description", lines[0]?.split(/ +/).join() === "name,type,required,description");
  const names = lines.slice(1).map((line) => line.split(/ +/)[0]);
  const expected = ["initial_stake", "max_stake", "multiplier", "take_profit", "stop_loss", "max_contracts"];
  check(
    label,
    "one row for each martingale parameter",
    expected.every((name) => names.includes(name)),
  );
});

test("[AUTO-002] Unknown strategy", async () => {
  const args = ["auto", "strategies", "nosuch", "--output", "json"];
  const label = commandLabel(args);
  const result = await run(args);
  checkExit(label, result, 2);
  check(label, "stdout is empty", result.stdout === "");
  const error = parseJsonRecord(label, result.stderr).error;
  check(label, "stderr says there is no such strategy", isRecord(error) && error.message === "The Deriv API has no strategy with that ID.");
  check(label, "stderr leaves out the ID", !result.stderr.includes("nosuch"));
});

test("[SCH-004] The list", async () => {
  const args = ["schema", "--output", "json"];
  const label = commandLabel(args);
  const result = await run(args);
  checkExit(label, result, 0);
  const rows = parseJsonRecords(label, result.stdout).map((record) => JSON.stringify(record));
  check(label, "the list holds time", rows.includes('{"call":"time","socket":"public","use_instead":null}'));
  check(label, "the list holds buy", rows.includes('{"call":"buy","socket":"account","use_instead":"deriv trade buy"}'));
  check(
    label,
    "the list holds the accounts list",
    rows.includes('{"call":"GET /trading/v1/options/accounts","socket":"gateway","use_instead":null}'),
  );
});

test("[SCH-003] A WebSocket call's schema", async () => {
  const args = ["schema", "proposal", "--output", "json"];
  const label = commandLabel(args);
  const result = await run(args);
  checkExit(label, result, 0);
  const record = parseJsonRecord(label, result.stdout);
  check(label, "call is proposal on the public socket", record.call === "proposal" && record.socket === "public" && record.use_instead === null);
  check(label, "the record has request and response schemas", isRecord(record.request) && isRecord(record.response));
});

test("[SCH-005] An unknown call", async () => {
  const args = ["schema", "payment_agent_list", "--output", "json"];
  const label = commandLabel(args);
  const result = await run(args);
  checkExit(label, result, 2);
  const error = parseJsonRecord(label, result.stderr).error;
  check(label, "stderr says the call isn't confirmed", isRecord(error) && error.message === "That call isn't on the CLI's confirmed list.");
  check(label, "the hint names deriv schema", isRecord(error) && error.hint === "Run `deriv schema` to see the calls.");
  check(label, "stderr leaves out the call", !result.stderr.includes("payment_agent_list"));
});

test("[GAPI-005] trading_times with no sign-in", async () => {
  const args = ["api", "ws", '{"trading_times":"today"}', "--output", "json"];
  const label = commandLabel(args);
  const result = await run(args);
  checkExit(label, result, 0);
  const markets = parseJsonRecords(label, result.stdout);
  check(label, "the list of markets isn't empty", markets.length > 0);
  const first = markets[0];
  check(label, "the first market has name and submarkets", first !== undefined && "name" in first && "submarkets" in first);
});

test("[GAPI-009] The service check needs no sign-in", async () => {
  const args = ["api", "rest", "GET", "/v1/health", "--output", "json"];
  const label = commandLabel(args);
  const result = await run(args);
  checkExit(label, result, 0);
  const record = parseJsonRecord(label, result.stdout);
  check(label, "the record has status 200 and a text body", record.status === 200 && typeof record.body === "string");
});

test("[ACCT-002] Not signed in", async () => {
  const args = ["balance", "--output", "json"];
  const label = commandLabel(args);
  const result = await run(args);
  checkExit(label, result, 3);
  check(label, "stdout is empty", result.stdout === "");
  const lines = result.stderr.trimEnd().split("\n");
  // A runner with no keychain service adds ACCT-002's keychain note before the error.
  check(label, "stderr is the Not signed in error", lines.at(-1) === NOT_SIGNED_IN && lines.slice(0, -1).every((line) => line === KEYCHAIN_NOTE));
});
