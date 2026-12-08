import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import type { WebSocket } from "ws";
import { configPath, DEFAULT_MAX_STAKE, readTradeSettings, type TradeSettings } from "../src/account-config.js";
import type { Account } from "../src/accounts.js";
import type { AuthContext } from "../src/context.js";
import { CliError } from "../src/errors.js";
import type { LiveCard } from "../src/prompts.js";
import type { Payload } from "../src/public-api.js";
import { isRawNumber, rawNumber } from "../src/raw-json.js";
import { registerSecrets, SecretOutputError, withSecretGuard } from "../src/secrets.js";
import {
  checkRunStakes,
  checkStake,
  compareDecimals,
  confirm,
  confirmCard,
  confirmLive,
  onFor,
  preflight,
  TradeRefusal,
  turnOnMessage,
} from "../src/trade-safety.js";
import {
  STORED_TOKEN,
  closeAccountServers,
  fixtureReplies,
  sentRequests,
  startAccountServers,
  tradeRequests,
  writeConfig,
  type AccountServers,
} from "./support/accounts.js";
import { cli, testAuth } from "./support/cli.js";
import { fixture, withReqId, type StubHandler } from "./support/ws-stub.js";

const DEMO: Account = { id: "DOT90000001", type: "demo", active: true, record: {} };
const REAL: Account = { id: "ROT90000002", type: "real", active: true, record: {} };
const CANCELLED = "Cancelled. Nothing was traded.";
const CONFIG_LIST = "Run `deriv config list` to see all your settings.";
const README_LINK = "https://github.com/deriv-com/deriv-trading-cli#real-money-trading";

/** Answers with the fixtures for contract 123, the ID the commands under test ask for. */
const contract123: StubHandler = (request, socket, text) => {
  const renumbered = { send: (reply: string) => socket.send(reply.replaceAll("250331908408", "123")) } as WebSocket;
  fixtureReplies(request, renumbered, text);
};

function caught(run: () => unknown): CliError {
  try {
    run();
  } catch (error) {
    if (error instanceof CliError) return error;
    throw error;
  }
  throw new Error("Expected a CliError.");
}

async function rejected(run: () => Promise<unknown>): Promise<CliError> {
  try {
    await run();
  } catch (error) {
    if (error instanceof CliError) return error;
    throw error;
  }
  throw new Error("Expected a CliError.");
}

function authWith(file: object | string | undefined, environment: "staging" | "production" = "staging"): AuthContext {
  const auth = testAuth({ environment });
  if (file !== undefined) writeFileSync(configPath(auth), typeof file === "string" ? file : JSON.stringify(file));
  return auth;
}

function settings(file: object, environment: "staging" | "production" = "production"): TradeSettings {
  const read = readTradeSettings(authWith(file, environment));
  if ("unreadablePath" in read) throw new Error("Unreadable settings.");
  return read;
}

describe("onFor", () => {
  test("[TSAF-004] true turns a setting on for every account", () => {
    expect(onFor(true, "ROT90000002")).toBe(true);
    expect(onFor(true, "ROT90000007")).toBe(true);
  });

  test("[TSAF-004] a list turns a setting on for the listed accounts only", () => {
    expect(onFor(["ROT90000002"], "ROT90000002")).toBe(true);
    expect(onFor(["ROT90000002"], "ROT90000007")).toBe(false);
  });

  test("[TSAF-004] off stays off for every account", () => {
    expect(onFor(false, "ROT90000002")).toBe(false);
  });
});

describe("compareDecimals", () => {
  const cases: [string, string, number][] = [
    ["10.00", "10", 0],
    ["9.99", "10.00", -1],
    ["010.5", "10.49", 1],
    ["0.1", "0.10000001", -1],
    ["500.01", "500.00", 1],
    ["500.00", "500", 0],
    ["1000", "999.99", 1],
  ];
  for (const [a, b, expected] of cases) {
    test(`[TSAF-003] ${a} compared with ${b} is ${expected}`, () => {
      expect(compareDecimals(a, b)).toBe(expected);
      expect(compareDecimals(b, a)).toBe(-expected || 0);
    });
  }
});

describe("checkStake", () => {
  test("[TSAF-003] a price at or below the limit passes and one above it exits 2 naming both", () => {
    const limited = settings({ max_stake: "10.00" });
    expect(() => checkStake(rawNumber("10.00"), "USD", limited)).not.toThrow();
    expect(() => checkStake(rawNumber("9.99"), "USD", limited)).not.toThrow();
    const error = caught(() => checkStake(rawNumber("10.01"), "USD", limited));
    expect(error.exitCode).toBe(2);
    expect(error.message).toBe(
      `The price 10.01 USD is above your stake limit of 10.00 USD, so nothing was traded.\n${turnOnMessage("max_stake", limited)}\n${CONFIG_LIST}`,
    );
  });

  test("[TSAF-003] with no max_stake the limit is 500.00", () => {
    expect(DEFAULT_MAX_STAKE).toBe("500.00");
    const unset = settings({});
    expect(() => checkStake(rawNumber("500.00"), "USD", unset)).not.toThrow();
    const error = caught(() => checkStake(rawNumber("500.01"), "USD", unset));
    expect(error.exitCode).toBe(2);
    expect(error.message).toContain("500.01 USD");
    expect(error.message).toContain("500.00 USD");
    expect(error.message).toContain('"max_stake"');
  });

  test("[TSAF-003] a price that isn't a plain decimal counts as above the limit", () => {
    const unset = settings({});
    for (const price of [rawNumber("1e3"), rawNumber("-1"), "10.00", null, undefined]) {
      expect(caught(() => checkStake(price, "USD", unset)).exitCode, String(JSON.stringify(price))).toBe(2);
    }
  });

  test("[TSAF-003] max_stake false skips the check", () => {
    const none = settings({ max_stake: false });
    expect(() => checkStake(rawNumber("10000.00"), "USD", none)).not.toThrow();
  });

  test("[TSAF-003] [TSAF-004] both max_stake refusals end with the README link on its own line", () => {
    const above = caught(() => checkStake(rawNumber("10.01"), "USD", settings({ max_stake: "10.00" })));
    const invalid = caught(() => checkStake(rawNumber("1.00"), "USD", settings({ max_stake: "abc" })));
    for (const error of [above, invalid]) {
      const lines = error.message.split("\n");
      expect(lines.slice(-2)).toEqual([`For details, see ${README_LINK}`, CONFIG_LIST]);
      for (const line of lines) if (line.includes(README_LINK)) expect(line.endsWith(README_LINK), line).toBe(true);
    }
    expect(above.message.split("\n")[0]).toBe("The price 10.01 USD is above your stake limit of 10.00 USD, so nothing was traded.");
    expect(invalid.message.split("\n")[0]).toMatch(/^Fix "max_stake" in .+: write an amount .+ Nothing was traded\.$/);
  });

  test("[TSAF-004] an invalid max_stake exits 2 naming max_stake and the file", () => {
    for (const value of ["abc", "-1", "1e3", "false", null, true]) {
      const invalid = settings({ max_stake: value });
      const error = caught(() => checkStake(rawNumber("1.00"), "USD", invalid));
      expect(error.exitCode, String(value)).toBe(2);
      expect(error.message).toContain('"max_stake"');
      expect(error.message).toContain(invalid.path);
    }
  });
});

