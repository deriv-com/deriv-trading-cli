import { writeFile } from "node:fs/promises";
import { afterAll, beforeEach, describe, inject, test } from "vitest";
import {
  check,
  checkExit,
  commandLabel,
  isAccountRecord,
  lastErrorRecord,
  parseJsonRecord,
  parseJsonRecords,
  type JsonRecord,
} from "../support/check.js";
import { runCli } from "../support/cli.js";
import { checkStake, STAKES } from "../support/stakes.js";
import { runCard, type CardResult } from "../support/terminal.js";
import {
  ACCOUNT_LIST_RETRY_MS,
  checkClosed,
  checkLeftovers,
  cleanupAfter,
  closeLeftovers,
  contractField,
  contractIdIn,
  LEFTOVERS_HOOK_MS,
  leftoversBudget,
  leftoversOn,
  newIds,
  openContracts,
  openIds,
  RATE_LIMIT_WAIT_MS,
  readContractField,
  realUsdAccount,
  runEnded,
  runCount,
  runs,
  runWithRetry,
  SELLABLE_WAIT,
  SELLABLE_WAIT_MS,
  smallestMultiplier,
  stopRunAfter,
  timeoutFor,
  waitUntilSellable,
} from "./preconditions.js";

const configHome = inject("configHome");
const signInFailure = inject("signInFailure");
const run = (args: string[]) => runCli(args, { configHome });

/** The question each real-account card ends with. */
const QUESTIONS = {
  buy: /Place this trade with real money\? \(y\/N\)/,
  sell: /Sell this contract with real money\? \(y\/N\)/,
  cancel: /Cancel this contract\? \(y\/N\)/,
  update: /Update this contract\? \(y\/N\)/,
  start: /Start this run with real money\? \(y\/N\)/,
  resume: /Resume this run with real money\? \(y\/N\)/,
} as const;

/** A real run's parameters: its stop loss is no larger than its stake, and no buy in the run is above the smallest stake. */
const RUN_PARAMS = JSON.stringify({ take_profit: "5", stop_loss: STAKES.options, max_stake: STAKES.options });
/** The resume test's run parameters: a stop loss of twice the stake, so one lost contract doesn't end the run before it is paused. */
const RESUME_RUN_PARAMS = JSON.stringify({ take_profit: "5", stop_loss: (2 * Number(STAKES.options)).toFixed(2), max_stake: STAKES.options });
/** The run statuses the cleanups stop. */
const LIVE_RUNS = ["running", "paused"];
/** The leftover cleanup's budget. */
const LEFTOVERS_BUDGET_MS = leftoversBudget(LEFTOVERS_HOOK_MS);
/** The final cleanup's time limit. */
const CLEANUP_HOOK_MS = 600_000;
/** How long the final cleanup waits for the first test's leftover cleanup, which a timed-out test leaves running. */
const FIRST_CLEANUP_WAIT_MS = 60_000;
/** The final cleanup's budget for stopping runs and closing contracts, after that wait. */
const CLEANUP_BUDGET_MS = leftoversBudget(CLEANUP_HOOK_MS - FIRST_CLEANUP_WAIT_MS);
/** The test that runs the leftover cleanup, which every later test waits on. */
const FIRST_TEST = "[E2E-025] The real Options account";

