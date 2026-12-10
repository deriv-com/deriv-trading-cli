import { stat } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, describe, inject, test } from "vitest";
import {
  apiCodeNote,
  check,
  checkExit,
  commandLabel,
  isAccountRecord,
  isDemoInUse,
  isRecord,
  keysStartWith,
  parseJsonRecord,
  parseJsonRecords,
  type JsonRecord,
} from "../support/check.js";
import { runCli, streamCli } from "../support/cli.js";
import { checkStake, STAKES } from "../support/stakes.js";
import {
  CANCEL_GAP_MS,
  checkClosed,
  checkCredentialsFile,
  checkLeftovers,
  checkRunEnded,
  checkSignIn,
  closeLeftovers,
  CONTRACT_CHANGE_GAP_MS,
  contractField,
  contractIdIn,
  contractUpdateTooFrequent,
  LEFTOVERS_HOOK_MS,
  leftoversBudget,
  leftoversOn,
  LOGIN_TIMEOUT_MS,
  newIds,
  openIds,
  pollUntil,
  runCount,
  SAME_START_RETRY_MS,
  sameStartSellTime,
  SELLABLE_WAIT,
  SELLABLE_WAIT_MS,
  smallestMultiplier,
  timeoutFor,
  TOO_FREQUENT_RETRY_MS,
  waitSince,
  waitUntilSellable,
} from "./preconditions.js";

const configHome = inject("configHome");
const environment = inject("environment");
const loginExit = inject("loginExit");
const signInFailure = inject("signInFailure");
const run = (args: string[]) => runCli(args, { configHome });
const isDemoRecord = (record: JsonRecord) => isAccountRecord(record, "demo");
/** The leftover cleanup's budget. */
const LEFTOVERS_BUDGET_MS = leftoversBudget(LEFTOVERS_HOOK_MS);
/** The final cleanup's time limit. */
const CLEANUP_HOOK_MS = 600_000;
/** The final cleanup's budget for stopping runs and closing contracts. */
const CLEANUP_BUDGET_MS = leftoversBudget(CLEANUP_HOOK_MS);
/** A demo run's parameters: no buy in the run above the smallest stake. */
const RUN_PARAMS = JSON.stringify({ take_profit: "5", stop_loss: "5", max_stake: STAKES.options });

/** The cleanups' commands on the demo account. */
const demoLeftovers = (fallback?: () => string[]) =>
  leftoversOn(configHome, [], { statuses: ["running", "paused"], close: (action, id) => run(["trade", action, id, "--output", "json"]), fallback });

/** The contract's `is_valid_to_sell`. */
const sellable = (home: string, contractId: string) => contractField(home, contractId, "is_valid_to_sell");

/** The mode bits of `path`, or `undefined` when it doesn't exist. */
async function modeOf(path: string): Promise<number | undefined> {
  return stat(path).then(
    (entry) => entry.mode & 0o777,
    () => undefined,
  );
}

describe("signed-in sign-in", () => {
  test(
    "[AUTH-002] Successful browser sign-in",
    async () => {
      checkSignIn(signInFailure);
      const label = "deriv auth login";
      check(label, "exits 0", loginExit === 0);
      check(label, "the token is stored in credentials.json with mode 0600", await checkCredentialsFile(configHome));
    },
    LOGIN_TIMEOUT_MS,
  );
});