describe("preflight", () => {
  type Switch = "on" | "off" | "unset";
  const value = (state: Switch) => (state === "on" ? true : state === "off" ? false : undefined);
  const states: Switch[] = ["on", "off", "unset"];

  for (const account of [DEMO, REAL]) {
    for (const terminal of [true, false]) {
      for (const yes of [true, false]) {
        for (const realTrading of states) {
          for (const allow of states) {
            const name = `${account.type}, ${terminal ? "terminal" : "no terminal"}, ${yes ? "--yes" : "no --yes"}, real_trading ${realTrading}, allow_real_with_yes ${allow}`;
            test(`[TSAF-001] ${name}`, () => {
              const auth = authWith({ real_trading: value(realTrading), allow_real_with_yes: value(allow) });
              const run = () =>
                preflight({ account, yes, settingsFor: () => readTradeSettings(auth), terminal: { stdin: terminal, stderr: terminal } });
              if (account.type === "demo") return void expect(run().ask).toBe(false);
              if (realTrading !== "on") {
                const error = caught(run);
                expect(error.exitCode).toBe(2);
                return void expect(error.message).toMatch(/^Real-money trading is turned off for ROT90000002, so nothing was traded\./);
              }
              const allowed = allow !== "off";
              if (yes && !allowed) {
                const error = caught(run);
                expect(error.exitCode).toBe(2);
                return void expect(error.message).toMatch(/^--yes doesn't work on ROT90000002, so nothing was traded\./);
              }
              if (yes) return void expect(run().ask).toBe(false);
              if (!terminal) {
                const error = caught(run);
                expect(error.exitCode).toBe(2);
                return void expect(error.message).toBe(
                  `A real-account trade needs confirmation in a terminal, so nothing was traded.${allowed ? " Or add --yes." : ""} ${CONFIG_LIST}`,
                );
              }
              expect(run().ask).toBe(true);
            });
          }
        }
      }
    }
  }

  const subjects = [
    ["start" as const, "started", "run"],
    [{ resume: "r1" } as const, "resumed", "run"],
    [undefined, "traded", "trade"],
  ] as const;

  for (const [subject, verb, noun] of subjects) {
    test(`[AUTO-005] the refusals of ${verb === "traded" ? "a trade" : `a ${verb} run`} say nothing was ${verb}`, () => {
      const run = (file: object, yes: boolean, inTerminal: boolean) => {
        const auth = authWith(file);
        return caught(() =>
          preflight({
            account: REAL,
            yes,
            settingsFor: () => readTradeSettings(auth),
            terminal: { stdin: inTerminal, stderr: inTerminal },
            ...(subject !== undefined && { subject }),
          }),
        );
      };
      expect(run({}, false, true).message).toMatch(new RegExp(`^Real-money trading is turned off for ROT90000002, so nothing was ${verb}\\.`));
      expect(run({ real_trading: true, allow_real_with_yes: false }, true, true).message).toMatch(
        new RegExp(`^--yes doesn't work on ROT90000002, so nothing was ${verb}\\.`),
      );
      const noTerminal = run({ real_trading: true }, false, false);
      expect(noTerminal.message).toBe(
        `A real-account ${noun} needs confirmation in a terminal, so nothing was ${verb}. Or add --yes. ${CONFIG_LIST}`,
      );
      expect((noTerminal as TradeRefusal).reason).toBe(`a real-account ${noun} needs confirmation in a terminal`);
    });
  }

  test("[TSAF-001] a terminal needs both stdin and stderr", () => {
    const auth = authWith({ real_trading: true });
    for (const terminal of [
      { stdin: true, stderr: false },
      { stdin: false, stderr: true },
    ]) {
      const error = caught(() => preflight({ account: REAL, yes: false, settingsFor: () => readTradeSettings(auth), terminal }));
      expect(error.exitCode).toBe(2);
    }
  });

  test("[TSAF-004] an unreadable config file exits 1 on a real account and isn't read on demo", () => {
    const auth = authWith("not json");
    const error = caught(() =>
      preflight({ account: REAL, yes: false, settingsFor: () => readTradeSettings(auth), terminal: { stdin: true, stderr: true } }),
    );
    expect(error.exitCode).toBe(1);
    expect(error.message).toBe(
      `The config file ${configPath(auth)} isn't valid JSON (look for a missing comma or quote). Fix it and keep your settings, such as "real_trading"; delete it only as a last resort, then run \`deriv accounts use\` again.`,
    );
    let read = false;
    const gate = preflight({
      account: DEMO,
      yes: false,
      settingsFor: () => ((read = true), readTradeSettings(auth)),
      terminal: { stdin: false, stderr: false },
    });
    expect(gate.ask).toBe(false);
    expect(read).toBe(false);
  });
});

describe("confirm", () => {
  const prompts = (answer: (message: string) => Promise<string>) => ({ ...testAuth().prompts, confirmTrade: answer });

  for (const answer of ["y", "Y", " yes ", "YES"]) {
    test(`[TSAF-002] ${JSON.stringify(answer)} proceeds`, async () => {
      await expect(
        confirm(
          prompts(async () => answer),
          "Sell?",
        ),
      ).resolves.toBeUndefined();
    });
  }

  for (const answer of ["n", "", "yeah", "no", "ye s"]) {
    test(`[TSAF-002] ${JSON.stringify(answer)} exits 1 with the cancel message`, async () => {
      const error = await rejected(() =>
        confirm(
          prompts(async () => answer),
          "Sell?",
        ),
      );
      expect([error.exitCode, error.message]).toEqual([1, CANCELLED]);
    });
  }

  test("[TSAF-002] Ctrl+C at the question exits 1 with the cancel message", async () => {
    const exit = Object.assign(new Error("User force closed the prompt"), { name: "ExitPromptError" });
    const error = await rejected(() =>
      confirm(
        prompts(async () => {
          throw exit;
        }),
        "Sell?",
      ),
    );
    expect([error.exitCode, error.message]).toEqual([1, CANCELLED]);
  });

  test("[AUTO-005] a custom cancel message is used for n, Enter and Ctrl+C", async () => {
    const started = "Cancelled. Nothing was started.";
    const exit = Object.assign(new Error("User force closed the prompt"), { name: "ExitPromptError" });
    for (const answer of [async () => "n", async () => "", async (): Promise<string> => Promise.reject(exit)]) {
      const error = await rejected(() => confirm(prompts(answer), "Start?", started));
      expect([error.exitCode, error.message]).toEqual([1, started]);
    }
  });

  test("[TSAF-002] passes the question to the prompt as given", async () => {
    let asked = "";
    await confirm(
      prompts(async (message) => ((asked = message), "y")),
      "Cancel contract 1 on REAL account ROT90000002? (y/N)",
    );
    expect(asked).toBe("Cancel contract 1 on REAL account ROT90000002? (y/N)");
  });

  test("[TSAF-012] a no and Ctrl+C at the question are plain cancels, with the message unchanged", async () => {
    const exit = Object.assign(new Error("User force closed the prompt"), { name: "ExitPromptError" });
    for (const answer of [async () => "n", async (): Promise<string> => Promise.reject(exit)]) {
      const error = await rejected(() => confirm(prompts(answer), "Sell?"));
      expect([error.exitCode, error.message, error.plain]).toEqual([1, CANCELLED, true]);
    }
  });
});

describe("confirmLive", () => {
  const card = { lines: ["REAL MONEY · Account ROT90000002", "Place this trade with real money? (y/N)"], onChange: () => () => {}, answer: () => {} };
  const prompts = (answer: () => Promise<string>) => ({ ...testAuth().prompts, confirmTradeLive: answer });
  const signal = new AbortController().signal;

  for (const answer of ["y", " YES "]) {
    test(`[TRD-014] ${JSON.stringify(answer)} at the live card proceeds`, async () => {
      await expect(
        confirmLive(
          prompts(async () => answer),
          card,
          signal,
        ),
      ).resolves.toBeUndefined();
    });
  }

  test("[TRD-014] n and Ctrl+C at the live card are plain cancels", async () => {
    const exit = Object.assign(new Error("User force closed the prompt"), { name: "ExitPromptError" });
    for (const answer of [async () => "n", async (): Promise<string> => Promise.reject(exit)]) {
      const error = await rejected(() => confirmLive(prompts(answer), card, signal));
      expect([error.exitCode, error.message, error.plain]).toEqual([1, CANCELLED, true]);
    }
  });

  test("[TRD-014] passes the card and signal to the prompt and rethrows its own abort", async () => {
    let given: unknown[] = [];
    const aborted = Object.assign(new Error("Prompt was aborted"), { name: "AbortPromptError" });
    const live = { ...testAuth().prompts, confirmTradeLive: async (...args: unknown[]) => ((given = args), Promise.reject(aborted)) };
    await expect(confirmLive(live, card, signal)).rejects.toBe(aborted);
    expect(given).toEqual([card, signal]);
  });
});

describe("confirmCard", () => {
  const card = ["REAL MONEY · Account ROT90000002", "  Buy CALL on R_100", "Place this trade with real money? (y/N)"];

  test("[WSL-003] passes the fixed-card abort signal through to the prompt", async () => {
    const { signal } = new AbortController();
    const abort = Object.assign(new Error("Prompt was aborted"), { name: "AbortPromptError" });
    const confirmTrade = vi.fn(async () => Promise.reject(abort));
    const prompts = { ...testAuth().prompts, confirmTrade };
    await expect(confirmCard(prompts, { write: () => true }, card, undefined, signal)).rejects.toBe(abort);
    expect(confirmTrade).toHaveBeenCalledExactlyOnceWith(card.at(-1), signal);
  });

  test("[TSAF-002] writes every card line but the last to stderr and asks the last", async () => {
    let written = "";
    let asked = "";
    const prompts = { ...testAuth().prompts, confirmTrade: async (message: string) => ((asked = message), "y") };
    await confirmCard(prompts, { write: (text: string) => (written += text) }, card);
    expect(written).toBe("REAL MONEY · Account ROT90000002\n  Buy CALL on R_100\n");
    expect(asked).toBe("Place this trade with real money? (y/N)");
  });

  test.each([
    ["a line before the question", ["REAL MONEY · Account ROT90000002", "  Buy tok-1 on R_100", "Place this trade with real money? (y/N)"]],
    ["the question", ["REAL MONEY · Account ROT90000002", "  Buy CALL on R_100", "Place this trade for tok%2D1? (y/N)"]],
  ])("[CRED-006] writes nothing and asks nothing when %s holds a secret", async (_label, lines) => {
    const written: string[] = [];
    const confirmTrade = vi.fn(async () => "y");
    const auth = testAuth({ prompts: { ...testAuth().prompts, confirmTrade } });
    const { guardedIo, guardedAuth } = withSecretGuard(
      { stdout: { write: () => true }, stderr: { write: (text: string) => written.push(text) }, isTTY: false },
      auth,
    );
    registerSecrets(guardedAuth, ["tok-1"]);
    await expect(confirmCard(guardedAuth.prompts, guardedIo.stderr, lines)).rejects.toThrow(SecretOutputError);
    expect(written).toEqual([]);
    expect(confirmTrade).not.toHaveBeenCalled();
  });

  test("[CRED-006] writes every line but the last in one write", async () => {
    const write = vi.fn();
    const prompts = { ...testAuth().prompts, confirmTrade: async () => "y" };
    await confirmCard(prompts, { write }, card);
    expect(write.mock.calls).toEqual([["REAL MONEY · Account ROT90000002\n  Buy CALL on R_100\n"]]);
  });

  test("[TSAF-002] any answer but yes exits 1 with the cancel message given", async () => {
    const prompts = { ...testAuth().prompts, confirmTrade: async () => "n" };
    const error = await rejected(() => confirmCard(prompts, { write: () => true }, card, "Cancelled. Nothing was started."));
    expect([error.exitCode, error.message]).toEqual([1, "Cancelled. Nothing was started."]);
  });
});

describe("checkRunStakes", () => {
  const martingale = {
    type: "object",
    properties: { initial_stake: { type: "string" }, max_stake: { type: "string" }, stop_loss: { type: "string" } },
  };
  const unset = settings({});
  const start = (params: Record<string, unknown>, schema: unknown = martingale, with_ = unset) =>
    checkRunStakes({ schema, params: params as Payload, settings: with_, currency: "USD", subject: "start" });
  const refused = (run: () => unknown) => {
    const error = caught(run);
    expect(error).toBeInstanceOf(TradeRefusal);
    expect([error.exitCode, error.code]).toEqual([2, "trade_refused"]);
    expect(error.message.endsWith(`\n${CONFIG_LIST}`) || error.message.endsWith(` ${CONFIG_LIST}`)).toBe(true);
    return error as TradeRefusal;
  };

  test("[AUTO-007] a missing max_stake is filled in with the limit's digits", () => {
    expect(start({ initial_stake: "10" })).toEqual({ initial_stake: "10", max_stake: "500.00" });
    expect(start({ initial_stake: "10" }, martingale, settings({ max_stake: "1000" }))).toEqual({ initial_stake: "10", max_stake: "1000" });
    expect(start({ initial_stake: "10" }, martingale, settings({ max_stake: 750.5 })).max_stake).toBe("750.5");
  });

  test("[AUTO-007] a max_stake typed number is filled in as a number", () => {
    const schema = { type: "object", properties: { max_stake: { type: "number" } } };
    const filled = start({}, schema);
    expect(isRawNumber(filled.max_stake)).toBe(true);
    expect(JSON.stringify(filled)).toBe('{"max_stake":500.00}');
  });

  test("[AUTO-007] a max_stake typed integer is filled in as a whole number", () => {
    const schema = { type: "object", properties: { max_stake: { type: "integer" } } };
    expect(JSON.stringify(start({}, schema))).toBe('{"max_stake":500}');
    expect(JSON.stringify(start({}, schema, settings({ max_stake: "1000" })))).toBe('{"max_stake":1000}');
  });

  test("[AUTO-007] a max_stake typed integer refuses a limit with a fraction", () => {
    const schema = { type: "object", properties: { max_stake: { type: "integer" } } };
    const limited = settings({ max_stake: "499.50" });
    const error = refused(() => start({}, schema, limited));
    expect(error.message).toBe(
      `This strategy takes max_stake as a whole number, but your stake limit is 499.50 USD. Set max_stake to a whole number in ${limited.path}. Nothing was started. ${CONFIG_LIST}`,
    );
    expect(error.reason).toBe("this strategy takes max_stake as a whole number, but your stake limit is 499.50 USD");
    expect(start({ max_stake: rawNumber("400") }, schema, limited)).toEqual({ max_stake: rawNumber("400") });
  });

  test("[AUTO-007] a max_stake equal to or below the limit is kept", () => {
    expect(start({ initial_stake: "10", max_stake: "500.00" })).toEqual({ initial_stake: "10", max_stake: "500.00" });
    expect(start({ initial_stake: "10", max_stake: "500" })).toEqual({ initial_stake: "10", max_stake: "500" });
    expect(start({ initial_stake: "10", max_stake: "200" })).toEqual({ initial_stake: "10", max_stake: "200" });
    expect(JSON.stringify(start({ initial_stake: "10", max_stake: rawNumber("499.99") }))).toBe('{"initial_stake":"10","max_stake":499.99}');
  });

  test("[AUTO-007] a start with no initial_stake is refused when the schema has one", () => {
    const error = refused(() => start({ max_stake: "200" }));
    expect(error.message).toBe(
      `Give the initial stake with --amount or --param initial_stake, so the CLI can check it against your stake limit. Nothing was started. ${CONFIG_LIST}`,
    );
    expect(error.reason).toBe("the initial stake is missing, so the CLI can't check it against your stake limit");
    const noStake = { type: "object", properties: { max_stake: { type: "string" } } };
    expect(start({ max_stake: "200" }, noStake)).toEqual({ max_stake: "200" });
    expect(start({ max_stake: "200" }, martingale, settings({ max_stake: false }))).toEqual({ max_stake: "200" });
  });

  test("[AUTO-007] a max_stake above the limit is refused", () => {
    const error = refused(() => start({ initial_stake: "10", max_stake: "800.00" }));
    expect(error.message).toBe(
      `The strategy's max_stake 800.00 USD is above your stake limit of 500.00 USD, so nothing was started.\n${turnOnMessage("max_stake", unset)}\n${CONFIG_LIST}`,
    );
    expect(error.reason).toBe("the strategy's max_stake 800.00 USD is above your stake limit of 500.00 USD");
  });

  test("[AUTO-007] an initial stake above the limit is refused", () => {
    const error = refused(() => start({ initial_stake: "600" }));
    expect(error.message.split("\n")[0]).toBe("The initial stake 600 USD is above your stake limit of 500.00 USD, so nothing was started.");
    expect(error.message).toContain('"max_stake"');
  });

  test("[AUTO-007] a stake that isn't a plain decimal can't be compared, and isn't repeated", () => {
    const changeTheLimit = turnOnMessage("max_stake", unset);
    for (const value of ["1e3", rawNumber("1e3"), "-1", true]) {
      const error = refused(() => start({ initial_stake: value }));
      expect(error.message).toBe(
        `The CLI can't compare initial_stake with your stake limit of 500.00 USD, so nothing was started.\n${changeTheLimit}\n${CONFIG_LIST}`,
      );
      expect(error.message).not.toContain("1e3");
    }
    const max = refused(() => start({ initial_stake: "10", max_stake: "x-SECRET" }));
    expect(max.message).toBe(
      `The CLI can't compare max_stake with your stake limit of 500.00 USD, so nothing was started.\n${changeTheLimit}\n${CONFIG_LIST}`,
    );
    expect(max.message).not.toContain("SECRET");
  });

  test("[AUTO-007] a strategy with no max_stake in its schema is refused with a limit, and starts with max_stake false", () => {
    const flat = { type: "object", properties: { initial_stake: { type: "string" } } };
    const error = refused(() => start({ initial_stake: "1" }, flat));
    expect(error.message).toBe(
      `This strategy has no stake limit, so the CLI can't keep it within max_stake on a real account. It works on demo. ${CONFIG_LIST}`,
    );
    expect(start({ initial_stake: "1" }, flat, settings({ max_stake: false }))).toEqual({ initial_stake: "1" });
  });

  test("[AUTO-007] max_stake false checks nothing and fills nothing in", () => {
    expect(start({ initial_stake: "900", max_stake: "5000" }, martingale, settings({ max_stake: false }))).toEqual({
      initial_stake: "900",
      max_stake: "5000",
    });
    expect(start({ initial_stake: "900" }, martingale, settings({ max_stake: false }))).toEqual({ initial_stake: "900" });
  });

  test("[AUTO-007] an invalid max_stake in the file is refused with the Fix message", () => {
    const invalid = settings({ max_stake: "abc" });
    const error = refused(() => start({ initial_stake: "1" }, martingale, invalid));
    expect(error.message.split("\n")[0]).toMatch(new RegExp(`^Fix "max_stake" in .+: write an amount .+ Nothing was started\\.$`));
  });

  test("[AUTO-007] resume checks the run's parameters", () => {
    const resume = (params: Record<string, unknown>) =>
      checkRunStakes({ schema: undefined, params: params as Payload, settings: unset, currency: "USD", subject: { resume: "r1" } });
    expect(resume({ initial_stake: "10.00", max_stake: "200.00" })).toEqual({ initial_stake: "10.00", max_stake: "200.00" });
    expect(refused(() => resume({ initial_stake: "10.00" })).message).toBe(
      `Run r1 has no stake limit, so the CLI can't keep it within max_stake on a real account. Nothing was resumed. ${CONFIG_LIST}`,
    );
    expect(refused(() => resume({ max_stake: "800.00" })).message.split("\n")[0]).toBe(
      "Run r1's max_stake 800.00 USD is above your stake limit of 500.00 USD, so nothing was resumed.",
    );
    expect(refused(() => resume({ initial_stake: "600", max_stake: "200" })).message.split("\n")[0]).toBe(
      "Run r1's initial_stake 600 USD is above your stake limit of 500.00 USD, so nothing was resumed.",
    );
    expect(refused(() => resume({ max_stake: "1e9" })).message).toBe(
      `The CLI can't compare max_stake with your stake limit of 500.00 USD, so nothing was resumed.\n${turnOnMessage("max_stake", unset)}\n${CONFIG_LIST}`,
    );
    expect(resume({ max_stake: "200.00" })).toEqual({ max_stake: "200.00" });
  });

  describe("[AUTO-007] a max_stake of 0 or below the initial stake", () => {
    const resume = (params: Record<string, unknown>) =>
      checkRunStakes({ schema: undefined, params: params as Payload, settings: unset, currency: "USD", subject: { resume: "r1" } });

    test("[AUTO-007] a max_stake of 0 is refused on start and resume", () => {
      for (const [value, digits] of [
        ["0", "0"],
        ["0.00", "0.00"],
        [rawNumber("0"), "0"],
      ] as const) {
        const started = refused(() => start({ initial_stake: "10", max_stake: value }));
        expect(started.message).toBe(
          `The strategy's max_stake ${digits} USD isn't above 0, so the CLI can't keep the run within your stake limit. Nothing was started. ${CONFIG_LIST}`,
        );
        expect(started.reason).toBe(`the strategy's max_stake ${digits} USD isn't above 0`);
        const resumed = refused(() => resume({ max_stake: value }));
        expect(resumed.message).toBe(
          `Run r1's max_stake ${digits} USD isn't above 0, so the CLI can't keep the run within your stake limit. Nothing was resumed. ${CONFIG_LIST}`,
        );
        expect(resumed.reason).toBe(`run r1's max_stake ${digits} USD isn't above 0`);
      }
    });

    test("[AUTO-007] a max_stake below the initial stake is refused on start and resume", () => {
      const started = refused(() => start({ initial_stake: "10", max_stake: "5" }));
      expect(started.message).toBe(`The strategy's max_stake 5 USD is below the initial stake of 10 USD, so nothing was started. ${CONFIG_LIST}`);
      expect(started.reason).toBe("the strategy's max_stake 5 USD is below the initial stake of 10 USD");
      const resumed = refused(() => resume({ initial_stake: "10", max_stake: "5" }));
      expect(resumed.message).toBe(`Run r1's max_stake 5 USD is below the initial stake of 10 USD, so nothing was resumed. ${CONFIG_LIST}`);
      expect(resumed.reason).toBe("run r1's max_stake 5 USD is below the initial stake of 10 USD");
    });

    test("[AUTO-007] a max_stake equal to the initial stake is kept", () => {
      expect(start({ initial_stake: "10", max_stake: "10.00" })).toEqual({ initial_stake: "10", max_stake: "10.00" });
      expect(resume({ initial_stake: "10.00", max_stake: "10" })).toEqual({ initial_stake: "10.00", max_stake: "10" });
    });

    test("[AUTO-007] an over-limit or unreadable amount keeps its own message", () => {
      expect(refused(() => start({ initial_stake: "600", max_stake: "0" })).message.split("\n")[0]).toBe(
        "The initial stake 600 USD is above your stake limit of 500.00 USD, so nothing was started.",
      );
      expect(refused(() => start({ initial_stake: "abc", max_stake: "0" })).message.split("\n")[0]).toBe(
        "The CLI can't compare initial_stake with your stake limit of 500.00 USD, so nothing was started.",
      );
    });

    test("[AUTO-007] a stake limit of 0 refuses start and resume", () => {
      const noInitial = { type: "object", properties: { max_stake: { type: "string" }, take_profit: { type: "string" } } };
      for (const [value, digits] of [
        ["0", "0"],
        ["0.00", "0.00"],
        [0, "0"],
      ] as const) {
        const zero = settings({ max_stake: value });
        const line = turnOnMessage("max_stake", zero);
        for (const [schema, params] of [
          [martingale, { initial_stake: "10" }],
          [noInitial, { take_profit: "5" }],
        ] as const) {
          const started = refused(() => start(params, schema, zero));
          expect(started.message).toBe(
            `Your stake limit is ${digits} USD, so the CLI can't keep a run within it. Nothing was started.\n${line}\n${CONFIG_LIST}`,
          );
          expect(started.reason).toBe(`your stake limit is ${digits} USD`);
        }
        const resumed = refused(() =>
          checkRunStakes({ schema: undefined, params: { max_stake: "200.00" }, settings: zero, currency: "USD", subject: { resume: "r1" } }),
        );
        expect(resumed.message).toBe(
          `Your stake limit is ${digits} USD, so the CLI can't keep a run within it. Nothing was resumed.\n${line}\n${CONFIG_LIST}`,
        );
        expect(resumed.reason).toBe(`your stake limit is ${digits} USD`);
      }
    });

    test("[AUTO-007] max_stake false skips both checks", () => {
      const off = settings({ max_stake: false });
      expect(start({ initial_stake: "10", max_stake: "0" }, martingale, off)).toEqual({ initial_stake: "10", max_stake: "0" });
      expect(start({ initial_stake: "10", max_stake: "5" }, martingale, off)).toEqual({ initial_stake: "10", max_stake: "5" });
    });
  });
});

describe("turnOnMessage", () => {
  test("[TSAF-001] [RHL-001] the real_trading message names the account and the path and shows both options", () => {
    const off = settings({});
    expect(turnOnMessage("real_trading", off, "ROT90000002")).toBe(
      [
        "Real-money trading is turned off for ROT90000002, so nothing was traded.",
        `To turn it on, edit ${off.path} and set either:`,
        "",
        '  "real_trading": ["ROT90000002"]    (listed accounts only)',
        '  "real_trading": true               (all your real accounts)',
        "",
        `You only need to do this once. For details, see ${README_LINK}`,
      ].join("\n"),
    );
  });

  test("[TSAF-001] [RHL-002] the allow_real_with_yes message names the account and the path and shows both options", () => {
    const on = settings({ real_trading: true });
    const message = turnOnMessage("allow_real_with_yes", on, "ROT90000002");
    expect(message).toMatch(/^--yes doesn't work on ROT90000002, so nothing was traded\.\nRun the command in a terminal to confirm it, or edit /);
    expect(message).toContain(on.path);
    expect(message).toContain('  "allow_real_with_yes": ["ROT90000002"]    (listed accounts only)');
    expect(message).toContain('  "allow_real_with_yes": true               (all your real accounts)');
    expect(message).toContain("You only need to do this once.");
  });

  test("[TSAF-001] [RHL-001] with an existing list, the real_trading list option adds this account to it", () => {
    const listed = settings({ real_trading: ["ROT90000007"] });
    expect(turnOnMessage("real_trading", listed, "ROT90000002")).toContain(
      '"real_trading": ["ROT90000007", "ROT90000002"]    (listed accounts only)',
    );
  });

  test("[TSAF-001] [RHL-002] with an existing list, the allow_real_with_yes list option adds this account to it", () => {
    const listed = settings({ allow_real_with_yes: ["ROT90000007"] });
    expect(turnOnMessage("allow_real_with_yes", listed, "ROT90000002")).toContain(
      '"allow_real_with_yes": ["ROT90000007", "ROT90000002"]    (listed accounts only)',
    );
  });

  test("[TSAF-001] the max_stake message says how to change the limit in the file", () => {
    const unset = readTradeSettings(authWith(undefined));
    if ("unreadablePath" in unset) throw new Error("Unreadable settings.");
    expect(unset.exists).toBe(false);
    expect(turnOnMessage("max_stake", unset)).toBe(
      `To change the limit, create ${unset.path} and set "max_stake" to an amount, such as "1000.00" or 1000.00, or to false to remove it.\nFor details, see ${README_LINK}`,
    );
    const saved = settings({ max_stake: "10.00" });
    expect(turnOnMessage("max_stake", saved)).toBe(
      `To change the limit, edit ${saved.path} and set "max_stake" to an amount, such as "1000.00" or 1000.00, or to false to remove it.\nFor details, see ${README_LINK}`,
    );
  });

  test("[TSAF-001] no message names the build's environment or shows a token", () => {
    const off = settings({});
    for (const message of [
      turnOnMessage("real_trading", off, "ROT90000002"),
      turnOnMessage("allow_real_with_yes", off, "ROT90000002"),
      turnOnMessage("max_stake", off),
    ]) {
      expect(message).not.toMatch(/production|staging/);
      expect(message).not.toContain(STORED_TOKEN);
    }
  });
});

const CONTRACT = "250331908408";
const BUY_ARGS = ["buy", "R_100", "--type", "CALL", "--amount", "10", "--duration", "5t"];
const TURNED_OFF = /^Real-money trading is turned off for (ROT\d+), so nothing was traded\./;
const ACCOUNTS = [
  { account_id: "DOT90000001", account_type: "demo", status: "active", currency: "USD" },
  { account_id: "ROT90000002", account_type: "real", status: "active", currency: "USD" },
  { account_id: "ROT90000007", account_type: "real", status: "active", currency: "USD" },
];

afterEach(closeAccountServers);

interface RealRun {
  terminal?: boolean;
  answer?: string;
  account?: string;
}

/** Runs `deriv trade <argv>` on a real account (default `ROT90000002`), capturing every question asked. */
async function realTrade(started: AccountServers, argv: string[], { terminal = false, answer, account = "ROT90000002" }: RealRun = {}) {
  const asked: string[] = [];
  let card: readonly string[] = [];
  const ask = async (message: string) => {
    asked.push(message);
    if (answer === undefined) throw new Error("No answer in this test.");
    return answer;
  };
  const result = await cli(["trade", ...argv, "--account", account, "--output", "json"], started.ws.url, {
    ...started.options,
    auth: {
      ...started.options.auth,
      terminal: { stdin: terminal, stderr: terminal },
      prompts: {
        ...testAuth().prompts,
        confirmTrade: ask,
        confirmTradeLive: async (live: LiveCard) => {
          card = live.lines.slice(0, -1);
          return ask(live.lines.at(-1) ?? "");
        },
      },
    },
  });
  const errorLine = result.stderr.split("\n").find((line) => line.startsWith("{"));
  const error =
    errorLine === undefined ? undefined : (JSON.parse(errorLine) as { error?: { code: string; message: string; exitCode: number } }).error;
  return { ...result, asked, card, message: error?.message ?? "", error };
}

/** A stub whose proposal has `askPrice` as its `ask_price`. */
function proposalAt(askPrice: string) {
  return startAccountServers({
    accounts: ACCOUNTS,
    ws: (request, socket, text) => {
      if ("proposal" in request)
        return void socket.send(withReqId(fixture("proposal.json").replace('"ask_price":10.00', `"ask_price":${askPrice}`), request));
      fixtureReplies(request, socket, text);
    },
  });
}

const MONEY_COMMANDS: [string, string[]][] = [
  ["buy", BUY_ARGS],
  ["sell", ["sell", CONTRACT]],
  ["cancel", ["cancel", CONTRACT]],
  ["update", ["update", CONTRACT, "--take-profit", "5"]],
];

describe("real-account trades with the default settings", () => {
  for (const [name, argv] of MONEY_COMMANDS) {
    for (const terminal of [true, false]) {
      for (const yes of [true, false]) {
        test(`[TSAF-001] ${name}, ${terminal ? "terminal" : "no terminal"}, ${yes ? "--yes" : "no --yes"}: exits 2 saying real-money trading is off and sends nothing`, async () => {
          const started = await startAccountServers({ accounts: ACCOUNTS });
          const result = await realTrade(started, [...argv, ...(yes ? ["--yes"] : [])], { terminal, answer: "y" });
          expect(result.code).toBe(2);
          expect(result.message).toMatch(TURNED_OFF);
          expect(result.asked).toEqual([]);
          expect(started.otpRequests()).toHaveLength(0);
          expect(tradeRequests(started.ws)).toHaveLength(0);
        });
      }
    }
  }

  test("[TSAF-001] The turn-on instruction on the published build", async () => {
    const started = await startAccountServers({ accounts: ACCOUNTS, auth: { environment: "production" } });
    started.keychain.entries.set("production", started.keychain.entries.get("staging") ?? "");
    const result = await realTrade(started, BUY_ARGS);
    expect(result.code).toBe(2);
    expect(result.message).toContain("Real-money trading is turned off for ROT90000002");
    expect(result.message).toContain(join(started.configDir, "config.json"));
    expect(result.message).toContain('"real_trading": ["ROT90000002"]');
    expect(result.message).toContain('"real_trading": true');
    expect(result.message).toContain("You only need to do this once.");
    expect(result.stderr).not.toMatch(/production|staging/);
  });
});

describe("real-account trades with real_trading on", () => {
  test("[TSAF-001] no terminal and no --yes exits 2 and sends nothing that moves money", async () => {
    const started = await startAccountServers({ accounts: ACCOUNTS });
    writeConfig(started, { real_trading: true });
    for (const [name, argv] of MONEY_COMMANDS) {
      const result = await realTrade(started, argv);
      expect(result.code, name).toBe(2);
      expect(result.message, name).toBe(`A real-account trade needs confirmation in a terminal, so nothing was traded. Or add --yes. ${CONFIG_LIST}`);
    }
    expect(started.otpRequests()).toHaveLength(0);
    expect(tradeRequests(started.ws)).toHaveLength(0);
  });

  test("[TSAF-001] --yes while --yes on real accounts is off exits 2 naming allow_real_with_yes", async () => {
    const started = await startAccountServers({ accounts: ACCOUNTS });
    writeConfig(started, { real_trading: true, allow_real_with_yes: false });
    const result = await realTrade(started, [...BUY_ARGS, "--yes"]);
    expect(result.code).toBe(2);
    expect(result.message).toMatch(/^--yes doesn't work on ROT90000002/);
    expect(result.message).toContain('"allow_real_with_yes": ["ROT90000002"]');
    expect(tradeRequests(started.ws)).toHaveLength(0);
  });

  test("[TSAF-001] --yes with no allow_real_with_yes in the file buys with no question and warns once", async () => {
    const started = await startAccountServers({ accounts: ACCOUNTS });
    writeConfig(started, { real_trading: true });
    const first = await realTrade(started, [...BUY_ARGS, "--yes"]);
    expect(first.code).toBe(0);
    expect(first.asked).toEqual([]);
    expect(first.stderr).toContain("Warning: --yes is placing real-money trades on all your real accounts without");
    expect(first.stderr).toContain("set allow_real_with_yes to false in");
    const second = await realTrade(started, [...BUY_ARGS, "--yes"]);
    expect(second.code).toBe(0);
    expect(second.stderr).not.toContain("Warning: --yes");
    expect(tradeRequests(started.ws).map((request) => Object.keys(request)[0])).toEqual(["buy", "buy"]);
  });

  test("[TSAF-001] --yes with an empty list or an invalid allow_real_with_yes is refused", async () => {
    for (const allow of [[], "yes"]) {
      const started = await startAccountServers({ accounts: ACCOUNTS });
      writeConfig(started, { real_trading: true, allow_real_with_yes: allow });
      const result = await realTrade(started, [...BUY_ARGS, "--yes"]);
      expect(result.code, JSON.stringify(allow)).toBe(2);
      expect(result.message).toMatch(/^--yes doesn't work on ROT90000002/);
      expect(tradeRequests(started.ws)).toHaveLength(0);
    }
  });

  test("[TSAF-001] --yes with real_trading off is refused, with or without a config file", async () => {
    for (const config of [undefined, { allow_real_with_yes: true }]) {
      const started = await startAccountServers({ accounts: ACCOUNTS });
      if (config !== undefined) writeConfig(started, config);
      const result = await realTrade(started, [...BUY_ARGS, "--yes"]);
      expect(result.code, JSON.stringify(config)).toBe(2);
      expect(result.message).toMatch(/^Real-money trading is turned off for ROT90000002/);
      expect(result.message).not.toContain('--yes also needs "allow_real_with_yes"');
      expect(tradeRequests(started.ws)).toHaveLength(0);
    }
  });

  test("[TSAF-002] in a terminal, y buys once and n buys nothing", async () => {
    const started = await startAccountServers({ accounts: ACCOUNTS });
    writeConfig(started, { real_trading: true });
    const yes = await realTrade(started, BUY_ARGS, { terminal: true, answer: "y" });
    expect(yes.code).toBe(0);
    expect(yes.asked).toHaveLength(1);
    expect(tradeRequests(started.ws).map((request) => Object.keys(request)[0])).toEqual(["buy"]);
    const no = await realTrade(started, BUY_ARGS, { terminal: true, answer: "n" });
    expect(no.code).toBe(1);
    expect(no.message).toBe("Cancelled. Nothing was traded.");
    expect(tradeRequests(started.ws)).toHaveLength(1);
  });

  test("[TSAF-002] no, Enter, another word or Ctrl+C at the question sends no money-moving request", async () => {
    const started = await startAccountServers({ accounts: ACCOUNTS });
    writeConfig(started, { real_trading: true });
    for (const [, argv] of MONEY_COMMANDS) {
      for (const answer of ["n", "", "yeah"]) {
        const result = await realTrade(started, argv, { terminal: true, answer });
        expect([result.code, result.message], `${argv[0]} ${JSON.stringify(answer)}`).toEqual([1, "Cancelled. Nothing was traded."]);
      }
    }
    const asked: string[] = [];
    const ctrlC = await cli(["trade", "sell", CONTRACT, "--account", "ROT90000002", "--output", "json"], started.ws.url, {
      ...started.options,
      auth: {
        ...started.options.auth,
        terminal: { stdin: true, stderr: true },
        prompts: {
          ...testAuth().prompts,
          confirmTradeLive: async (live: LiveCard) => {
            asked.push(live.lines.at(-1) ?? "");
            throw Object.assign(new Error("User force closed the prompt"), { name: "ExitPromptError" });
          },
        },
      },
    });
    expect(ctrlC.code).toBe(1);
    expect(ctrlC.stderr).toContain("Cancelled. Nothing was traded.");
    expect(asked).toHaveLength(1);
    expect(tradeRequests(started.ws)).toHaveLength(0);
  });

  test("[TSAF-001] --yes with allow_real_with_yes on buys with no question, and the no-terminal message adds Or add --yes.", async () => {
    const started = await startAccountServers({ accounts: ACCOUNTS });
    writeConfig(started, { real_trading: true, allow_real_with_yes: true });
    const yes = await realTrade(started, [...BUY_ARGS, "--yes"]);
    expect(yes.code).toBe(0);
    expect(yes.asked).toEqual([]);
    expect(sentRequests(started.ws).map((request) => Object.keys(request)[0])).toEqual(["proposal", "buy"]);
    const noTerminal = await realTrade(started, BUY_ARGS);
    expect(noTerminal.code).toBe(2);
    expect(noTerminal.message).toBe(`A real-account trade needs confirmation in a terminal, so nothing was traded. Or add --yes. ${CONFIG_LIST}`);
  });

  test("[TSAF-001] Demo with --yes sends with no question", async () => {
    const started = await startAccountServers({ accounts: ACCOUNTS, ws: contract123 });
    const result = await realTrade(started, ["sell", "123", "--yes"], { terminal: true, account: "DOT90000001" });
    expect(result.code).toBe(0);
    expect(result.asked).toEqual([]);
    expect(tradeRequests(started.ws)).toEqual([{ sell: 123, price: 0, req_id: 1 }]);
  });
});

describe("the terminal question", () => {
  /** A stub whose `proposal_open_contract` reply is the fixture with each `[from, to]` replaced, and the first update of a stream when subscribed. */
  function contractStub(...replacements: [string, string][]) {
    return startAccountServers({
      accounts: ACCOUNTS,
      ws: (request, socket, text) => {
        if ("proposal_open_contract" in request) {
          let reply = replacements.reduce((body, [from, to]) => body.replace(from, to), fixture("proposal-open-contract.json"));
          if (request.subscribe === 1) reply = reply.replace(/}\s*$/, ',"subscription":{"id":"sub-1"}}');
          return void socket.send(withReqId(reply, request));
        }
        fixtureReplies(request, socket, text);
      },
    });
  }
  const MULTUP: [string, string] = ['"contract_type":"CALL"', '"contract_type":"MULTUP","underlying_symbol":"R_100"'];
  const cardOf = (stderr: string) => stderr.split("\n").filter((line) => line.startsWith("REAL MONEY") || line.startsWith("  "));

  test("[TSAF-002] Buy card with a payout and a duration: the card goes to stderr and its last line is asked", async () => {
    const started = await proposalAt("10.00");
    writeConfig(started, { real_trading: true });
    const result = await realTrade(started, BUY_ARGS, { terminal: true, answer: "y" });
    expect(result.code).toBe(0);
    expect(result.card).toEqual([
      "REAL MONEY · Account ROT90000002",
      "  Buy CALL on Volatility 100 Index",
      "  Stake 10.00 USD · Payout 19.55 USD · 5 ticks",
      "  Maximum loss: 10.00 USD (your full stake)",
    ]);
    expect(result.asked).toEqual(["Place this trade with real money? (y/N)"]);
    expect(sentRequests(started.ws).filter((request) => "active_symbols" in request)).toEqual([expect.objectContaining({ active_symbols: "brief" })]);
    expect(tradeRequests(started.ws)).toHaveLength(1);
  });

  test("[TSAF-002] the buy card has no stake-limit part, with the default limit or none", async () => {
    for (const config of [{ real_trading: true }, { real_trading: true, max_stake: false }]) {
      const started = await proposalAt("10.00");
      writeConfig(started, config);
      const result = await realTrade(started, BUY_ARGS, { terminal: true, answer: "y" });
      expect(result.code).toBe(0);
      expect(result.card.join("\n")).not.toMatch(/limit/);
    }
  });

  test.each([
    ["payout 0", '"payout":0'],
    ["payout 0.00", '"payout":0.00'],
    ["no payout", ""],
  ])("[TSAF-002] Buy card for Multipliers: %s", async (_name, payout) => {
    const started = await startAccountServers({
      accounts: ACCOUNTS,
      ws: (request, socket, text) => {
        if ("proposal" in request) {
          const reply = fixture("proposal.json").replace('"payout":19.55,', payout === "" ? "" : `${payout},`);
          return void socket.send(withReqId(reply, request));
        }
        fixtureReplies(request, socket, text);
      },
    });
    writeConfig(started, { real_trading: true, max_stake: "1000" });
    const argv = ["buy", "R_100", "--type", "MULTUP", "--amount", "10", "--multiplier", "100", "--deal-cancellation", "60m"];
    const result = await realTrade(started, argv, { terminal: true, answer: "y" });
    expect(result.code).toBe(0);
    expect(result.card).toEqual([
      "REAL MONEY · Account ROT90000002",
      "  Buy MULTUP on Volatility 100 Index",
      "  Price 10.00 USD · Multiplier x100 · Deal cancellation 60m",
      "  Maximum loss: 10.00 USD (your stake and any deal cancellation fee)",
    ]);
    expect(result.asked).toEqual(["Place this trade with real money? (y/N)"]);
  });

  test.each([
    [
      "a barrier",
      ["buy", "R_100", "--type", "CALL", "--amount", "10", "--duration", "5t", "--barrier", "+0.50"],
      '"payout":19.55,',
      "  Stake 10.00 USD · Payout 19.55 USD · 5 ticks · Barrier +0.50",
    ],
    [
      "two barriers",
      ["buy", "R_100", "--type", "EXPIRYRANGE", "--amount", "10", "--duration", "1m", "--barrier", "+0.50", "--barrier2", "-0.50"],
      '"payout":19.55,',
      "  Stake 10.00 USD · Payout 19.55 USD · 1 minute · Barrier +0.50 · Barrier 2 -0.50",
    ],
    [
      "growth rate, take profit and stop loss",
      ["buy", "R_100", "--type", "ACCU", "--amount", "10", "--growth-rate", "0.05", "--take-profit", "5", "--stop-loss", "3"],
      '"payout":0,',
      "  Stake 10.00 USD · Growth rate 0.05 · Take profit 5 USD · Stop loss 3 USD",
    ],
  ])("[TSAF-002] Buy card with %s", async (_name, argv, payout, stakeLine) => {
    const started = await startAccountServers({
      accounts: ACCOUNTS,
      ws: (request, socket, text) => {
        if ("proposal" in request) return void socket.send(withReqId(fixture("proposal.json").replace('"payout":19.55,', payout), request));
        fixtureReplies(request, socket, text);
      },
    });
    writeConfig(started, { real_trading: true });
    const result = await realTrade(started, argv, { terminal: true, answer: "y" });
    expect(result.code).toBe(0);
    expect(result.card[2]).toBe(stakeLine);
    expect(result.asked).toEqual(["Place this trade with real money? (y/N)"]);
  });

  test("[TSAF-002] Multipliers buy card with take profit and stop loss", async () => {
    const started = await startAccountServers({
      accounts: ACCOUNTS,
      ws: (request, socket, text) => {
        if ("proposal" in request) {
          const reply = fixture("proposal.json")
            .replace('"ask_price":10.00,', '"ask_price":14.16,"cancellation":{"ask_price":4.16,"date_expiry":1793623042},')
            .replace('"payout":19.55,', '"payout":0,');
          return void socket.send(withReqId(reply, request));
        }
        fixtureReplies(request, socket, text);
      },
    });
    writeConfig(started, { real_trading: true, max_stake: "1000" });
    const argv = ["buy", "R_100", "--type", "MULTUP", "--amount", "10", "--multiplier", "100", "--deal-cancellation", "60m"];
    const result = await realTrade(started, [...argv, "--take-profit", "5", "--stop-loss", "3.50"], { terminal: true, answer: "y" });
    expect(result.code).toBe(0);
    expect(result.card[2]).toBe(
      "  Stake 10.00 USD · Multiplier x100 · Deal cancellation 60m (fee 4.16 USD) · Take profit 5 USD · Stop loss 3.50 USD",
    );
  });

  test("[TSAF-002] Symbol name falls back to the symbol when active_symbols fails or doesn't list it", async () => {
    const replies = [fixture("error-invalid-symbol.json"), '{"msg_type":"active_symbols","active_symbols":[]}'];
    for (const symbols of replies) {
      const started = await startAccountServers({
        accounts: ACCOUNTS,
        ws: (request, socket, text) => {
          if ("active_symbols" in request) return void socket.send(withReqId(symbols, request));
          fixtureReplies(request, socket, text);
        },
      });
      writeConfig(started, { real_trading: true });
      const result = await realTrade(started, BUY_ARGS, { terminal: true, answer: "y" });
      expect(result.code).toBe(0);
      expect(result.card[1]).toBe("  Buy CALL on R_100");
      expect(result.asked).toEqual(["Place this trade with real money? (y/N)"]);
    }
  });

  test("[TSAF-002] Sell card at the market price, and with a minimum price", async () => {
    const started = await contractStub(MULTUP, ['"bid_price":10.20', '"bid_price":14.20'], ['"profit":0.20', '"profit":4.20']);
    writeConfig(started, { real_trading: true });
    const result = await realTrade(started, ["sell", CONTRACT], { terminal: true, answer: "yes" });
    expect(result.code).toBe(0);
    expect(result.card).toEqual([
      "REAL MONEY · Account ROT90000002",
      `  Sell contract ${CONTRACT}: MULTUP on Volatility 100 Index`,
      "  You get: about 14.20 USD (market price) · Profit or loss: +4.20 USD",
    ]);
    expect(result.asked).toEqual(["Sell this contract with real money? (y/N)"]);
    expect(tradeRequests(started.ws)).toEqual([{ sell: Number(CONTRACT), price: 0, req_id: 3 }]);
    const binary = await contractStub(['"contract_type":"CALL"', '"contract_type":"CALL","underlying_symbol":"R_100"']);
    writeConfig(binary, { real_trading: true });
    const minimum = await realTrade(binary, ["sell", CONTRACT, "--price", "12"], { terminal: true, answer: "y" });
    expect(cardOf(minimum.stderr)[2]).toBe("  You get: at least 12.00 USD");
    expect(tradeRequests(binary.ws)).toEqual([{ sell: Number(CONTRACT), price: 12, req_id: 2 }]);
  });

  test.each(["TURBOSLONG", "VANILLALONGCALL"])("[TSAF-002] Sell card with a minimum price on %s", async (type) => {
    const contract: [string, string] = ['"contract_type":"CALL"', `"contract_type":"${type}","underlying_symbol":"R_100"`];
    const started = await contractStub(contract, ['"bid_price":10.20', '"bid_price":14.20'], ['"profit":0.20', '"profit":4.20']);
    writeConfig(started, { real_trading: true });
    const result = await realTrade(started, ["sell", CONTRACT, "--price", "12"], { terminal: true, answer: "y" });
    expect(result.code).toBe(0);
    expect(cardOf(result.stderr)).toEqual([
      "REAL MONEY · Account ROT90000002",
      `  Sell contract ${CONTRACT}: ${type} on Volatility 100 Index`,
      "  You get: at least 12.00 USD",
    ]);
    expect(result.stderr).not.toContain("(market price)");
    expect(result.stderr).not.toContain("--price doesn't apply");
    expect(result.asked).toEqual(["Sell this contract with real money? (y/N)"]);
    expect(tradeRequests(started.ws)).toEqual([{ sell: Number(CONTRACT), price: 12, req_id: 2 }]);
  });

  test("[TSAF-002] Sell card with a minimum price that doesn't apply", async () => {
    const started = await contractStub(MULTUP, ['"bid_price":10.20', '"bid_price":14.20'], ['"profit":0.20', '"profit":4.20']);
    writeConfig(started, { real_trading: true });
    const result = await realTrade(started, ["sell", CONTRACT, "--price", "12"], { terminal: true, answer: "y" });
    expect(result.code).toBe(0);
    expect(result.card).toEqual([
      "REAL MONEY · Account ROT90000002",
      `  Sell contract ${CONTRACT}: MULTUP on Volatility 100 Index`,
      "  You get: about 14.20 USD (market price) · Profit or loss: +4.20 USD",
      "  --price doesn't apply to this contract type: it sells at the market price.",
    ]);
    expect(result.card.join("\n")).not.toContain("You get: at least");
    expect(result.asked).toEqual(["Sell this contract with real money? (y/N)"]);
    expect(tradeRequests(started.ws)).toEqual([{ sell: Number(CONTRACT), price: 12, req_id: 3 }]);
  });

  /** A real-account `sell` card on a Multipliers contract with these `bid_price`, `buy_price` and `profit` replacements. */
  async function sellCardWith(bid: string, buy: [string, string], profit: string) {
    const started = await contractStub(MULTUP, ['"bid_price":10.20', `"bid_price":${bid}`], buy, ['"profit":0.20', `"profit":${profit}`]);
    writeConfig(started, { real_trading: true });
    const result = await realTrade(started, ["sell", CONTRACT], { terminal: true, answer: "y" });
    expect(result.code).toBe(0);
    return result;
  }
  const buyPrice = (price: string): [string, string] => ['"buy_price":10.00', `"buy_price":${price}`];

  test("[TSAF-002] Sell card on a contract with deal cancellation", async () => {
    const result = await sellCardWith(
      "1.22",
      ['"buy_price":10.00', '"buy_price":1.10,"cancellation":{"ask_price":0.10,"date_expiry":1762430700}'],
      "0.22",
    );
    expect(result.card[2]).toBe("  You get: about 1.22 USD (market price) · Profit or loss: +0.12 USD");
    expect(result.card.some((line) => line.includes("+0.22"))).toBe(false);
  });

  test("[TSAF-002] Sell card at a loss after the fee", async () => {
    const result = await sellCardWith("1.05", buyPrice("1.10"), "0.05");
    expect(result.card.at(-1)).toMatch(/Profit or loss: -0\.05 USD$/);
  });

  test("[TSAF-002] Sell card that breaks even", async () => {
    const result = await sellCardWith("1.10", buyPrice("1.1"), "0.10");
    expect(result.card.at(-1)).toMatch(/Profit or loss: 0\.00 USD$/);
  });

  test.each([
    ["removed", ['"buy_price":10.00,', ""]],
    ["null", buyPrice("null")],
    ['"1e1"', buyPrice('"1e1"')],
    ["with an escape character", buyPrice('"10.0\\u001b[2K"')],
  ] as [string, [string, string]][])("[TSAF-002] Sell card with a buy_price that isn't plain: %s", async (_name, buy) => {
    const result = await sellCardWith("14.20", buy, "4.20");
    expect(result.card[2]).toBe("  You get: about 14.20 USD (market price)");
    expect(result.card.join("\n")).not.toContain("Profit or loss");
    expect(result.stderr).not.toContain("\u001b");
  });

  test("[TSAF-002] trade watch keeps the API's profit", async () => {
    const started = await contractStub(
      MULTUP,
      ['"bid_price":10.20', '"bid_price":1.22'],
      ['"buy_price":10.00', '"buy_price":1.10,"cancellation":{"ask_price":0.10,"date_expiry":1762430700}'],
      ['"profit":0.20', '"profit":0.22'],
      ['"is_sold":0', '"is_sold":1'],
    );
    const result = await realTrade(started, ["watch", CONTRACT]);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('"profit":0.22');
    expect(result.stdout).not.toContain('"profit":0.12');
  });

  test("[TSAF-002] Cancel card returns the buy price less the deal cancellation fee", async () => {
    const started = await contractStub(MULTUP, ['"buy_price":10.00', '"buy_price":10.45,"cancellation":{"ask_price":0.45}']);
    writeConfig(started, { real_trading: true });
    const result = await realTrade(started, ["cancel", CONTRACT], { terminal: true, answer: "y" });
    expect(result.code).toBe(0);
    expect(result.card).toEqual([
      "REAL MONEY · Account ROT90000002",
      `  Cancel contract ${CONTRACT}: MULTUP on Volatility 100 Index`,
      "  Deal cancellation returns your stake: 10.00 USD",
    ]);
    expect(result.asked).toEqual(["Cancel this contract? (y/N)"]);
  });

  for (const fee of ["null", '"abc"']) {
    test(`[TSAF-002] Cancel card with a deal cancellation fee of ${fee} leaves out the stake line`, async () => {
      const started = await contractStub(MULTUP, ['"buy_price":10.00', `"buy_price":10.45,"cancellation":{"ask_price":${fee}}`]);
      writeConfig(started, { real_trading: true });
      const result = await realTrade(started, ["cancel", CONTRACT], { terminal: true, answer: "y" });
      expect(result.code).toBe(0);
      expect(result.card).toEqual(["REAL MONEY · Account ROT90000002", `  Cancel contract ${CONTRACT}: MULTUP on Volatility 100 Index`]);
    });
  }

  test("[TSAF-002] Cancel card with no deal cancellation leaves out the stake line", async () => {
    const started = await contractStub(MULTUP, ['"buy_price":10.00', '"buy_price":10.45']);
    writeConfig(started, { real_trading: true });
    const result = await realTrade(started, ["cancel", CONTRACT], { terminal: true, answer: "y" });
    expect(cardOf(result.stderr)).toEqual(["REAL MONEY · Account ROT90000002", `  Cancel contract ${CONTRACT}: MULTUP on Volatility 100 Index`]);
  });

  test("[TSAF-002] Update card lists each change", async () => {
    const started = await contractStub(MULTUP);
    writeConfig(started, { real_trading: true });
    const result = await realTrade(started, ["update", CONTRACT, "--take-profit", "5", "--no-stop-loss"], { terminal: true, answer: "y" });
    expect(result.code).toBe(0);
    expect(cardOf(result.stderr)).toEqual([
      "REAL MONEY · Account ROT90000002",
      `  Update contract ${CONTRACT}: MULTUP on Volatility 100 Index`,
      "  Take profit: 5.00 USD · Stop loss: removed",
    ]);
    expect(result.asked).toEqual(["Update this contract? (y/N)"]);
  });

  test("[TSAF-002] A server value that isn't plain is left out with its part", async () => {
    const started = await contractStub(['"contract_type":"CALL"', '"contract_type":"MULT\\u001b[2K","underlying_symbol":"R_100"']);
    writeConfig(started, { real_trading: true });
    const result = await realTrade(started, ["sell", CONTRACT], { terminal: true, answer: "y" });
    expect(result.code).toBe(0);
    expect(result.card[1]).toBe(`  Sell contract ${CONTRACT}`);
    expect(result.stderr).not.toContain("\u001b");
    expect(sentRequests(started.ws).some((request) => "active_symbols" in request)).toBe(false);
  });

  test("[TSAF-002] Contract already closed", async () => {
    const started = await startAccountServers({
      accounts: ACCOUNTS,
      ws: (request, socket, text) => {
        if ("proposal_open_contract" in request) return void socket.send(withReqId(fixture("proposal-open-contract-sold.json"), request));
        fixtureReplies(request, socket, text);
      },
    });
    writeConfig(started, { real_trading: true });
    for (const argv of [
      ["sell", CONTRACT],
      ["cancel", CONTRACT],
      ["update", CONTRACT, "--take-profit", "5"],
    ]) {
      const result = await realTrade(started, argv, { terminal: true, answer: "y" });
      expect(result.code, argv[0]).toBe(1);
      expect(result.message).toBe(`Contract ${CONTRACT} has already closed, so nothing was sent.`);
      expect(result.asked).toEqual([]);
      expect(result.stderr).not.toContain("REAL MONEY");
    }
    expect(tradeRequests(started.ws)).toHaveLength(0);
  });
});

describe("the stake limit through the CLI", () => {
  const ON = { real_trading: true, allow_real_with_yes: true };

  test("[TSAF-003] Default limit", async () => {
    const above = await proposalAt("500.01");
    const path = writeConfig(above, ON);
    const refused = await realTrade(above, [...BUY_ARGS, "--yes"]);
    expect(refused.code).toBe(2);
    expect(refused.message).toContain("500.01 USD");
    expect(refused.message).toContain("stake limit of 500.00 USD");
    expect(refused.message).toContain(`edit ${path} and set "max_stake"`);
    expect(refused.message).toContain("or to false to remove it");
    expect(tradeRequests(above.ws)).toHaveLength(0);
    const at = await proposalAt("500.00");
    writeConfig(at, ON);
    expect((await realTrade(at, [...BUY_ARGS, "--yes"])).code).toBe(0);
    expect(tradeRequests(at.ws)).toHaveLength(1);
  });

  test("[TSAF-003] No limit", async () => {
    const started = await proposalAt("10000.00");
    writeConfig(started, { ...ON, max_stake: false });
    expect((await realTrade(started, [...BUY_ARGS, "--yes"])).code).toBe(0);
    expect(tradeRequests(started.ws)).toHaveLength(1);
  });

  test("[TSAF-003] A string is not false", async () => {
    for (const maxStake of ["false", null, true]) {
      const started = await proposalAt("10.00");
      const path = writeConfig(started, { ...ON, max_stake: maxStake });
      const result = await realTrade(started, [...BUY_ARGS, "--yes"]);
      expect(result.code, String(maxStake)).toBe(2);
      expect(result.message).toContain('"max_stake"');
      expect(result.message).toContain(path);
      expect(tradeRequests(started.ws)).toHaveLength(0);
    }
  });

  test("[TSAF-003] Above the limit", async () => {
    const started = await proposalAt("10.00");
    writeConfig(started, { ...ON, max_stake: "9.99" });
    const result = await realTrade(started, [...BUY_ARGS, "--yes"]);
    expect(result.code).toBe(2);
    expect(result.message).toContain("10.00 USD");
    expect(result.message).toContain("9.99 USD");
    expect(tradeRequests(started.ws)).toHaveLength(0);
  });

  test("[TSAF-003] At the limit", async () => {
    const started = await proposalAt("10.00");
    writeConfig(started, { ...ON, max_stake: "10.00" });
    expect((await realTrade(started, [...BUY_ARGS, "--yes"])).code).toBe(0);
    expect(tradeRequests(started.ws)).toHaveLength(1);
  });

  test("[TSAF-003] Above the limit in a terminal exits 2 without asking", async () => {
    const started = await proposalAt("10.00");
    writeConfig(started, { real_trading: true, max_stake: "5" });
    const result = await realTrade(started, BUY_ARGS, { terminal: true, answer: "y" });
    expect(result.code).toBe(2);
    expect(result.asked).toEqual([]);
    expect(tradeRequests(started.ws)).toHaveLength(0);
  });

  test("[TSAF-003] demo trades and --dry-run ignore the limit", async () => {
    const started = await proposalAt("100000.00");
    writeConfig(started, { ...ON, max_stake: "1" });
    expect((await realTrade(started, BUY_ARGS, { account: "DOT90000001" })).code).toBe(0);
    expect((await realTrade(started, [...BUY_ARGS, "--dry-run"])).code).toBe(0);
    expect(tradeRequests(started.ws)).toHaveLength(1);
  });

  test("[TSAF-003] [TSAF-004] Stake limit as a JSON number", async () => {
    const above = await proposalAt("1000.01");
    writeConfig(above, '{"real_trading":true,"allow_real_with_yes":true,"max_stake":1000.00}');
    const refused = await realTrade(above, [...BUY_ARGS, "--yes"]);
    expect(refused.code).toBe(2);
    expect(refused.message).toContain("stake limit of 1000.00 USD");
    expect(tradeRequests(above.ws)).toHaveLength(0);
    const under = await proposalAt("999.99");
    writeConfig(under, '{"real_trading":true,"allow_real_with_yes":true,"max_stake":1000.00}');
    expect((await realTrade(under, [...BUY_ARGS, "--yes"])).code).toBe(0);
    expect(tradeRequests(under.ws)).toHaveLength(1);
  });

  test("[TSAF-004] Bad stake limit", async () => {
    for (const maxStake of ["abc", "-1"]) {
      const started = await proposalAt("10.00");
      const path = writeConfig(started, { ...ON, max_stake: maxStake });
      const result = await realTrade(started, [...BUY_ARGS, "--yes"]);
      expect(result.code, String(maxStake)).toBe(2);
      expect(result.message).toContain('"max_stake"');
      expect(result.message).toContain(path);
      expect(tradeRequests(started.ws)).toHaveLength(0);
    }
  });
});

describe("the settings through the CLI", () => {
  test("[TSAF-004] Settings beside the saved account", async () => {
    const started = await startAccountServers({ accounts: ACCOUNTS, ws: contract123 });
    writeConfig(started, { default_account: "ROT90000002", real_trading: true, allow_real_with_yes: true });
    const result = await cli(["trade", "sell", "123", "--yes", "--output", "json"], started.ws.url, started.options);
    expect(result.code).toBe(0);
    expect(started.otpRequests().map((request) => request.path.split("/").at(-2))).toEqual(["ROT90000002"]);
    expect(tradeRequests(started.ws)).toHaveLength(1);
  });

  test("[TSAF-004] A string is not true", async () => {
    const started = await startAccountServers({ accounts: ACCOUNTS });
    writeConfig(started, { real_trading: "true", allow_real_with_yes: true });
    const result = await realTrade(started, ["sell", "123", "--yes"]);
    expect(result.code).toBe(2);
    expect(result.message).toMatch(TURNED_OFF);
  });

  test("[TSAF-004] On for listed accounts only", async () => {
    const started = await startAccountServers({ accounts: ACCOUNTS, ws: contract123 });
    writeConfig(started, { real_trading: ["ROT90000002"] });
    const listed = await realTrade(started, ["sell", "123"], { terminal: true, answer: "y" });
    expect(listed.code).toBe(0);
    const other = await realTrade(started, ["sell", "123"], { terminal: true, answer: "y", account: "ROT90000007" });
    expect(other.code).toBe(2);
    expect(other.message).toMatch(/^Real-money trading is turned off for ROT90000007/);
    expect(other.message).toContain('"real_trading": ["ROT90000002", "ROT90000007"]');
    expect(tradeRequests(started.ws)).toHaveLength(1);
  });

  test("[TSAF-004] On for all real accounts", async () => {
    const started = await startAccountServers({ accounts: ACCOUNTS, ws: contract123 });
    writeConfig(started, { real_trading: true });
    for (const account of ["ROT90000002", "ROT90000007"]) {
      expect((await realTrade(started, ["sell", "123"], { terminal: true, answer: "y", account })).code, account).toBe(0);
    }
    expect(tradeRequests(started.ws)).toHaveLength(2);
  });

  test("[TSAF-004] --yes on listed accounts only", async () => {
    const started = await startAccountServers({ accounts: ACCOUNTS, ws: contract123 });
    writeConfig(started, { real_trading: true, allow_real_with_yes: ["ROT90000007"] });
    const listed = await realTrade(started, ["sell", "123", "--yes"], { account: "ROT90000007" });
    expect(listed.code).toBe(0);
    expect(listed.asked).toEqual([]);
    const other = await realTrade(started, ["sell", "123", "--yes"]);
    expect(other.code).toBe(2);
    expect(other.message).toMatch(/^--yes doesn't work on ROT90000002/);
    expect(other.message).toContain('"allow_real_with_yes": ["ROT90000007", "ROT90000002"]');
    expect(other.message).toContain('"allow_real_with_yes": true');
    expect(tradeRequests(started.ws)).toHaveLength(1);
  });

  test("[TSAF-004] A list holding a non-string", async () => {
    const started = await startAccountServers({ accounts: ACCOUNTS });
    writeConfig(started, { real_trading: ["ROT90000002", 5] });
    const result = await realTrade(started, ["sell", "123"], { terminal: true, answer: "y" });
    expect(result.code).toBe(2);
    expect(result.message).toMatch(TURNED_OFF);
  });

  test("[TSAF-004] Another environment's settings", async () => {
    const started = await startAccountServers({ accounts: ACCOUNTS });
    writeConfig(started, { real_trading: true, allow_real_with_yes: true }, "config.json");
    const result = await realTrade(started, ["sell", "123", "--yes"]);
    expect(result.code).toBe(2);
    expect(result.message).toMatch(TURNED_OFF);
  });

  test("[TSAF-004] Unreadable file with --account", async () => {
    const started = await startAccountServers({ accounts: ACCOUNTS, ws: contract123 });
    const path = writeConfig(started, "not json");
    const real = await realTrade(started, ["sell", "123"], { terminal: true, answer: "y" });
    expect(real.code).toBe(1);
    expect(real.message).toBe(
      `The config file ${path} isn't valid JSON (look for a missing comma or quote). Fix it and keep your settings, such as "real_trading"; delete it only as a last resort, then run \`deriv accounts use\` again.`,
    );
    expect(started.otpRequests()).toHaveLength(0);
    const demo = await realTrade(started, ["sell", "123"], { account: "DOT90000001" });
    expect(demo.code).toBe(0);
    expect(tradeRequests(started.ws)).toHaveLength(1);
  });

  test("[TSAF-004] watch and update --history don't read the settings", async () => {
    const started = await startAccountServers({
      accounts: ACCOUNTS,
      ws: (request, socket, text) => {
        if ("proposal_open_contract" in request) return void socket.send(withReqId(fixture("proposal-open-contract-sold.json"), request));
        fixtureReplies(request, socket, text);
      },
    });
    writeConfig(started, "not json");
    expect((await realTrade(started, ["watch", CONTRACT])).code).toBe(0);
    expect((await realTrade(started, ["update", CONTRACT, "--history"])).code).toBe(0);
  });

  test("[TSAF-004] accounts use keeps the settings", async () => {
    const started = await startAccountServers({ accounts: ACCOUNTS });
    const path = writeConfig(started, { default_account: "DOT90000001", real_trading: true });
    expect((await cli(["accounts", "use", "ROT90000002", "--output", "json"], started.ws.url, started.options)).code).toBe(0);
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ default_account: "ROT90000002", real_trading: true });
  });
});

describe("refusals", () => {
  const ON = { real_trading: true, allow_real_with_yes: true };
  const refusals: [string, object | undefined, string, string[]][] = [
    ["real_trading off", undefined, "10.00", BUY_ARGS],
    ["--yes not allowed", { real_trading: true, allow_real_with_yes: false }, "10.00", [...BUY_ARGS, "--yes"]],
    ["no terminal", { real_trading: true }, "10.00", BUY_ARGS],
    ["invalid max_stake", { ...ON, max_stake: "abc" }, "10.00", [...BUY_ARGS, "--yes"]],
    ["above the limit", ON, "600.00", [...BUY_ARGS, "--yes"]],
    ["a price that can't be compared", ON, "1e3", [...BUY_ARGS, "--yes"]],
  ];
  for (const [name, file, askPrice, argv] of refusals) {
    test(`[TSAF-006] ${name}: trade_refused, exit 2, ending with the deriv config list sentence`, async () => {
      const started = await proposalAt(askPrice);
      if (file !== undefined) writeConfig(started, file);
      const result = await realTrade(started, argv);
      expect(result.code).toBe(2);
      expect(result.error).toMatchObject({ code: "trade_refused", exitCode: 2 });
      expect(Object.keys(result.error ?? {})).toEqual(["code", "message", "exitCode"]);
      expect(result.message.endsWith(CONFIG_LIST)).toBe(true);
      expect(tradeRequests(started.ws)).toHaveLength(0);
    });
  }

  test("[TSAF-006] A typo is still a usage error", async () => {
    const started = await startAccountServers({ accounts: ACCOUNTS });
    const result = await realTrade(started, ["buy", "R_100", "--nope"]);
    expect(result.code).toBe(2);
    expect(result.error?.code).toBe("usage_error");
  });

  test("[TSAF-001] No config file yet: the message says to create the file", async () => {
    const started = await startAccountServers({ accounts: ACCOUNTS });
    const result = await realTrade(started, ["sell", CONTRACT]);
    const path = join(started.configDir, "config.staging.json");
    expect(result.message).toContain(`To turn it on, create ${path} and set either:`);
    expect(result.message).not.toContain("To turn it on, edit");
    expect(result.message).toContain(README_LINK);
  });

  test("[TSAF-001] With a config file, the message says to edit it and links to the README", async () => {
    const started = await startAccountServers({ accounts: ACCOUNTS });
    const path = writeConfig(started, { default_account: "ROT90000002" });
    const result = await realTrade(started, ["sell", CONTRACT]);
    expect(result.message).toContain(`To turn it on, edit ${path} and set either:`);
    expect(result.message).toContain(README_LINK);
    expect(result.message).not.toContain("in the README");
  });

  test("[TSAF-001] real_trading as text: the message says to use true, not text in quotes", async () => {
    const started = await startAccountServers({ accounts: ACCOUNTS });
    writeConfig(started, { real_trading: "true" });
    const result = await realTrade(started, ["sell", CONTRACT]);
    expect(result.code).toBe(2);
    expect(result.message).toMatch(TURNED_OFF);
    expect(result.message).toContain('Use true or a list of account IDs; "true" in quotes is text');
  });

  test("[TSAF-001] --yes with both settings off also names allow_real_with_yes", async () => {
    const started = await startAccountServers({ accounts: ACCOUNTS });
    writeConfig(started, { allow_real_with_yes: false });
    const withYes = await realTrade(started, [...BUY_ARGS, "--yes"]);
    expect(withYes.message).toMatch(TURNED_OFF);
    expect(withYes.message).toContain('--yes also needs "allow_real_with_yes"');
    const withoutYes = await realTrade(started, BUY_ARGS);
    expect(withoutYes.message).not.toContain("allow_real_with_yes");
  });

  test("[TSAF-004] Bad stake limit: the first sentence says how to fix max_stake and names the file", async () => {
    for (const maxStake of ["-1", true]) {
      const started = await proposalAt("10.00");
      const path = writeConfig(started, { ...ON, max_stake: maxStake });
      const result = await realTrade(started, [...BUY_ARGS, "--yes"]);
      expect(result.code).toBe(2);
      expect(result.message, String(maxStake)).toBe(
        `Fix "max_stake" in ${path}: write an amount such as 1000.00 or "1000.00", or false for no limit; until you fix it, every real-account buy, auto start and auto resume is refused. Nothing was traded.\nFor details, see ${README_LINK}\n${CONFIG_LIST}`,
      );
    }
    const quoted = await proposalAt("10.00");
    const quotedPath = writeConfig(quoted, { ...ON, max_stake: "false" });
    expect((await realTrade(quoted, [...BUY_ARGS, "--yes"])).message).toBe(
      `Fix "max_stake" in ${quotedPath}: write false without quotes to remove the limit; "false" in quotes is text, so every real-account buy, auto start and auto resume is refused until you fix it. Nothing was traded.\nFor details, see ${README_LINK}\n${CONFIG_LIST}`,
    );
    const number = await proposalAt("10.00");
    const path = writeConfig(number, `{"real_trading":true,"allow_real_with_yes":true,"max_stake":1e3}`);
    const result = await realTrade(number, [...BUY_ARGS, "--yes"]);
    expect(result.message.startsWith(`Fix "max_stake" in ${path}:`)).toBe(true);
  });
});