describe.skipIf(signInFailure !== null)("signed-in real account", () => {
  let account: string | undefined;
  let configPath: string | undefined;
  let contractId: string | undefined;
  let multiplier: string | undefined;
  let leftoversFailed = true;
  let firstCleanup: Promise<number | null> | undefined;
  const open = new Set<string>();
  const startedRuns = new Set<string>();

  /** `args` on the real account found by the first test. */
  const onReal = (args: string[]) => [...args, "--account", account ?? ""];

  /** Whether `record` starts with the real account the tests found. */
  const isRealRecord = (record: JsonRecord) => isAccountRecord(record, "real", account);

  /** Runs `args` on the real account in a pseudo-terminal and answers its card's `question` with `answer`. */
  const card = (args: string[], answer: "yes" | "no", question: RegExp) => runCard(onReal(args), { configHome, answer, question });

  /** The cleanups' commands on the real account, selling or cancelling with yes at the card. */
  const realLeftovers = (fallback?: () => string[]) =>
    leftoversOn(configHome, onReal([]), {
      statuses: LIVE_RUNS,
      close: (action, id) => card(["trade", action, id, "--output", "json"], "yes", QUESTIONS[action]),
      fallback,
    });

  /** Writes the run's config file with `real_trading` and `allow_real_with_yes` each on for the real account only, or off. */
  async function writeSettings({ realTrading, allowYes }: { realTrading: boolean; allowYes: boolean }): Promise<void> {
    check("deriv config get path", "the run's config file was found", configPath !== undefined && account !== undefined);
    const settings = { real_trading: realTrading ? [account] : false, allow_real_with_yes: allowYes ? [account] : false };
    await writeFile(configPath, `${JSON.stringify(settings)}\n`, { mode: 0o600 });
  }

  /** Fails unless the first test found the real account and wrote its settings. */
  const checkAccount = (label: string) => check(label, "the real account was found", account !== undefined && configPath !== undefined);

  /** Checks a declined card: its question showed, it named real money, it exited 1 and said nothing happened. */
  function checkDeclined(label: string, result: CardResult): void {
    check(label, "the card asks its question", result.asked);
    check(label, "the card says real money", result.card.includes("REAL MONEY"));
    checkExit(label, result, 1);
    check(label, "the card says nothing was done", /Cancelled\. Nothing was (?:traded|started|resumed)\./.test(result.card));
  }

  const sellable = (home: string, id: string) => contractField(home, id, "is_valid_to_sell", onReal([]));

  /** Buys a Multipliers contract on the real account, answering yes at its card, and tracks it for the cleanup. */
  async function buyMultipliers(extra: string[]): Promise<string> {
    check("deriv trade buy", "the multiplier was read", multiplier !== undefined);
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
      ...extra,
      "--output",
      "json",
    ];
    const label = commandLabel(args);
    const result = await card(args, "yes", QUESTIONS.buy);
    checkStake(label, result.code, result.card);
    checkExit(label, result, 0);
    const id = contractIdIn(result.stdout);
    check(label, "the contract_id is a whole number", id !== undefined);
    open.add(id);
    check(label, "the record starts with the real account", isRealRecord(parseJsonRecord(label, result.stdout)));
    return id;
  }

  afterAll(async () => {
    if (account === undefined) return;
    try {
      checkClosed(
        await cleanupAfter(firstCleanup, FIRST_CLEANUP_WAIT_MS, () =>
          closeLeftovers(
            realLeftovers(() => [...open]),
            { budgetMs: CLEANUP_BUDGET_MS, fallbackRuns: () => [...startedRuns] },
          ).catch(() => null),
        ),
      );
    } finally {
      await writeSettings({ realTrading: false, allowYes: false });
    }
  }, CLEANUP_HOOK_MS);

  // The tests that trade never run on top of a leftover cleanup that failed or never finished.
  beforeEach(({ skip, task }) => skip(leftoversFailed && task.name !== FIRST_TEST));

  test(
    "[E2E-025] The real Options account",
    async () => {
      const args = ["accounts", "list", "--output", "json"];
      const label = commandLabel(args);
      const result = await runWithRetry(() => run(args));
      checkExit(label, result, 0);
      const id = realUsdAccount(parseJsonRecords(label, result.stdout));
      check(label, "the test account has a real USD Options account", typeof id === "string");
      const pathArgs = ["config", "get", "path"];
      const pathLabel = commandLabel(pathArgs);
      const path = await run(pathArgs);
      checkExit(pathLabel, path, 0);
      check(pathLabel, "the config file is in the run's config folder", path.stdout.startsWith(configHome));
      account = id;
      configPath = path.stdout.trim();
      await writeSettings({ realTrading: true, allowYes: false });
      firstCleanup = closeLeftovers(realLeftovers(), { budgetMs: LEFTOVERS_BUDGET_MS }).catch(() => null);
      const leftovers = await firstCleanup;
      leftoversFailed = leftovers !== 0;
      checkLeftovers(leftovers);
    },
    timeoutFor(6, LEFTOVERS_HOOK_MS + RATE_LIMIT_WAIT_MS + ACCOUNT_LIST_RETRY_MS),
  );

  test(
    "[E2E-025] A declined buy card",
    async () => {
      checkAccount("deriv trade buy");
      const before = await openIds(configHome, onReal([]));
      const args = ["trade", "buy", "R_100", "--type", "CALL", "--duration", "5m", "--amount", STAKES.options, "--output", "json"];
      const label = commandLabel(args);
      const result = await card(args, "no", QUESTIONS.buy);
      checkStake(label, result.code, result.card);
      checkDeclined(label, result);
      check(label, "no contract was bought", newIds(before, await openIds(configHome, onReal([]))).length === 0);
    },
    timeoutFor(3),
  );

  test(
    "[E2E-025] A declined sell card",
    async () => {
      checkAccount("deriv trade sell");
      const contractsArgs = ["market", "contracts", "R_100", "--output", "json"];
      const contractsLabel = commandLabel(contractsArgs);
      const contracts = await run(contractsArgs);
      checkExit(contractsLabel, contracts, 0);
      multiplier = smallestMultiplier(contractsLabel, contracts.stdout);
      contractId = await buyMultipliers([]);
      await waitUntilSellable(configHome, contractId, SELLABLE_WAIT, sellable);
      const args = ["trade", "sell", contractId, "--output", "json"];
      const label = commandLabel(args);
      const result = await card(args, "no", QUESTIONS.sell);
      checkDeclined(label, result);
      check(
        label,
        "the contract is still open",
        (await openContracts(configHome, onReal([]))).some((record) => record.contract_id === contractId),
      );
    },
    timeoutFor(4, SELLABLE_WAIT_MS),
  );

  test(
    "[E2E-025] A declined update card",
    async () => {
      check("deriv trade update", "a real Multipliers contract was bought", contractId !== undefined && open.has(contractId));
      const before = JSON.stringify(await readContractField(configHome, contractId, "limit_order", onReal([])));
      const args = ["trade", "update", contractId, "--take-profit", "5", "--output", "json"];
      const label = commandLabel(args);
      const result = await card(args, "no", QUESTIONS.update);
      checkDeclined(label, result);
      check(
        label,
        "the contract's limits are unchanged",
        JSON.stringify(await readContractField(configHome, contractId, "limit_order", onReal([]))) === before,
      );
    },
    timeoutFor(3),
  );

  test(
    "[E2E-025] A declined cancel card",
    async () => {
      checkAccount("deriv trade cancel");
      const id = await buyMultipliers(["--deal-cancellation", "60m"]);
      const args = ["trade", "cancel", id, "--output", "json"];
      const label = commandLabel(args);
      const result = await card(args, "no", QUESTIONS.cancel);
      checkDeclined(label, result);
      check(label, "the contract can still be cancelled", (await readContractField(configHome, id, "is_valid_to_cancel", onReal([]))) === 1);
    },
    timeoutFor(3),
  );

  test(
    "[E2E-025] A declined auto start card",
    async () => {
      checkAccount("deriv auto start");
      const before = await runCount(configHome, onReal([]));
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
      const result = await card(args, "no", QUESTIONS.start);
      checkStake(label, result.code, result.card);
      checkDeclined(label, result);
      check(label, "no run was started", (await runCount(configHome, onReal([]))) === before);
    },
    timeoutFor(3),
  );

  test(
    "[E2E-025] A declined auto resume card",
    async () => {
      checkAccount("deriv auto resume");
      const startArgs = [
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
        RESUME_RUN_PARAMS,
        "--output",
        "json",
      ];
      const startLabel = commandLabel(startArgs);
      const started = await card(startArgs, "yes", QUESTIONS.start);
      const record = started.code === 0 ? parseJsonRecord(startLabel, started.stdout) : {};
      const runId = typeof record.run_id === "string" ? record.run_id : undefined;
      if (runId !== undefined) startedRuns.add(runId);
      await stopRunAfter(
        async () => {
          checkStake(startLabel, started.code, started.card);
          checkExit(startLabel, started, 0);
          check(startLabel, "the record starts with the real account", isRealRecord(record));
          check(startLabel, "the record holds a run_id", runId !== undefined);
          const pauseArgs = onReal(["auto", "pause", runId, "--output", "json"]);
          const pauseLabel = commandLabel(pauseArgs);
          const paused = await run(pauseArgs);
          check(pauseLabel, "the run is still running when paused", !(paused.code === 1 && runEnded(paused.stderr)));
          checkExit(pauseLabel, paused, 0);
          check(pauseLabel, "the record's status is paused", parseJsonRecord(pauseLabel, paused.stdout).status === "paused");
          const args = ["auto", "resume", runId, "--output", "json"];
          const label = commandLabel(args);
          const result = await card(args, "no", QUESTIONS.resume);
          checkDeclined(label, result);
          check(
            label,
            "the run is still paused",
            (await runs(configHome, onReal([]))).some((each) => each.run_id === runId && each.status === "paused"),
          );
        },
        async () => runId !== undefined && (await run(onReal(["auto", "stop", runId, "--output", "json"]))),
      );
    },
    timeoutFor(5),
  );

  test(
    "[E2E-025] A confirmed buy and sell",
    async () => {
      checkAccount("deriv trade buy");
      const buyArgs = ["trade", "buy", "R_100", "--type", "CALL", "--duration", "5m", "--amount", STAKES.options, "--output", "json"];
      const buyLabel = commandLabel(buyArgs);
      const bought = await card(buyArgs, "yes", QUESTIONS.buy);
      checkStake(buyLabel, bought.code, bought.card);
      checkExit(buyLabel, bought, 0);
      const id = contractIdIn(bought.stdout);
      check(buyLabel, "the contract_id is a whole number", id !== undefined);
      open.add(id);
      check(buyLabel, "the card asks its question", bought.asked);
      check(buyLabel, "the record starts with the real account", isRealRecord(parseJsonRecord(buyLabel, bought.stdout)));
      await waitUntilSellable(configHome, id, SELLABLE_WAIT, sellable);
      const args = ["trade", "sell", id, "--output", "json"];
      const label = commandLabel(args);
      const result = await card(args, "yes", QUESTIONS.sell);
      checkExit(label, result, 0);
      open.delete(id);
      check(label, "the card asks its question", result.asked);
      check(label, "the record starts with the real account", isRealRecord(parseJsonRecord(label, result.stdout)));
    },
    timeoutFor(2, SELLABLE_WAIT_MS),
  );

  test(
    "[E2E-025] --yes refused on the real account",
    async () => {
      checkAccount("deriv trade buy");
      const before = await openIds(configHome, onReal([]));
      const args = onReal(["trade", "buy", "R_100", "--type", "CALL", "--duration", "5m", "--amount", STAKES.options, "--yes", "--output", "json"]);
      const label = commandLabel(args);
      const result = await run(args);
      checkExit(label, result, 2);
      const error = lastErrorRecord(result.stderr);
      check(
        label,
        "stderr says how to turn --yes on",
        error !== undefined &&
          error.code === "trade_refused" &&
          typeof error.message === "string" &&
          error.message.includes('"allow_real_with_yes": ['),
      );
      check(label, "no contract was bought", newIds(before, await openIds(configHome, onReal([]))).length === 0);
    },
    timeoutFor(3),
  );

  test(
    "[E2E-025] --yes allowed for the real account",
    async () => {
      checkAccount("deriv trade buy");
      await writeSettings({ realTrading: true, allowYes: true });
      try {
        const buyArgs = onReal([
          "trade",
          "buy",
          "R_100",
          "--type",
          "CALL",
          "--duration",
          "5m",
          "--amount",
          STAKES.options,
          "--yes",
          "--output",
          "json",
        ]);
        const buyLabel = commandLabel(buyArgs);
        const bought = await run(buyArgs);
        checkStake(buyLabel, bought.code, bought.stderr);
        checkExit(buyLabel, bought, 0);
        const id = contractIdIn(bought.stdout);
        check(buyLabel, "the contract_id is a whole number", id !== undefined);
        open.add(id);
        check(buyLabel, "no card is shown", !bought.stderr.includes("REAL MONEY"));
        check(buyLabel, "the record starts with the real account", isRealRecord(parseJsonRecord(buyLabel, bought.stdout)));
        await waitUntilSellable(configHome, id, SELLABLE_WAIT, sellable);
        const args = onReal(["trade", "sell", id, "--yes", "--output", "json"]);
        const label = commandLabel(args);
        const result = await run(args);
        checkExit(label, result, 0);
        open.delete(id);
        check(label, "the record starts with the real account", isRealRecord(parseJsonRecord(label, result.stdout)));
      } finally {
        await writeSettings({ realTrading: true, allowYes: false });
      }
    },
    timeoutFor(2, SELLABLE_WAIT_MS),
  );
});