describe.skipIf(signInFailure !== null)("signed-in demo account", () => {
  let contractId: string | undefined;
  let multipliersId: string | undefined;
  let multipliersChangedAt: number | undefined;
  let multiplier: string | undefined;
  let runId: string | undefined;
  const open = new Set<string>();
  let leftovers: number | null = null;

  beforeAll(async () => {
    leftovers = await closeLeftovers(demoLeftovers(), { budgetMs: LEFTOVERS_BUDGET_MS }).catch(() => null);
  }, LEFTOVERS_HOOK_MS);

  afterAll(async () => {
    checkClosed(
      await closeLeftovers(
        demoLeftovers(() => [...open]),
        { budgetMs: CLEANUP_BUDGET_MS, fallbackRuns: () => (runId === undefined ? [] : [runId]) },
      ).catch(() => null),
    );
  }, CLEANUP_HOOK_MS);

  test("[AUTH-009] Signed in through the browser", async () => {
    const args = ["auth", "status", "--output", "json"];
    const label = commandLabel(args);
    const result = await run(args);
    checkExit(label, result, 0);
    const record = parseJsonRecord(label, result.stdout);
    check(label, "signedIn is true", record.signedIn === true);
    check(label, "environment is the build's environment", record.environment === environment);
    const scopes = Array.isArray(record.scopes) ? record.scopes : [];
    check(label, "scopes are trade and account_manage", scopes.includes("trade") && scopes.includes("account_manage"));
  });

  test("[CRED-002] Fallback file", async () => {
    const label = "deriv auth login";
    check(label, "the config folder's mode is 0700", (await modeOf(join(configHome, "deriv"))) === 0o700);
    check(label, "credentials.json's mode is 0600", (await modeOf(join(configHome, "deriv", "credentials.json"))) === 0o600);
  });

  test("[ACCT-003] Demo account in use when nothing is saved", async () => {
    const args = ["accounts", "list", "--output", "json"];
    const label = commandLabel(args);
    const result = await run(args);
    checkExit(label, result, 0);
    const records = parseJsonRecords(label, result.stdout);
    check(label, "the first record is the demo account in use", isDemoInUse(records[0]));
    check(
      label,
      "no other record is in use",
      records.slice(1).every((record) => record.in_use === false),
    );
  });

  test("[ADAT-001] Default demo account", async () => {
    const args = ["balance", "--output", "json"];
    const label = commandLabel(args);
    const result = await run(args);
    checkExit(label, result, 0);
    const record = parseJsonRecord(label, result.stdout);
    check(label, "the record starts with the demo account", isDemoRecord(record));
    check(label, "the record has a numeric balance", typeof record.balance === "number");
  });

  test(
    "[TRD-004] Dry run on demo",
    async () => {
      const before = await openIds(configHome);
      const args = ["trade", "buy", "R_100", "--type", "CALL", "--duration", "5m", "--amount", STAKES.options, "--dry-run", "--output", "json"];
      const label = commandLabel(args);
      const result = await run(args);
      checkStake(label, result.code, result.stderr);
      checkExit(label, result, 0);
      const record = parseJsonRecord(label, result.stdout);
      check(label, "the record starts with the demo account", isDemoRecord(record));
      check(label, "the record has a numeric ask_price and payout", typeof record.ask_price === "number" && typeof record.payout === "number");
      check(label, "no contract was bought", newIds(before, await openIds(configHome)).length === 0);
    },
    timeoutFor(3),
  );

  test("[TRD-002] Demo buy", async () => {
    const args = ["trade", "buy", "R_100", "--type", "CALL", "--duration", "5m", "--amount", STAKES.options, "--output", "json"];
    const label = commandLabel(args);
    const result = await run(args);
    checkStake(label, result.code, result.stderr);
    checkExit(label, result, 0);
    contractId = contractIdIn(result.stdout);
    check(label, "the contract_id is a whole number", contractId !== undefined);
    open.add(contractId);
    const record = parseJsonRecord(label, result.stdout);
    check(
      label,
      "the record has contract_id, transaction_id, buy_price and payout",
      ["contract_id", "transaction_id", "buy_price", "payout"].every((field) => field in record),
    );
  });

  test("[ADAT-003] An open contract", async () => {
    const args = ["portfolio", "--output", "json"];
    const label = commandLabel(args);
    check(label, "a contract was bought", contractId !== undefined);
    const result = await run(args);
    checkExit(label, result, 0);
    const records = parseJsonRecords(label, result.stdout, ["contract_id"]);
    check(label, "every record starts with the demo account", records.every(isDemoRecord));
    check(
      label,
      "the list holds the bought contract",
      records.some((record) => record.contract_id === contractId),
    );
  });

  test("[TRD-009] Ctrl+C", async () => {
    check("deriv trade watch", "a contract was bought", contractId !== undefined);
    const args = ["trade", "watch", contractId, "--output", "ndjson"];
    const label = commandLabel(args);
    const result = await streamCli(args, { configHome, lines: 1 });
    check(label, "one line arrives", result.lines.length === 1);
    check(label, "the line starts with the demo account", isDemoRecord(parseJsonRecord(label, result.lines[0] ?? "")));
    checkExit(label, result, 0);
  });

  test(
    "[TRD-005] Sell at market price",
    async () => {
      check("deriv trade sell", "a contract was bought", contractId !== undefined);
      await waitUntilSellable(configHome, contractId, SELLABLE_WAIT, sellable);
      const args = ["trade", "sell", contractId, "--output", "json"];
      const label = commandLabel(args);
      const result = await run(args);
      checkExit(label, result, 0);
      open.delete(contractId);
      const record = parseJsonRecord(label, result.stdout);
      check(label, "the record has sold_for and transaction_id", "sold_for" in record && "transaction_id" in record);
    },
    timeoutFor(1, SELLABLE_WAIT_MS),
  );

  test("[TRD-010] Contract already closed", async () => {
    check("deriv trade sell", "a contract was sold", contractId !== undefined && !open.has(contractId));
    const args = ["trade", "sell", contractId, "--output", "json"];
    const label = commandLabel(args);
    const result = await run(args);
    checkExit(label, result, 1);
    const error = parseJsonRecord(label, result.stderr).error;
    check(label, "stderr is an api_error", isRecord(error) && error.code === "api_error");
  });

  test("[ADAT-004] Transactions as JSON", async () => {
    const args = ["statement", "--output", "json"];
    const label = commandLabel(args);
    const result = await run(args);
    checkExit(label, result, 0);
    check(label, "every record starts with the demo account", parseJsonRecords(label, result.stdout).every(isDemoRecord));
  });

  test("[ADAT-005] Closed contracts as JSON", async () => {
    const args = ["profit-table", "--output", "json"];
    const label = commandLabel(args);
    const result = await run(args);
    checkExit(label, result, 0);
    check(label, "every record starts with the demo account", parseJsonRecords(label, result.stdout).every(isDemoRecord));
  });

  test(
    "[TRD-002] Multipliers with take profit, stop loss and deal cancellation",
    async () => {
      const contractsArgs = ["market", "contracts", "R_100", "--output", "json"];
      const contractsLabel = commandLabel(contractsArgs);
      const contracts = await run(contractsArgs);
      checkExit(contractsLabel, contracts, 0);
      multiplier = smallestMultiplier(contractsLabel, contracts.stdout);
      const args = [
        "trade",
        "buy",
        "R_100",
        "--type",
        "MULTUP",
        "--amount",
        STAKES.multipliers,
        "--multiplier",
        multiplier,
        "--take-profit",
        "5",
        "--stop-loss",
        "0.50",
        "--output",
        "json",
      ];
      const label = commandLabel(args);
      const result = await run(args);
      checkStake(label, result.code, result.stderr);
      checkExit(label, result, 0);
      multipliersChangedAt = Date.now();
      multipliersId = contractIdIn(result.stdout);
      check(label, "the contract_id is a whole number", multipliersId !== undefined);
      open.add(multipliersId);
    },
    timeoutFor(2),
  );

  test(
    "[TRD-007] Set take profit",
    async () => {
      check("deriv trade update", "a Multipliers contract was bought", multipliersId !== undefined);
      const args = ["trade", "update", multipliersId, "--take-profit", "3", "--output", "json"];
      const label = commandLabel(args);
      await waitSince(multipliersChangedAt, CONTRACT_CHANGE_GAP_MS);
      let result = await run(args);
      if (result.code === 1 && contractUpdateTooFrequent(result.stderr)) {
        await new Promise((resolve) => setTimeout(resolve, TOO_FREQUENT_RETRY_MS));
        result = await run(args);
      }
      checkExit(label, result, 0);
      multipliersChangedAt = Date.now();
      const record = parseJsonRecord(label, result.stdout);
      check(
        label,
        "the record starts with the demo account and the contract",
        isDemoRecord(record) && keysStartWith(record, ["account_id", "account_type", "contract_id"]),
      );
      check(label, "the record holds take_profit", "take_profit" in record);
    },
    timeoutFor(2, CONTRACT_CHANGE_GAP_MS + TOO_FREQUENT_RETRY_MS),
  );

  test(
    "[TRD-007] Remove stop loss",
    async () => {
      check("deriv trade update", "a Multipliers contract was bought", multipliersId !== undefined);
      const args = ["trade", "update", multipliersId, "--no-stop-loss", "--output", "json"];
      const label = commandLabel(args);
      await waitSince(multipliersChangedAt, CONTRACT_CHANGE_GAP_MS);
      let result = await run(args);
      if (result.code === 1 && contractUpdateTooFrequent(result.stderr)) {
        await new Promise((resolve) => setTimeout(resolve, TOO_FREQUENT_RETRY_MS));
        result = await run(args);
      }
      checkExit(label, result, 0);
      multipliersChangedAt = Date.now();
      const record = parseJsonRecord(label, result.stdout);
      check(
        label,
        "the record starts with the demo account and the contract",
        isDemoRecord(record) && keysStartWith(record, ["account_id", "account_type", "contract_id"]),
      );
    },
    timeoutFor(2, CONTRACT_CHANGE_GAP_MS + TOO_FREQUENT_RETRY_MS),
  );

  test("[TRD-008] History on the demo account", async () => {
    check("deriv trade update", "a Multipliers contract was bought", multipliersId !== undefined);
    const args = ["trade", "update", multipliersId, "--history", "--output", "json"];
    const label = commandLabel(args);
    const result = await run(args);
    checkExit(label, result, 0);
    const records = parseJsonRecords(label, result.stdout);
    check(label, "the changes are listed", records.length > 0);
    check(label, "every record starts with the demo account", records.every(isDemoRecord));
  });

  test("[TRD-006] Contract without deal cancellation", async () => {
    check("deriv trade cancel", "a Multipliers contract was bought", multipliersId !== undefined);
    const args = ["trade", "cancel", multipliersId, "--output", "json"];
    const label = commandLabel(args);
    const result = await run(args);
    checkExit(label, result, 1);
    const error = parseJsonRecord(label, result.stderr).error;
    const apiCode = isRecord(error) && error.code === "api_error" ? error.apiCode : undefined;
    check(label, `stderr is DealCancellationNotBought${apiCodeNote(apiCode)}`, apiCode === "DealCancellationNotBought");
  });

  test(
    "[TRD-005] Sell at market price: the Multipliers contract",
    async () => {
      check("deriv trade sell", "a Multipliers contract was bought", multipliersId !== undefined);
      await waitUntilSellable(configHome, multipliersId, SELLABLE_WAIT, sellable);
      const args = ["trade", "sell", multipliersId, "--output", "json"];
      const label = commandLabel(args);
      const result = await run(args);
      checkExit(label, result, 0);
      open.delete(multipliersId);
      const record = parseJsonRecord(label, result.stdout);
      check(label, "the record has sold_for and transaction_id", "sold_for" in record && "transaction_id" in record);
    },
    timeoutFor(1, SELLABLE_WAIT_MS),
  );

  test(
    "[TRD-006] Cancel during deal cancellation",
    async () => {
      check("deriv trade buy", "the multiplier was read", multiplier !== undefined);
      const buyArgs = [
        "trade",
        "buy",
        "R_100",
        "--type",
        "MULTUP",
        "--amount",
        STAKES.multipliers,
        "--multiplier",
        multiplier,
        "--deal-cancellation",
        "60m",
        "--output",
        "json",
      ];
      const buyLabel = commandLabel(buyArgs);
      const bought = await run(buyArgs);
      checkStake(buyLabel, bought.code, bought.stderr);
      checkExit(buyLabel, bought, 0);
      const boughtAt = Date.now();
      const id = contractIdIn(bought.stdout);
      check(buyLabel, "the contract_id is a whole number", id !== undefined);
      open.add(id);
      const args = ["trade", "cancel", id, "--output", "json"];
      const label = commandLabel(args);
      await waitSince(boughtAt, CANCEL_GAP_MS);
      let result = await run(args);
      if (result.code === 1 && sameStartSellTime(result.stderr)) {
        await new Promise((resolve) => setTimeout(resolve, SAME_START_RETRY_MS));
        result = await run(args);
      }
      checkExit(label, result, 0);
      open.delete(id);
      const record = parseJsonRecord(label, result.stdout);
      check(label, "the record has sold_for and transaction_id", "sold_for" in record && "transaction_id" in record);
    },
    timeoutFor(3, CANCEL_GAP_MS + SAME_START_RETRY_MS),
  );

  test(
    "[AUTO-008] Demo dry run",
    async () => {
      const before = await runCount(configHome);
      const args = [
        "auto",
        "start",
        "martingale",
        "R_100",
        "--type",
        "CALL",
        "--amount",
        STAKES.options,
        "--duration",
        "5t",
        "--params",
        RUN_PARAMS,
        "--dry-run",
        "--output",
        "json",
      ];
      const label = commandLabel(args);
      const result = await run(args);
      checkStake(label, result.code, result.stderr);
      checkExit(label, result, 0);
      const record = parseJsonRecord(label, result.stdout);
      check(label, "the record starts with the demo account", isDemoRecord(record));
      check(
        label,
        "the record holds the request",
        ["strategy_id", "contract_template", "strategy_parameters"].every((field) => field in record),
      );
      check(label, "no run was started", (await runCount(configHome)) === before);
    },
    timeoutFor(3),
  );

  test("[AUTO-004] Demo start with no question", async () => {
    const args = [
      "auto",
      "start",
      "martingale",
      "R_100",
      "--type",
      "CALL",
      "--amount",
      STAKES.options,
      "--duration",
      "5t",
      "--params",
      RUN_PARAMS,
      "--output",
      "json",
    ];
    const label = commandLabel(args);
    const result = await run(args);
    checkStake(label, result.code, result.stderr);
    const record = result.code === 0 ? parseJsonRecord(label, result.stdout) : {};
    if (typeof record.run_id === "string") runId = record.run_id;
    checkExit(label, result, 0);
    check(label, "the record starts with the demo account", isDemoRecord(record));
    check(label, "the record holds a run_id", runId !== undefined);
    check(label, "stderr says the run started", result.stderr === `Run ${runId} started. Stop it any time: deriv auto stop ${runId}\n`);
  });

  test("[AUTO-012] List the runs", async () => {
    const args = ["auto", "list", "--output", "json"];
    const label = commandLabel(args);
    check(label, "a run was started", runId !== undefined);
    const result = await run(args);
    checkExit(label, result, 0);
    const records = parseJsonRecords(label, result.stdout);
    check(label, "every record starts with the demo account", records.every(isDemoRecord));
    check(
      label,
      "the list holds the started run",
      records.some((record) => record.run_id === runId),
    );
  });

  test(
    "[AUTO-011] Stop a running, a paused and a stopped run",
    async () => {
      check("deriv auto stop", "a run was started", runId !== undefined);
      const args = ["auto", "stop", runId, "--output", "json"];
      const label = commandLabel(args);
      const stopped = await run(args);
      checkExit(label, stopped, 0);
      check(label, "the record's status is stopped", parseJsonRecord(label, stopped.stdout).status === "stopped");
      const again = await run(args);
      checkExit(label, again, 1);
      checkRunEnded(label, again.stderr);
      const readArgs = ["auto", "get", runId, "--output", "json"];
      const readLabel = commandLabel(readArgs);
      const read = await run(readArgs);
      checkExit(readLabel, read, 0);
      check(readLabel, "the record's status is stopped", parseJsonRecord(readLabel, read.stdout).status === "stopped");
    },
    timeoutFor(3),
  );

  test("[GAPI-006] portfolio on the demo account", async () => {
    const args = ["api", "ws", '{"portfolio":1}', "--output", "json"];
    const label = commandLabel(args);
    const result = await run(args);
    checkExit(label, result, 0);
    check(label, "every record starts with the demo account", parseJsonRecords(label, result.stdout).every(isDemoRecord));
  });

  test("[GAPI-003] buy is refused and nothing is sent", async () => {
    const args = ["api", "ws", '{"buy":"x","price":10}', "--output", "json"];
    const label = commandLabel(args);
    const result = await run(args);
    checkExit(label, result, 2);
    check(label, "stdout is empty", result.stdout === "");
    const error = parseJsonRecord(label, result.stderr).error;
    check(label, "stderr names deriv trade buy", isRecord(error) && error.message === "`deriv api` doesn't send buy: use `deriv trade buy` instead.");
  });

  test("[GAPI-009] The account list", async () => {
    const args = ["api", "rest", "GET", "/trading/v1/options/accounts", "--output", "json"];
    const label = commandLabel(args);
    const result = await run(args);
    checkExit(label, result, 0);
    check(label, "stdout is a list of accounts", parseJsonRecords(label, result.stdout).length > 0);
  });

  test(
    "[ADAT-003] No open contracts",
    async () => {
      const label = "deriv portfolio";
      check(label, "every contract the tests opened was closed", open.size === 0);
      // A contract the stopped run already bought keeps running until it expires.
      const empty = await pollUntil(
        async () => {
          const result = await run(["portfolio", "--output", "json"]);
          checkExit(label, result, 0);
          return result.stdout.trim() === "[]";
        },
        { timeoutMs: 60_000, intervalMs: 2_000 },
      );
      check(label, "stdout is []", empty);
      checkLeftovers(leftovers);
    },
    timeoutFor(1, 60_000),
  );
});
