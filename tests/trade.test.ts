import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { stripVTControlCharacters } from "node:util";
import { afterEach, describe, expect, test, vi } from "vitest";
import { cli, startCli, testAuth, type CliOptions } from "./support/cli.js";
import {
  OTP,
  STORED_TOKEN,
  closeAccountServers,
  fixtureReplies,
  sentRequests,
  startAccountServers,
  tradeRequests,
  writeConfig,
  type AccountServerOptions,
  type AccountServers,
} from "./support/accounts.js";
import { liveTradePrompt, type LiveCard, type Prompts } from "../src/prompts.js";
import { asPrinted, CLEAN_TEXT, CLEAN_TEXTS, FORMATS, HOLDS_SECRET, injecting, LEAK_CASES } from "./support/leaks.js";
import { memoryKeychain } from "./support/keychain.js";
import { HOUR_MS, LIFETIME_MESSAGE, serverClosing, stubLifecycle, stubLifecycleGateway } from "./support/ws-lifecycle.js";
import { fixture, replyWith, startStalledServer, startStub, withReqId, type StubHandler, type WsStub } from "./support/ws-stub.js";

afterEach(closeAccountServers);

const BUY = ["buy", "R_100", "--type", "CALL", "--amount", "10", "--duration", "5t"];
const CONTRACT = "250331908408";
const MAY_HAVE_GONE_THROUGH = "The trade may have gone through: run `deriv portfolio` or `deriv statement` to check.";
const WENT_THROUGH_UNREADABLE =
  "The trade went through, but the CLI can't read the Deriv API's reply. Run `deriv portfolio` or `deriv statement` to see it.";
const dryRunNote = (reason: string) =>
  `Note: without --dry-run, this buy would be refused: ${reason}. Run \`deriv config list\` to see all your settings.\n`;
const CHANGE_HELP = "To change a setting, edit the config file; `deriv config list` shows where it is.";
const YES_HELP = "--yes works on a real account unless allow_real_with_yes turns it off.";
const NO_CONTRACT: StubHandler = (request, socket) =>
  socket.send(withReqId('{"msg_type":"proposal_open_contract","proposal_open_contract":{}}', request));
const CARD_EXPIRED = `${LIFETIME_MESSAGE} Nothing was traded.`;
const CONTRACTS_HINT = "Run `deriv market contracts <symbol>` to see the contract types and options for a symbol.";

function startLifecycleTrade(argv: string[], gateway: ReturnType<typeof stubLifecycleGateway>, prompts: Partial<Prompts>) {
  const auth = testAuth({ ...gateway.options.auth, terminal: { stdin: true, stderr: true } });
  writeConfig(auth, { real_trading: true });
  return startCli(["trade", ...argv, "--account", gateway.accountId, "--output", "json"], "wss://public.example.test", {
    ...gateway.options,
    auth: { ...auth, prompts: { ...auth.prompts, ...prompts } },
  });
}

function options(started: AccountServers, extra: CliOptions = {}): CliOptions {
  return { ...started.options, ...extra, auth: { ...started.options.auth, ...extra.auth } };
}

function trade(argv: string[], started: AccountServers, extra: CliOptions = {}) {
  return cli(["trade", ...argv], started.ws.url, options(started, extra));
}

function startTrade(argv: string[], started: AccountServers, extra: CliOptions = {}) {
  return startCli(["trade", ...argv], started.ws.url, options(started, extra));
}

function error(stderr: string): { code: string; message: string; exitCode: number; apiCode?: string } {
  return (JSON.parse(stderr) as { error: { code: string; message: string; exitCode: number; apiCode?: string } }).error;
}

/** Answers each request named in `overrides` with its handler, and every other request with its fixture. */
function stubWith(overrides: Record<string, StubHandler>): StubHandler {
  return (request, socket, text) => {
    const key = Object.keys(overrides).find((name) => name in request);
    if (key !== undefined) overrides[key]?.(request, socket, text);
    else fixtureReplies(request, socket, text);
  };
}

const apiError =
  (code: string, message: string): StubHandler =>
  (request, socket) =>
    socket.send(JSON.stringify({ error: { code, message }, req_id: request.req_id }));

async function servers(serverOptions: AccountServerOptions = {}) {
  return startAccountServers(serverOptions);
}

const keysOf = (ws: WsStub) => sentRequests(ws).map((request) => Object.keys(request)[0]);

describe("deriv trade", () => {
  test("[TRD-001] help lists buy, sell, cancel, update and watch in that order", async () => {
    const result = await cli(["trade", "--help", "--output", "json"], "ws://127.0.0.1:1");
    expect(result.code).toBe(0);
    const help = JSON.parse(result.stdout) as { commands: { name: string }[] };
    expect(help.commands.map((command) => command.name.split(" ")[0])).toEqual(["buy", "sell", "cancel", "update", "watch", "help"]);
  });

  test("[TRD-002] buy help says to use --dry-run and where the contract types come from", async () => {
    const trade = JSON.parse((await cli(["trade", "--help", "--output", "json"], "ws://127.0.0.1:1")).stdout) as {
      commands: { name: string; description: string }[];
    };
    expect(trade.commands.find((command) => command.name.startsWith("buy"))?.description).toBe(
      "Buy a contract. Use --dry-run to see the price first.",
    );
    for (const argv of [["trade", "buy"], ["quote"]]) {
      const help = JSON.parse((await cli([...argv, "--help", "--output", "json"], "ws://127.0.0.1:1")).stdout) as {
        options: { flags: string; description: string }[];
      };
      expect(help.options.find((option) => option.flags === "--type <type>")?.description, argv.join(" ")).toBe(
        "Contract type, such as CALL or PUT. Run `deriv market contracts <symbol>` to list them.",
      );
    }
  });

  test("[TSAF-008] Buy help names the settings, the default limit and deriv config", async () => {
    const result = await cli(["trade", "buy", "--help", "--output", "table"], "ws://127.0.0.1:1");
    expect(result.code).toBe(0);
    for (const text of [
      "real_trading",
      "allow_real_with_yes",
      "max_stake",
      "500.00",
      "deriv config list",
      "deriv config get",
      CHANGE_HELP,
      YES_HELP,
    ]) {
      expect(result.stdout.replace(/\s+/g, " "), text).toContain(text);
    }
  });

  test("[TSAF-008] sell, cancel and update help name the settings too, in table and json", async () => {
    for (const name of ["sell", "cancel", "update"]) {
      for (const format of ["table", "json"]) {
        const result = await cli(["trade", name, "--help", "--output", format], "ws://127.0.0.1:1");
        expect(result.code, `${name} ${format}`).toBe(0);
        const help = format === "json" ? (JSON.parse(result.stdout) as { description: string }).description : result.stdout;
        const text = help.replace(/\s+/g, " ");
        for (const setting of ["real_trading", "allow_real_with_yes", "max_stake", "deriv config list", CHANGE_HELP, YES_HELP]) {
          expect(text, `${name} ${format} ${setting}`).toContain(setting);
        }
      }
    }
  });

  test("[TRD-018] The help names the contract types that sell at the market price", async () => {
    const PRICE_HELP = "Lowest price to sell for. Multipliers and Accumulators sell at the market price. Default: the market price.";
    const table = await cli(["trade", "sell", "--help", "--output", "table"], "ws://127.0.0.1:1");
    expect(table.code).toBe(0);
    expect(table.stdout.replace(/\s+/g, " ")).toContain(`--price <min> ${PRICE_HELP}`);
    const json = JSON.parse((await cli(["trade", "sell", "--help", "--output", "json"], "ws://127.0.0.1:1")).stdout) as {
      options: { flags: string; description: string }[];
    };
    expect(json.options.find((option) => option.flags === "--price <min>")?.description).toBe(PRICE_HELP);
  });

  test("[TSAF-008] --yes help says allow_real_with_yes set to false turns it off", async () => {
    for (const name of ["buy", "sell", "cancel", "update"]) {
      const result = await cli(["trade", name, "--help", "--output", "json"], "ws://127.0.0.1:1");
      const help = JSON.parse(result.stdout) as { options: { flags: string; description: string }[] };
      expect(help.options.find((option) => option.flags === "--yes")?.description, name).toBe(
        "Don't ask before a real-account trade. allow_real_with_yes set to false, or to a list without this account, turns this off.",
      );
    }
  });

  test("[TSAF-008] Help with an unreadable config file", async () => {
    const started = await servers();
    const plain = await trade(["sell", "--help", "--output", "table"], started);
    mkdirSync(join(started.configDir, "config.staging.json"));
    const unreadable = await trade(["sell", "--help", "--output", "table"], started);
    expect(unreadable.code).toBe(0);
    expect(unreadable.stdout).toBe(plain.stdout);
    expect(unreadable.stdout).toContain("max_stake");
    expect(unreadable.stdout.replace(/\s+/g, " ")).toContain(CHANGE_HELP);
    const configured = await servers();
    writeConfig(configured, { real_trading: true, max_stake: false });
    expect((await trade(["sell", "--help", "--output", "table"], configured)).stdout).toBe(plain.stdout);
    expect(started.gateway.requests).toHaveLength(0);
  });

  test("[TSAF-008] Group help stays short", async () => {
    const help = JSON.parse((await cli(["trade", "--help", "--output", "json"], "ws://127.0.0.1:1")).stdout) as {
      commands: { name: string; description: string }[];
    };
    const described = (name: string) => help.commands.find((command) => command.name.startsWith(name))?.description;
    expect(described("buy")).toBe("Buy a contract. Use --dry-run to see the price first.");
    expect(described("sell")).toBe("Sell a contract before it expires.");
    for (const name of ["buy", "sell", "cancel", "update"]) expect(described(name), name).not.toContain("max_stake");
  });

  test("[TRD-001] signed out exits 3 and sends no request", async () => {
    const started = await servers();
    const result = await trade(["sell", "123", "--output", "json"], started, { auth: { keychain: memoryKeychain() } });
    expect(result.code).toBe(3);
    expect(error(result.stderr).message).toBe("Not signed in. Run `deriv auth login`.");
    expect(started.gateway.requests).toHaveLength(0);
    expect(started.ws.requests).toHaveLength(0);
  });

  test("[TRD-001] a command that names no account trades on demo", async () => {
    const started = await servers();
    const result = await trade([...BUY, "--output", "json"], started);
    expect(result.code).toBe(0);
    expect(started.otpRequests().map((request) => request.path.split("/").at(-2))).toEqual(["DOT90000001"]);
    expect(Object.keys(JSON.parse(result.stdout) as object).slice(0, 2)).toEqual(["account_id", "account_type"]);
    expect(JSON.parse(result.stdout)).toMatchObject({ account_id: "DOT90000001", account_type: "demo" });
  });

  test("[TRD-001] an extra argument exits 2 and sends no request", async () => {
    const started = await servers();
    for (const argv of [
      ["sell", "123", "456"],
      ["cancel", "123", "456"],
      ["update", "123", "456", "--take-profit", "5"],
      ["watch", "123", "456"],
      [...BUY, "R_50"],
    ]) {
      const result = await trade([...argv, "--output", "json"], started);
      expect(result.code, argv.join(" ")).toBe(2);
      expect(error(result.stderr).message).toBe("Too many arguments.");
    }
    expect(started.gateway.requests).toHaveLength(0);
  });

  test("[TRD-001] REAL banner once in a terminal", async () => {
    const started = await servers({
      ws: stubWith({
        proposal_open_contract: (request, socket) =>
          socket.send(withReqId(fixture("proposal-open-contract-sold.json").replaceAll('"contract_id":250331908408', '"contract_id":123'), request)),
      }),
    });
    const result = await trade(["watch", "123", "--account", "ROT90000002", "--output", "json"], started, {
      auth: { terminal: { stdin: false, stderr: true } },
    });
    expect(result.code).toBe(0);
    expect(result.stderr.split("Using REAL account ROT90000002: real money.\n")).toHaveLength(2);
  });
});

describe("deriv trade buy", () => {
  test("[TRD-002] a demo buy sends the proposal then one buy with its id and ask_price, and prints the buy record", async () => {
    const started = await servers();
    const result = await trade([...BUY, "--output", "json"], started);
    expect(result.code).toBe(0);
    const [proposal, buy] = sentRequests(started.ws);
    expect(proposal).toEqual({
      proposal: 1,
      underlying_symbol: "R_100",
      contract_type: "CALL",
      duration: 5,
      duration_unit: "t",
      amount: 10,
      basis: "stake",
      currency: "USD",
      req_id: 1,
    });
    expect(buy).toMatchObject({ buy: "8f764dfd-f06d-4d86-9e72-c2f6aa89f93d", req_id: 2 });
    expect(started.ws.requests[1]).toContain('"price":10.00');
    expect(started.ws.requests).toHaveLength(2);
    expect(result.stdout).toContain('"buy_price": 10.00');
    expect(result.stdout).toContain('"payout": 19.50');
    expect(JSON.parse(result.stdout)).toMatchObject({
      account_id: "DOT90000001",
      account_type: "demo",
      contract_id: 250331908408,
      transaction_id: 498765432101,
      start_time: 1793619442,
    });
    expect(JSON.parse(result.stdout)).toHaveProperty("longcode");
  });

  test("[TRD-002] deriv quote and deriv trade buy send the same contract fields", async () => {
    const publicStub = await startStub(replyWith("proposal.json"));
    try {
      const args = ["R_100", "--type", "CALL", "--amount", "10", "--duration", "5t", "--barrier", "+0.1", "--output", "json"];
      expect((await cli(["quote", ...args], publicStub.url)).code).toBe(0);
      const started = await servers();
      expect((await trade(["buy", ...args], started)).code).toBe(0);
      const quoted = JSON.parse(publicStub.requests[0] ?? "{}") as Record<string, unknown>;
      expect(sentRequests(started.ws)[0]).toEqual(quoted);
    } finally {
      await publicStub.close();
    }
  });

  test("[TRD-002] [QTE-001] sends --type in upper case", async () => {
    const started = await servers();
    const result = await trade(["buy", "R_100", "--type", "multup", "--amount", "10", "--multiplier", "100", "--output", "json"], started);
    expect(result.code).toBe(0);
    expect(sentRequests(started.ws)[0]).toMatchObject({ contract_type: "MULTUP" });
    const publicStub = await startStub(replyWith("proposal.json"));
    try {
      const quoted = await cli(["quote", "R_100", "--type", "call", "--duration", "5t", "--amount", "10", "--output", "json"], publicStub.url);
      expect(quoted.code).toBe(0);
      expect(JSON.parse(publicStub.requests[0] ?? "{}")).toMatchObject({ contract_type: "CALL" });
    } finally {
      await publicStub.close();
    }
  });

  test("[TRD-002] buy has no --currency option", async () => {
    const started = await servers();
    const result = await trade([...BUY, "--currency", "EUR", "--output", "json"], started);
    expect(result.code).toBe(2);
    expect(error(result.stderr).message).toBe("Unknown option.");
    expect(started.gateway.requests).toHaveLength(0);
  });

  test("[TRD-002] one OTP request and one connection carry the proposal and the buy", async () => {
    const started = await servers();
    await trade([...BUY, "--output", "json"], started);
    expect(started.otpRequests()).toHaveLength(1);
    expect(started.ws.connections).toBe(1);
    expect(keysOf(started.ws)).toEqual(["proposal", "buy"]);
    await vi.waitFor(() => expect(started.ws.closed).toBe(1));
  });

  test("[TRD-002] Multipliers with take profit, stop loss and deal cancellation", async () => {
    const started = await servers();
    const result = await trade(
      [
        "buy",
        "R_100",
        "--type",
        "MULTUP",
        "--amount",
        "10",
        "--multiplier",
        "100",
        "--take-profit",
        "5",
        "--stop-loss",
        "3.50",
        "--deal-cancellation",
        "60m",
        "--output",
        "json",
      ],
      started,
    );
    expect(result.code).toBe(0);
    const proposal = started.ws.requests[0] ?? "";
    expect(proposal).toContain('"multiplier":100');
    expect(proposal).toContain('"limit_order":{"take_profit":5,"stop_loss":3.50}');
    expect(proposal).toContain('"cancellation":"60m"');
    expect(proposal).not.toContain("duration");
  });

  test("[TRD-002] Accumulators send the growth rate as typed", async () => {
    const started = await servers();
    const result = await trade(
      ["buy", "R_100", "--type", "ACCU", "--amount", "10", "--growth-rate", "0.01", "--take-profit", "2.50", "--output", "json"],
      started,
    );
    expect(result.code).toBe(0);
    expect(started.ws.requests[0]).toContain('"growth_rate":0.01');
    expect(started.ws.requests[0]).toContain('"limit_order":{"take_profit":2.50}');
  });

  test("[TRD-002] an account with no currency exits 1 before the proposal", async () => {
    const started = await servers({ accounts: [{ account_id: "DOT90000001", account_type: "demo", status: "active" }] });
    const result = await trade([...BUY, "--output", "json"], started);
    expect(result.code).toBe(1);
    expect(error(result.stderr).message).toBe("The Deriv API sent a reply that the CLI can't read.");
    expect(started.ws.requests).toHaveLength(0);
  });
});

describe("a user with no Options accounts", () => {
  test("[ACCT-011] trade buy exits 1 with the no-accounts message and requests no one-time URL", async () => {
    const started = await servers({
      route: (request, response) => {
        if (request.method !== "GET" || request.path !== "/trading/v1/options/accounts") return false;
        response.writeHead(404, { "Content-Type": "text/plain" }).end("Not Found");
        return true;
      },
    });
    const result = await trade([...BUY, "--output", "json"], started);
    expect(result.code).toBe(1);
    expect(error(result.stderr).message).toBe("This Deriv user has no Options accounts yet. Create one with `deriv accounts create --type demo`.");
    expect(started.otpRequests()).toHaveLength(0);
    expect(tradeRequests(started.ws)).toEqual([]);
  });
});

describe("deriv trade buy option checks", () => {
  const cases: [string, string[], string][] = [
    ["Multipliers without a multiplier", ["--type", "MULTUP", "--amount", "10"], "--multiplier"],
    ["MULTDOWN in lower case without a multiplier", ["--type", "multdown", "--amount", "10"], "--multiplier"],
    ["Accumulators without a growth rate", ["--type", "ACCU", "--amount", "10"], "--growth-rate"],
    ["Rise/fall without a duration", ["--type", "CALL", "--amount", "10"], "--duration"],
    [
      "Deal cancellation on rise/fall",
      ["--type", "CALL", "--amount", "10", "--duration", "5t", "--deal-cancellation", "5m"],
      "--deal-cancellation works with Multipliers only",
    ],
    [
      "Deal cancellation on Accumulators",
      ["--type", "ACCU", "--amount", "10", "--growth-rate", "0.01", "--deal-cancellation", "5m"],
      "--deal-cancellation works with Multipliers only",
    ],
    ["Bad amount", ["--type", "CALL", "--amount", "1e3", "--duration", "5t"], "Invalid value for --amount <amount>."],
    [
      "Bad take profit",
      ["--type", "MULTUP", "--amount", "10", "--multiplier", "100", "--take-profit", "-5"],
      "Invalid value for --take-profit <amount>.",
    ],
    ["Bad stop loss", ["--type", "MULTUP", "--amount", "10", "--multiplier", "100", "--stop-loss", "05"], "Invalid value for --stop-loss <amount>."],
    ["Bad growth rate", ["--type", "ACCU", "--amount", "10", "--growth-rate", "1e-2"], "Invalid value for --growth-rate <rate>."],
    ["Bad multiplier", ["--type", "MULTUP", "--amount", "10", "--multiplier", "x100"], "Invalid value for --multiplier <multiplier>."],
    ["Bad duration", ["--type", "CALL", "--amount", "10", "--duration", "5w"], "Invalid value for --duration <duration>."],
    [
      "Bad deal cancellation",
      ["--type", "MULTUP", "--amount", "10", "--multiplier", "100", "--deal-cancellation", "7m"],
      "Invalid value for --deal-cancellation",
    ],
  ];

  for (const [name, args, expected] of cases) {
    test(`[TRD-003] ${name} exits 2 before any request`, async () => {
      const started = await servers();
      const result = await trade(["buy", "R_100", ...args, "--output", "json"], started);
      expect(result.code).toBe(2);
      expect(error(result.stderr).message).toContain(expected);
      expect(started.gateway.requests).toHaveLength(0);
      expect(started.ws.requests).toHaveLength(0);
      for (const value of ["1e3", "-5", "05", "1e-2", "x100", "5w", "7m"]) {
        if (args.includes(value)) expect(result.stderr).not.toContain(value);
      }
    });
  }

  test("[TRD-003] the amount hint is kept and the value isn't echoed", async () => {
    const started = await servers();
    const result = await trade(["buy", "R_100", "--type", "CALL", "--amount", "1e3", "--duration", "5t", "--output", "table"], started);
    expect(result.stderr).toMatch(/^Error: Invalid value for --amount <amount>\. Enter a number such as 10 or 10\.50/);
    expect(result.stderr).not.toContain("1e3");
  });

  test("[TRD-003] Take profit on a type that has none passes the checks", async () => {
    for (const [args, limitOrder] of [
      [["--type", "CALL", "--duration", "5t", "--take-profit", "5"], '"limit_order":{"take_profit":5}'],
      [["--type", "PUT", "--duration", "5t", "--stop-loss", "5"], '"limit_order":{"stop_loss":5}'],
    ] as const) {
      const started = await servers();
      const result = await trade(["buy", "R_100", "--amount", "10", ...args, "--output", "json"], started);
      expect(result.code, args.join(" ")).toBe(0);
      expect(keysOf(started.ws)[0], args.join(" ")).toBe("proposal");
      expect(started.ws.requests[0], args.join(" ")).toContain(limitOrder);
      expect(result.stderr).not.toContain("works with Multipliers and Accumulators only");
    }
  });

  test("[STK-003] --basis payout is refused before any request while --basis stake succeeds", async () => {
    const started = await servers();
    const refused = await trade([...BUY, "--basis", "payout", "--output", "json"], started);
    expect(refused.code).toBe(2);
    expect(error(refused.stderr).message).toContain("--basis");
    expect(error(refused.stderr).message).toContain("Allowed choices are stake.");
    expect(started.gateway.requests).toHaveLength(0);
    expect(started.ws.requests).toHaveLength(0);

    const accepted = await trade([...BUY, "--basis", "stake", "--output", "json"], started);
    expect(accepted.code).toBe(0);
    expect(JSON.parse(started.ws.requests[0] ?? "null")).toMatchObject({ basis: "stake" });
  });
});

describe("deriv trade buy take profit and stop loss on any contract type", () => {
  const TURBOS = ["buy", "R_100", "--type", "TURBOSLONG", "--amount", "1", "--duration", "5m", "--barrier", "-17.93"];

  test("[TRD-026] Turbos with a take profit", async () => {
    const started = await servers();
    const result = await trade([...TURBOS, "--take-profit", "5", "--dry-run", "--output", "json"], started);
    expect(result.code).toBe(0);
    const proposal = started.ws.requests[0] ?? "";
    expect(proposal).toContain('"contract_type":"TURBOSLONG"');
    expect(proposal).toContain('"limit_order":{"take_profit":5}');
    expect(keysOf(started.ws)).toEqual(["proposal"]);
    expect(tradeRequests(started.ws)).toHaveLength(0);
  });

  test("[TRD-026] Stop loss with the digits typed", async () => {
    const started = await servers();
    await trade([...TURBOS, "--stop-loss", "3.50", "--output", "json"], started);
    expect(started.ws.requests[0]).toContain('"limit_order":{"stop_loss":3.50}');
  });

  test("[TRD-026] The API refuses the limit", async () => {
    const message = "take_profit is not a valid input for contract type CALL.";
    const started = await servers({ ws: stubWith({ proposal: apiError("InvalidInput", message) }) });
    const result = await trade([...BUY, "--take-profit", "5", "--output", "json"], started);
    expect(result.code).toBe(1);
    expect(error(result.stderr)).toMatchObject({ code: "api_error", apiCode: "InvalidInput", message });
    expect(result.stdout).toBe("");
    expect(tradeRequests(started.ws)).toHaveLength(0);
  });

  test("[TRD-027] Buy help names no contract types for take profit and stop loss", async () => {
    const help = JSON.parse((await cli(["trade", "buy", "--help", "--output", "json"], "ws://127.0.0.1:1")).stdout) as {
      options: { flags: string; description: string }[];
    };
    expect(help.options).toContainEqual(expect.objectContaining({ flags: "--take-profit <amount>", description: "Take profit amount." }));
    expect(help.options).toContainEqual(expect.objectContaining({ flags: "--stop-loss <amount>", description: "Stop loss amount." }));
  });
});

describe("deriv trade buy --dry-run", () => {
  test("[TRD-004] Dry run on demo", async () => {
    const started = await servers();
    const result = await trade([...BUY, "--dry-run", "--output", "json"], started);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('"ask_price": 10.00');
    expect(result.stdout).toContain('"payout": 19.55');
    expect(JSON.parse(result.stdout)).toMatchObject({ account_id: "DOT90000001", account_type: "demo" });
    expect(JSON.parse(result.stdout)).toHaveProperty("longcode");
    expect(keysOf(started.ws)).toEqual(["proposal"]);
  });

  test("[TRD-004] Dry run on real with the default settings, no terminal and --yes", async () => {
    const started = await servers();
    for (const extra of [[], ["--yes"]]) {
      const result = await trade([...BUY, "--dry-run", "--account", "ROT90000002", ...extra, "--output", "json"], started);
      expect(result.code, extra.join(" ")).toBe(0);
      expect(JSON.parse(result.stdout)).toMatchObject({ account_id: "ROT90000002", account_type: "real" });
      expect(result.stderr, extra.join(" ")).toBe(dryRunNote("real-money trading is turned off for ROT90000002"));
    }
    expect(tradeRequests(started.ws)).toHaveLength(0);
  });

  test("[TRD-004] Dry run on real in a terminal asks nothing and notes an unreadable config file", async () => {
    const started = await servers();
    writeConfig(started, "not json");
    const result = await trade([...BUY, "--dry-run", "--account", "ROT90000002", "--output", "json"], started, {
      auth: { terminal: { stdin: true, stderr: true } },
    });
    expect(result.code).toBe(0);
    expect(result.stderr).toContain("Note: without --dry-run, this buy would be refused: the config file ");
    expect(tradeRequests(started.ws)).toHaveLength(0);
  });

  test("[TRD-004] Dry run on demo with an unreadable config file", async () => {
    const started = await servers();
    writeConfig(started, "not json");
    const result = await trade([...BUY, "--dry-run", "--account", "DOT90000001", "--output", "json"], started);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ account_id: "DOT90000001", ask_price: 10 });
    expect(result.stderr).toBe("");
  });
});

describe("[TSAF-006] a refusal in a table", () => {
  test("[TSAF-006] a refused real-account buy ends with the deriv config list sentence and no deriv --help line", async () => {
    const started = await servers();
    const result = await trade([...BUY, "--account", "ROT90000002", "--output", "table"], started);
    expect(result.code).toBe(2);
    expect(result.stderr.startsWith("Error: ")).toBe(true);
    expect(result.stderr.endsWith("Run `deriv config list` to see all your settings.\n")).toBe(true);
    expect(result.stderr).not.toContain("deriv --help");
    expect(tradeRequests(started.ws)).toHaveLength(0);
  });

  test("[TSAF-006] other usage errors keep the deriv --help line", async () => {
    const started = await servers();
    const result = await trade(["buy", "R_100", "--nope", "--output", "table"], started);
    expect(result.code).toBe(2);
    expect(result.stderr.endsWith("\nRun `deriv --help` to see the commands and options.\n")).toBe(true);
  });
});

describe("the real-account dry-run note", () => {
  const ON = { real_trading: true, allow_real_with_yes: true };
  const REAL_DRY_RUN = [...BUY, "--dry-run", "--account", "ROT90000002"];
  const priced = (askPrice: string) =>
    servers({
      ws: stubWith({
        proposal: (request, socket) =>
          socket.send(withReqId(fixture("proposal.json").replace('"ask_price":10.00', `"ask_price":${askPrice}`), request)),
      }),
    });

  test("[TSAF-007] Above the limit", async () => {
    const started = await priced("600.00");
    writeConfig(started, ON);
    for (const format of ["json", "ndjson", "table"]) {
      const result = await trade([...REAL_DRY_RUN, "--yes", "--output", format], started);
      expect(result.code, format).toBe(0);
      expect(result.stdout, format).toContain("600.00");
      expect(result.stderr, format).toBe(dryRunNote("the price 600.00 USD is above your stake limit of 500.00 USD"));
    }
    expect(keysOf(started.ws)).toEqual(["proposal", "proposal", "proposal"]);
  });

  test("[TSAF-007] Real-money trading off: the same stdout record as with the settings on", async () => {
    const started = await servers();
    const off = await trade([...REAL_DRY_RUN, "--output", "json"], started);
    expect(off.code).toBe(0);
    expect(off.stderr).toBe(dryRunNote("real-money trading is turned off for ROT90000002"));
    writeConfig(started, ON);
    const on = await trade([...REAL_DRY_RUN, "--yes", "--output", "json"], started);
    expect(on).toMatchObject({ code: 0, stderr: "" });
    expect(off.stdout).toBe(on.stdout);
    expect(tradeRequests(started.ws)).toHaveLength(0);
  });

  test("[TSAF-007] Unreadable config file", async () => {
    const started = await servers();
    const path = writeConfig(started, "not json");
    const result = await trade([...REAL_DRY_RUN, "--output", "json"], started);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ account_id: "ROT90000002" });
    expect(result.stderr).toBe(dryRunNote(`the config file ${path} isn't valid JSON (look for a missing comma or quote)`));
    expect(keysOf(started.ws)).toEqual(["proposal"]);
  });

  test("[TSAF-007] Would go ahead: no note", async () => {
    const started = await servers();
    writeConfig(started, ON);
    const result = await trade([...REAL_DRY_RUN, "--yes", "--output", "json"], started);
    expect(result).toMatchObject({ code: 0, stderr: "" });
    expect(keysOf(started.ws)).toEqual(["proposal"]);
  });

  test("[TSAF-007] An ask_price that isn't a number: no stake note", async () => {
    const started = await priced('"600.00"');
    writeConfig(started, ON);
    const result = await trade([...REAL_DRY_RUN, "--yes", "--output", "json"], started);
    expect(result).toMatchObject({ code: 0, stderr: "" });
    expect(keysOf(started.ws)).toEqual(["proposal"]);
  });
});

describe("deriv trade sell", () => {
  test("[TRD-005] Sell at market price", async () => {
    const started = await servers();
    const result = await trade(["sell", CONTRACT, "--output", "json"], started);
    expect(result.code).toBe(0);
    expect(started.ws.requests).toEqual([`{"sell":${CONTRACT},"price":0,"req_id":1}`]);
    expect(result.stdout).toContain('"sold_for": 9.50');
    expect(JSON.parse(result.stdout)).toMatchObject({ account_id: "DOT90000001", transaction_id: 498765432202 });
  });

  test("[TRD-005] Minimum price", async () => {
    const started = await servers();
    const result = await trade(["sell", CONTRACT, "--price", "9.50", "--output", "json"], started);
    expect(result.code).toBe(0);
    expect(started.ws.requests[0]).toBe(`{"sell":${CONTRACT},"price":9.50,"req_id":1}`);
  });

  test("[TRD-005] keeps every digit of a long contract ID", async () => {
    const started = await servers({
      ws: stubWith({
        sell: (request, socket) =>
          socket.send(withReqId(fixture("sell.json").replace('"contract_id":250331908408', '"contract_id":12345678901234567890'), request)),
      }),
    });
    const result = await trade(["sell", "12345678901234567890", "--output", "json"], started);
    expect(result.code).toBe(0);
    expect(started.ws.requests[0]).toContain('"sell":12345678901234567890');
  });

  test("[TRD-005] Bad contract ID", async () => {
    const started = await servers();
    for (const id of ["abc", "0", "-1", "1e3", "01", "1.5"]) {
      const result = await trade(["sell", id, "--output", "json"], started);
      expect(result.code, id).toBe(2);
      expect(error(result.stderr).message, id).toMatch(/^Invalid value for contract_id\. Enter/);
    }
    for (const argv of [
      ["cancel", "abc"],
      ["update", "abc", "--take-profit", "5"],
      ["watch", "abc"],
    ]) {
      const result = await trade([...argv, "--output", "json"], started);
      expect(result.code, argv[0]).toBe(2);
      expect(error(result.stderr).message, argv[0]).toMatch(/^Invalid value for contract_id\./);
    }
    const badPrice = await trade(["sell", CONTRACT, "--price", "-1", "--output", "json"], started);
    expect(badPrice.code).toBe(2);
    expect(started.gateway.requests).toHaveLength(0);
  });
});

describe("deriv trade cancel", () => {
  test("[TRD-006] Cancel during deal cancellation", async () => {
    const started = await servers();
    const result = await trade(["cancel", CONTRACT, "--output", "json"], started);
    expect(result.code).toBe(0);
    expect(started.ws.requests).toEqual([`{"cancel":${CONTRACT},"req_id":1}`]);
    expect(result.stdout).toContain('"sold_for": 10.00');
    expect(JSON.parse(result.stdout)).toMatchObject({ account_id: "DOT90000001", transaction_id: 498765432303 });
  });

  test("[TRD-006] Contract without deal cancellation", async () => {
    const started = await servers({
      ws: stubWith({ cancel: apiError("DealCancellationNotBought", "This contract doesn't include deal cancellation.") }),
    });
    const result = await trade(["cancel", CONTRACT, "--output", "json"], started);
    expect(result.code).toBe(1);
    expect(error(result.stderr)).toMatchObject({
      code: "api_error",
      apiCode: "DealCancellationNotBought",
      message: "This contract doesn't include deal cancellation.",
    });
    expect(result.stdout).toBe("");
  });
});

describe("deriv trade update", () => {
  test("[TRD-007] Set take profit", async () => {
    const started = await servers();
    const result = await trade(["update", CONTRACT, "--take-profit", "5", "--output", "json"], started);
    expect(result.code).toBe(0);
    expect(started.ws.requests).toEqual([`{"contract_update":1,"contract_id":${CONTRACT},"limit_order":{"take_profit":5},"req_id":1}`]);
    expect(Object.keys(JSON.parse(result.stdout) as object).slice(0, 3)).toEqual(["account_id", "account_type", "contract_id"]);
    expect(result.stdout).toContain('"order_amount": 5.00');
    expect(JSON.parse(result.stdout)).toHaveProperty("take_profit");
    expect(JSON.parse(result.stdout)).toHaveProperty("stop_loss");
  });

  test("[TRD-007] Remove stop loss", async () => {
    const started = await servers();
    const result = await trade(["update", CONTRACT, "--no-stop-loss", "--output", "json"], started);
    expect(result.code).toBe(0);
    expect(started.ws.requests[0]).toContain('"limit_order":{"stop_loss":null}');
  });

  test("[TRD-007] sets one and removes the other with the digits typed", async () => {
    const started = await servers();
    await trade(["update", CONTRACT, "--stop-loss", "3.50", "--no-take-profit", "--output", "json"], started);
    expect(started.ws.requests[0]).toContain('"limit_order":{"take_profit":null,"stop_loss":3.50}');
  });

  test("[TRD-007] No change given", async () => {
    const started = await servers();
    const result = await trade(["update", CONTRACT, "--output", "json"], started);
    expect(result.code).toBe(2);
    expect(error(result.stderr).message).toBe("Give --take-profit, --stop-loss, --no-take-profit or --no-stop-loss.");
    expect(started.gateway.requests).toHaveLength(0);
  });

  test("[TRD-007] Conflicting options", async () => {
    const started = await servers();
    for (const args of [
      ["--take-profit", "5", "--no-take-profit"],
      ["--no-take-profit", "--take-profit", "5"],
      ["--stop-loss", "5", "--no-stop-loss"],
    ]) {
      const result = await trade(["update", CONTRACT, ...args, "--output", "json"], started);
      expect(result.code, args.join(" ")).toBe(2);
      expect(error(result.stderr).message).toMatch(/^Give --(take-profit|stop-loss) or --no-(take-profit|stop-loss), not both\.$/);
    }
    expect(started.gateway.requests).toHaveLength(0);
  });

  test("[TRD-007] a contract type with no limits gives the API's error", async () => {
    const started = await servers({ ws: stubWith({ contract_update: apiError("ContractUpdateFailure", "This contract has no limits to update.") }) });
    const result = await trade(["update", CONTRACT, "--take-profit", "5", "--output", "json"], started);
    expect(result.code).toBe(1);
    expect(error(result.stderr)).toMatchObject({ code: "api_error", apiCode: "ContractUpdateFailure" });
  });
});

describe("deriv trade update --history", () => {
  test("[TRD-008] History on a real account with the default settings", async () => {
    const started = await servers();
    const result = await trade(["update", CONTRACT, "--history", "--account", "ROT90000002", "--output", "json"], started);
    expect(result.code).toBe(0);
    expect(started.ws.requests).toEqual([`{"contract_update_history":1,"contract_id":${CONTRACT},"req_id":1}`]);
    const records = JSON.parse(result.stdout) as Record<string, unknown>[];
    expect(records).toHaveLength(2);
    expect(records.map((record) => [record.account_id, record.order_type])).toEqual([
      ["ROT90000002", "take_profit"],
      ["ROT90000002", "stop_loss"],
    ]);
    expect(result.stdout).toContain('"order_amount": -3.50');
  });

  test("[TRD-008] History on the demo account", async () => {
    const started = await servers();
    const result = await trade(["update", CONTRACT, "--history", "--output", "json"], started);
    expect(result.code).toBe(0);
    expect(started.ws.requests).toEqual([`{"contract_update_history":1,"contract_id":${CONTRACT},"req_id":1}`]);
    const records = JSON.parse(result.stdout) as Record<string, unknown>[];
    expect(records.map((record) => [record.account_id, record.account_type, record.order_type])).toEqual([
      ["DOT90000001", "demo", "take_profit"],
      ["DOT90000001", "demo", "stop_loss"],
    ]);
    expect(result.stderr).toBe("");
  });

  test("[TRD-008] History with a limit option", async () => {
    const started = await servers();
    for (const option of [["--take-profit", "5"], ["--no-stop-loss"]]) {
      const result = await trade(["update", CONTRACT, "--history", ...option, "--output", "json"], started);
      expect(result.code).toBe(2);
    }
    expect(started.gateway.requests).toHaveLength(0);
  });
});

describe("deriv trade watch", () => {
  test("[WSL-002] [WSL-004] [TRD-010] preserves contract updates when the hour-old socket closes", async () => {
    const ws = stubLifecycle((request, socket) => {
      if ("proposal_open_contract" in request) socket.reply(withReqId(fixture("proposal-open-contract.json"), request));
    });
    const gateway = stubLifecycleGateway();
    try {
      const run = startCli(["trade", "watch", CONTRACT, "--output", "ndjson"], gateway.url, gateway.options);
      await ws.waitFor(() => expect(run.stdout()).toContain('"bid_price":10.20'));
      const earlier = run.stdout();
      await ws.advance(HOUR_MS);
      expect(run.stderr()).toBe("");
      ws.socket().close();
      expect(await run.done).toBe(1);
      expect(error(run.stderr()).message).toBe(LIFETIME_MESSAGE);
      for (const secret of [OTP, STORED_TOKEN, gateway.url]) expect(run.stderr()).not.toContain(secret);
      expect(run.stdout()).toBe(earlier);
      expect(run.stdout().trimEnd().split("\n")).toHaveLength(1);
      expect(gateway.otpRequests()).toHaveLength(1);
      expect(ws.sockets).toHaveLength(1);
      expect(run.interruptHandlers()).toBe(0);
    } finally {
      ws.restore();
    }
  });

  const openThenSold: StubHandler = (request, socket) => {
    const open = withReqId(fixture("proposal-open-contract.json"), request).replace(/}$/, ',"subscription":{"id":"sub-7"}}');
    const sold = withReqId(fixture("proposal-open-contract-sold.json"), request).replace(/}$/, ',"subscription":{"id":"sub-7"}}');
    if ("forget" in request) return;
    socket.send(open);
    setTimeout(() => socket.send(open), 5);
    setTimeout(() => socket.send(sold), 10);
  };

  test("[TRD-009] Watch until sold", async () => {
    const started = await servers({ ws: openThenSold });
    const result = await trade(["watch", CONTRACT, "--output", "ndjson"], started);
    expect(result.code).toBe(0);
    const lines = result.stdout.trimEnd().split("\n");
    expect(lines).toHaveLength(3);
    for (const line of lines) expect(line.startsWith('{"account_id":"DOT90000001","account_type":"demo"')).toBe(true);
    expect(lines[0]).toContain('"bid_price":10.20');
    expect(lines[2]).toContain('"is_sold":1');
    expect(sentRequests(started.ws)[0]).toEqual({ proposal_open_contract: 1, contract_id: 250331908408, subscribe: 1, req_id: 1 });
  });

  test("[TRD-009] ends on a status other than open", async () => {
    const started = await servers({
      ws: (request, socket) => socket.send(withReqId(fixture("proposal-open-contract.json"), request).replace('"status":"open"', '"status":"won"')),
    });
    const result = await trade(["watch", CONTRACT, "--output", "ndjson"], started);
    expect(result.code).toBe(0);
    expect(result.stdout.trimEnd().split("\n")).toHaveLength(1);
  });

  test("[TRD-009] A contract the API doesn't return", async () => {
    const started = await servers({ ws: NO_CONTRACT });
    const result = await trade(["watch", CONTRACT, "--output", "ndjson"], started);
    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    expect(error(result.stderr).message).toBe(`The Deriv API has no contract ${CONTRACT} on account DOT90000001.`);
  });

  test("[TRD-009] Ctrl+C sends forget with the subscription ID and exits 0", async () => {
    const started = await servers({
      ws: (request, socket) => {
        if ("forget" in request) return void socket.send(JSON.stringify({ forget: 1, req_id: request.req_id }));
        socket.send(withReqId(fixture("proposal-open-contract.json"), request).replace(/}$/, ',"subscription":{"id":"sub-7"}}'));
      },
    });
    const run = startTrade(["watch", CONTRACT, "--account", "ROT90000002", "--output", "ndjson"], started);
    await vi.waitFor(() => expect(run.stdout()).toContain("bid_price"));
    run.interrupt();
    expect(await run.done).toBe(0);
    await vi.waitFor(() => expect(sentRequests(started.ws).find((request) => "forget" in request)).toMatchObject({ forget: "sub-7" }));
  });

  const tables = (stdout: string) =>
    stdout
      .trimEnd()
      .split("\n\n")
      .map((table) => table.split("\n").map((line) => line.split(/ +/)));

  const openRows = [
    ["account_id", "DOT90000001"],
    ["account_type", "demo"],
    ["contract_id", CONTRACT],
    ["status", "open"],
    ["currency", "USD"],
    ["buy_price", "10.00"],
    ["bid_price", "10.20"],
    ["profit", "0.20"],
    ["profit_percentage", "2.00"],
    ["current_spot", "8424.10"],
    ["current_spot_time", "1762430400"],
    ["is_valid_to_sell", "1"],
  ];

  const soldRows = [
    ["account_id", "DOT90000001"],
    ["account_type", "demo"],
    ["contract_id", CONTRACT],
    ["status", "sold"],
    ["currency", "USD"],
    ["buy_price", "10.00"],
    ["bid_price", "19.50"],
    ["profit", "9.50"],
    ["profit_percentage", "95.00"],
    ["current_spot", "8430.00"],
    ["current_spot_time", "1762430400"],
    ["is_valid_to_sell", "0"],
    ["sell_price", "19.50"],
  ];

  test("[TRD-013] Watch in a table shows the account fields first and only the watch fields", async () => {
    const started = await servers({ ws: openThenSold });
    const result = await trade(["watch", CONTRACT, "--output", "table"], started);
    expect(result.code).toBe(0);
    const [first, second] = tables(result.stdout);
    expect(first).toEqual(openRows);
    expect(second).toEqual(openRows);
    const keys = [...(first ?? []), ...(second ?? [])].map(([key]) => key);
    for (const name of ["longcode", "sell_price"]) expect(keys).not.toContain(name);
  });

  test("[TRD-013] The closing update shows sell_price as its last row", async () => {
    const started = await servers({ ws: openThenSold });
    const result = await trade(["watch", CONTRACT, "--output", "table"], started);
    expect(tables(result.stdout)[2]).toEqual(soldRows);
  });

  test("[TRD-013] leaves out a field the update doesn't have", async () => {
    const started = await servers({
      ws: (request, socket) => socket.send(withReqId(fixture("proposal-open-contract-sold.json"), request).replace(',"profit_percentage":95.00', "")),
    });
    const result = await trade(["watch", CONTRACT, "--output", "table"], started);
    expect(result.code).toBe(0);
    const [table] = tables(result.stdout);
    expect(table?.map(([key]) => key)).not.toContain("profit_percentage");
    expect(table).toHaveLength(12);
  });

  test("[TRD-013] leaves out a field the API sends as null", async () => {
    const started = await servers({
      ws: (request, socket) =>
        socket.send(
          withReqId(fixture("proposal-open-contract-sold.json"), request).replace(
            '"is_valid_to_sell":0',
            '"is_valid_to_sell":0,"validation_error":null',
          ),
        ),
    });
    const result = await trade(["watch", CONTRACT, "--output", "table"], started);
    expect(result.code).toBe(0);
    const [table] = tables(result.stdout);
    expect(table?.map(([key]) => key)).not.toContain("validation_error");
    expect(table).toHaveLength(13);
  });

  test("[TRD-013] A contract that can't be sold shows validation_error after is_valid_to_sell", async () => {
    const reason = "Resale of this contract is not offered.";
    const started = await servers({
      ws: (request, socket) =>
        socket.send(
          withReqId(fixture("proposal-open-contract-sold.json"), request).replace(
            '"is_valid_to_sell":0',
            `"is_valid_to_sell":0,"validation_error":"${reason}"`,
          ),
        ),
    });
    const result = await trade(["watch", CONTRACT, "--output", "table"], started);
    expect(result.code).toBe(0);
    const lines = result.stdout.trimEnd().split("\n");
    const index = lines.findIndex((line) => line.startsWith("is_valid_to_sell "));
    expect(lines[index]?.split(/ +/)).toEqual(["is_valid_to_sell", "0"]);
    expect(lines[index + 1]?.replace(/^validation_error +/, "")).toBe(reason);
    expect(lines[index + 1]?.startsWith("validation_error ")).toBe(true);
    expect(lines[index + 2]?.split(/ +/)).toEqual(["sell_price", "19.50"]);
  });

  const limitOrder = ["limit_order", '{"stop_out":{"display_name":"Stop out","order_amount":-10.00,"value":"8400.10"}}'] as const;
  const levels: (readonly [string, string])[] = [
    ["entry_spot", '"8420.50"'],
    ["barrier", '"8421.00"'],
    ["high_barrier", '"8430.00"'],
    ["low_barrier", '"8410.00"'],
    ["current_spot_high_barrier", '"8431.25"'],
    ["current_spot_low_barrier", '"8409.75"'],
    ["growth_rate", "0.03"],
    ["tick_count", "5"],
    ["tick_passed", "2"],
    limitOrder,
    ["cancellation", '{"ask_price":0.45,"date_expiry":1762430700}'],
    ["exit_spot", '"8430.00"'],
    ["exit_spot_time", "1762430410"],
    ["sell_time", "1762430411"],
  ];
  const shown = levels.map(([key, value]) => [key, value.startsWith('"') ? value.slice(1, -1) : value]);
  const withFields = (text: string, fields: string) => text.replace('"is_valid_to_sell"', `${fields},"is_valid_to_sell"`);
  const json = (rows: (readonly [string, string])[]) => rows.map(([key, value]) => `"${key}":${value}`).join(",");

  test("[TWF-001] Watch in a table shows the entry, barrier, limit, cancellation and exit fields after current_spot_time", async () => {
    const started = await servers({
      ws: (request, socket) => socket.send(withFields(withReqId(fixture("proposal-open-contract-sold.json"), request), json(levels))),
    });
    const result = await trade(["watch", CONTRACT, "--output", "table"], started);
    expect(result.code).toBe(0);
    const [table] = tables(result.stdout);
    expect(table?.map((row) => [row[0], row.slice(1).join(" ")])).toEqual([...soldRows.slice(0, 11), ...shown, ...soldRows.slice(11)]);
  });

  test("[TWF-002] A Multipliers update shows limit_order and leaves out null and missing fields", async () => {
    const started = await servers({
      ws: (request, socket) =>
        socket.send(withFields(withReqId(fixture("proposal-open-contract-sold.json"), request), `${json([limitOrder])},"cancellation":null`)),
    });
    const result = await trade(["watch", CONTRACT, "--output", "table"], started);
    expect(result.code).toBe(0);
    const [table] = tables(result.stdout);
    const keys = table?.map(([key]) => key);
    expect(keys).toEqual([...soldRows.slice(0, 11).map(([key]) => key), "limit_order", ...soldRows.slice(11).map(([key]) => key)]);
  });

  test("[TWF-003] NDJSON keeps the new fields and the full record", async () => {
    const started = await servers({
      ws: (request, socket) => socket.send(withFields(withReqId(fixture("proposal-open-contract-sold.json"), request), json(levels))),
    });
    const result = await trade(["watch", CONTRACT, "--output", "ndjson"], started);
    expect(result.code).toBe(0);
    const [line = ""] = result.stdout.trimEnd().split("\n");
    expect(line.startsWith('{"account_id":"DOT90000001","account_type":"demo"')).toBe(true);
    expect(line).toContain('"entry_spot":"8420.50"');
    expect(line).toContain('"limit_order":{"stop_out":{"display_name":"Stop out","order_amount":-10.00,"value":"8400.10"}}');
    expect(line).toContain('"longcode"');
  });

  test("[CLO-005] redraws every update in a narrow terminal", async () => {
    const started = await servers({ ws: openThenSold });
    const result = await trade(["watch", CONTRACT, "--output", "table"], started, { isTTY: true, columns: 20 });
    expect(result.code).toBe(0);
    const esc = "\x1b";
    const parts = result.stdout.split(new RegExp(`${esc}\\[(\\d+)F${esc}\\[0J`));
    expect(parts).toHaveLength(5);
    for (const index of [1, 3]) {
      const lines = (parts[index - 1] ?? "").split("\n").slice(0, -1);
      const screenLines = lines.reduce((sum, line) => sum + Math.max(1, Math.ceil(line.length / 20)), 0);
      expect(screenLines).toBeGreaterThan(lines.length);
      expect(Number(parts[index])).toBe(screenLines);
    }
  });

  const more = (count: number) => `... ${count} more rows. Make the window taller, or use --output json.`;

  test("[CLO-005] watch in a terminal shorter than its table shows the rows that fit", async () => {
    const started = await servers({ ws: openThenSold });
    const result = await trade(["watch", CONTRACT, "--output", "table"], started, { isTTY: true, columns: 80, rows: 8 });
    expect(result.code).toBe(0);
    const updates = result.stdout.split("\x1b[7F\x1b[0J");
    expect(updates).toHaveLength(4);
    const shown = updates.map((update) => update.split("\n"));
    for (const update of shown.slice(0, 2)) {
      expect(update.slice(0, 7).map((line) => line.split(/ +/))).toEqual(openRows.slice(0, 7));
      expect(update.slice(7)).toEqual([more(5)]);
    }
    expect(shown[2]?.slice(0, 7).map((line) => line.split(/ +/))).toEqual(soldRows.slice(0, 7));
    expect(shown[2]?.slice(7)).toEqual([more(6)]);
  });

  test("[CLO-005] The stream ends after a cut table: the sold update ends with its sell_price row and a line break", async () => {
    const started = await servers({ ws: openThenSold });
    const result = await trade(["watch", CONTRACT, "--output", "table"], started, { isTTY: true, columns: 80, rows: 8 });
    expect(result.code).toBe(0);
    const last = result.stdout.split("\x1b[7F\x1b[0J").at(-1) ?? "";
    expect(last.endsWith("\n")).toBe(true);
    expect(
      last
        .trimEnd()
        .split("\n")
        .map((line) => line.split(/ +/)),
    ).toEqual(soldRows);
  });

  test("[CLS-012] watch with borders and color erases each cut update exactly and ends with the whole table", async () => {
    const started = await servers({ ws: openThenSold });
    const result = await trade(["watch", CONTRACT, "--output", "table"], started, { isTTY: true, columns: 80, rows: 8, styling: { env: {} } });
    expect(result.code).toBe(0);
    const updates = result.stdout.split("\x1b[6F\x1b[0J");
    expect(updates).toHaveLength(4);
    const lines = updates.map((update) => update.replace(new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g"), "").split("\n"));
    for (const [index, count] of [9, 9, 10].entries()) {
      const shown = lines[index] ?? [];
      expect(shown).toHaveLength(7);
      expect(shown[0]).toMatch(/^╭─+┬─+╮$/);
      expect(shown.slice(1, 6).map((line) => line[0])).toEqual(["│", "├", "│", "├", "│"]);
      expect(shown[6]).toBe(more(count));
    }
    const last = lines[3] ?? [];
    expect(last.at(-1)).toBe("");
    expect(last.at(-2)).toMatch(/^╰─+┴─+╯$/);
    expect(last.filter((line) => line.startsWith("│"))).toHaveLength(13);
  });

  test("[CLO-005] Ctrl+C ends watch's output with a line break in a short terminal", async () => {
    const started = await servers({
      ws: (request, socket) => {
        if ("forget" in request) return void socket.send(JSON.stringify({ forget: 1, req_id: request.req_id }));
        socket.send(withReqId(fixture("proposal-open-contract.json"), request).replace(/}$/, ',"subscription":{"id":"sub-7"}}'));
      },
    });
    const run = startTrade(["watch", CONTRACT, "--output", "table"], started, { isTTY: true, columns: 80, rows: 8 });
    await vi.waitFor(() => expect(run.stdout()).toContain(more(5)));
    run.interrupt();
    expect(await run.done).toBe(0);
    expect(run.stdout().endsWith("\n")).toBe(true);
  });

  test("[TRD-013] JSON keeps the full record", async () => {
    const started = await servers({ ws: openThenSold });
    const result = await trade(["watch", CONTRACT, "--output", "ndjson"], started);
    for (const line of result.stdout.trimEnd().split("\n")) {
      expect(line.startsWith('{"account_id":"DOT90000001","account_type":"demo"')).toBe(true);
      expect(line).toContain('"longcode"');
      expect(line).toContain('"buy_price"');
    }
  });
});

describe("one money-moving request, never retried", () => {
  test("[TRD-011] Timeout after the buy is sent", async () => {
    const started = await servers({ ws: stubWith({ buy: () => {} }), timeoutMs: 200 });
    const result = await trade([...BUY, "--output", "json"], started);
    expect(result.code).toBe(1);
    expect(error(result.stderr).message).toBe(`No reply from the Deriv API within 0.2 seconds. ${MAY_HAVE_GONE_THROUGH}`);
    expect(tradeRequests(started.ws)).toHaveLength(1);
    expect(result.stdout).toBe("");
  });

  test("[TRD-011] Connection closes after the sell is sent", async () => {
    const started = await servers({ ws: stubWith({ sell: (_request, socket) => socket.close() }) });
    const result = await trade(["sell", CONTRACT, "--output", "json"], started);
    expect(result.code).toBe(1);
    expect(error(result.stderr).message).toBe(`The connection to the Deriv API closed before a reply arrived. ${MAY_HAVE_GONE_THROUGH}`);
    expect(tradeRequests(started.ws)).toHaveLength(1);
  });

  test("[TRD-011] a connection that can't be opened says nothing was traded", async () => {
    const started = await servers({ otpUrl: (_id, type) => `ws://127.0.0.1:1/trading/v1/options/ws/${type}?otp=${OTP}` });
    const result = await trade(["sell", CONTRACT, "--output", "json"], started, { accountWsOrigin: "ws://127.0.0.1:1" });
    expect(result.code).toBe(1);
    expect(error(result.stderr).message).toMatch(/^Could not connect to the Deriv API/);
    expect(error(result.stderr).message).not.toContain("may have gone through");
  });

  test("[TRD-011] A connection that doesn't open in time says nothing was traded", async () => {
    const stalled = await startStalledServer("/trading/v1/options/ws/demo");
    try {
      const started = await servers({ otpUrl: (_id, type) => `${stalled.origin}/trading/v1/options/ws/${type}?otp=${OTP}`, timeoutMs: 200 });
      const result = await trade([...BUY, "--output", "json"], started, { accountWsOrigin: stalled.origin });
      expect(result.code).toBe(1);
      expect(error(result.stderr).message).toBe(`Could not connect to the Deriv API at ${new URL(stalled.url).host} within 0.2 seconds.`);
      expect(result.stderr).not.toContain("deriv portfolio");
      expect(stalled.connections).toBe(1);
    } finally {
      await stalled.close();
    }
  });

  test("[TRD-011] An unreadable reply after the trade went through", async () => {
    for (const [argv, name] of [
      [BUY, "buy"],
      [["sell", CONTRACT], "sell"],
    ] as const) {
      const started = await servers({ ws: stubWith({ [name]: (request, socket) => socket.send(withReqId(`{"${name}":"x"}`, request)) }) });
      const result = await trade([...argv, "--output", "json"], started);
      expect(result.code, name).toBe(1);
      expect(error(result.stderr).message, name).toBe(WENT_THROUGH_UNREADABLE);
      expect(result.stdout, name).toBe("");
      expect(
        tradeRequests(started.ws).filter((request) => name in request),
        name,
      ).toHaveLength(1);
    }
  });

  test("[TRD-011] No Ctrl+C handler while buying", async () => {
    const started = await servers({ ws: stubWith({ proposal: () => {} }), timeoutMs: 300 });
    const run = startTrade([...BUY, "--output", "json"], started);
    await vi.waitFor(() => expect(started.ws.requests).toHaveLength(1));
    expect(() => run.interrupt()).toThrow("No interrupt handler is registered.");
    expect(await run.done).toBe(1);
    expect(tradeRequests(started.ws)).toHaveLength(0);
  });

  test("[TRD-011] Ctrl+C after the trade is sent", async () => {
    for (const [argv, name] of [
      [BUY, "buy"],
      [["sell", CONTRACT], "sell"],
      [["cancel", CONTRACT], "cancel"],
      [["update", CONTRACT, "--take-profit", "5"], "contract_update"],
    ] as const) {
      const started = await servers({ ws: stubWith({ [name]: () => {} }), timeoutMs: 5_000 });
      const run = startTrade([...argv, "--output", "json"], started);
      await vi.waitFor(() => expect(tradeRequests(started.ws), name).toHaveLength(1));
      run.interrupt();
      expect(await run.done, name).toBe(1);
      expect(error(run.stderr()).message, name).toBe(`Stopped waiting for the Deriv API's reply. ${MAY_HAVE_GONE_THROUGH}`);
      expect(tradeRequests(started.ws), name).toHaveLength(1);
      expect(() => run.interrupt(), name).toThrow("No interrupt handler is registered.");
    }
  });

  test("[TRD-011] Ctrl+C before the trade is written", async () => {
    const stalled = await startStalledServer("/trading/v1/options/ws/demo");
    try {
      const started = await servers({ otpUrl: (_id, type) => `${stalled.origin}/trading/v1/options/ws/${type}?otp=${OTP}`, timeoutMs: 5_000 });
      const run = startTrade(["sell", CONTRACT, "--output", "json"], started, { accountWsOrigin: stalled.origin });
      await vi.waitFor(() => expect(stalled.connections).toBe(1));
      await vi.waitFor(() => run.interrupt());
      expect(await run.done).toBe(1);
      expect(error(run.stderr()).message).toBe("Cancelled. Nothing was traded.");
      expect(started.ws.requests).toEqual([]);
    } finally {
      await stalled.close();
    }
  });
});

describe("API errors", () => {
  test("[TRD-010] Insufficient balance", async () => {
    const started = await servers({ ws: stubWith({ buy: apiError("InsufficientBalance", "Your account balance is insufficient.") }) });
    const result = await trade([...BUY, "--output", "table"], started);
    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe("Error: Your account balance is insufficient. (InsufficientBalance)\n");
  });

  test("[CLX-004] Other API errors get no hint: InsufficientBalance on trade buy", async () => {
    const started = await servers({ ws: stubWith({ buy: apiError("InsufficientBalance", "Your account balance is insufficient.") }) });
    const table = await trade([...BUY, "--output", "table"], started);
    expect(table.stderr).toBe("Error: Your account balance is insufficient. (InsufficientBalance)\n");
    const json = await trade([...BUY, "--output", "json"], started);
    expect(JSON.parse(json.stderr).error).not.toHaveProperty("hint");
  });

  test("[TRD-010] [CLX-004] Failed proposal", async () => {
    const started = await servers({ ws: stubWith({ proposal: apiError("ContractBuyValidationError", "Duration is not allowed.") }) });
    const result = await trade([...BUY, "--output", "json"], started);
    expect(result.code).toBe(1);
    expect(error(result.stderr)).toMatchObject({ code: "api_error", apiCode: "ContractBuyValidationError", hint: CONTRACTS_HINT });
    expect(tradeRequests(started.ws)).toHaveLength(0);
  });

  test("[CLX-004] Trade buy and its dry run: a rejected proposal points to deriv market contracts", async () => {
    for (const extra of [[], ["--dry-run"]]) {
      const started = await servers({ ws: stubWith({ proposal: apiError("ContractBuyValidationError", "Invalid barrier.") }) });
      const result = await trade([...BUY, ...extra, "--output", "json"], started);
      expect(result.code, extra.join(" ")).toBe(1);
      expect(result.stdout).toBe("");
      expect(error(result.stderr)).toEqual({
        code: "api_error",
        message: "Invalid barrier.",
        exitCode: 1,
        apiCode: "ContractBuyValidationError",
        hint: CONTRACTS_HINT,
      });
      expect(tradeRequests(started.ws)).toHaveLength(0);
    }
  });

  test("[CLX-004] Trade buy rejected at buy", async () => {
    const started = await servers({ ws: stubWith({ buy: apiError("ContractBuyValidationError", "Invalid barrier.") }) });
    const result = await trade([...BUY, "--output", "json"], started);
    expect(result.code).toBe(1);
    expect(error(result.stderr)).toMatchObject({ code: "api_error", apiCode: "ContractBuyValidationError", hint: CONTRACTS_HINT });
  });

  test("[TRD-010] Contract already closed", async () => {
    const started = await servers({ ws: stubWith({ sell: apiError("InvalidSellContractProposal", "This contract has already been sold.") }) });
    const result = await trade(["sell", CONTRACT, "--output", "json"], started);
    expect(result.code).toBe(1);
    expect(error(result.stderr)).toMatchObject({ code: "api_error", apiCode: "InvalidSellContractProposal" });
  });

  test("[TRD-010] contract_update, contract_update_history and proposal_open_contract errors exit 1", async () => {
    const started = await servers({
      ws: stubWith({
        contract_update_history: apiError("ContractNotFound", "No such contract."),
        contract_update: apiError("ContractNotFound", "No such contract."),
        proposal_open_contract: apiError("ContractNotFound", "No such contract."),
      }),
    });
    for (const argv of [
      ["update", CONTRACT, "--take-profit", "5"],
      ["update", CONTRACT, "--history"],
      ["watch", CONTRACT],
    ]) {
      const result = await trade([...argv, "--output", "json"], started);
      expect(result.code, argv.join(" ")).toBe(1);
      expect(error(result.stderr)).toMatchObject({ code: "api_error", apiCode: "ContractNotFound" });
    }
  });

  test("[TRD-010] A contract the API doesn't return is checked before asking", async () => {
    const started = await servers({ ws: stubWith({ proposal_open_contract: NO_CONTRACT }) });
    writeConfig(started, { real_trading: true });
    const asked: string[] = [];
    const result = await trade(["sell", CONTRACT, "--account", "ROT90000002", "--output", "json"], started, {
      auth: {
        terminal: { stdin: true, stderr: true },
        prompts: { ...testAuth().prompts, confirmTrade: async (message: string) => (asked.push(message), "y") },
      },
    });
    expect(result.code).toBe(1);
    expect(error(result.stderr.split("\n").find((line) => line.startsWith("{")) ?? "").message).toBe(
      `The Deriv API has no contract ${CONTRACT} on account ROT90000002, so nothing was sent.`,
    );
    expect(asked).toEqual([]);
    expect(tradeRequests(started.ws)).toHaveLength(0);
  });

  test("[TRD-010] Error echoes the one-time password", async () => {
    const started = await servers({ ws: stubWith({ buy: apiError("InvalidToken", `Bad session ${OTP}`) }) });
    const result = await trade([...BUY, "--output", "json"], started);
    expect(result.code).toBe(1);
    expect(error(result.stderr)).toMatchObject({ message: "The Deriv API returned an error.", apiCode: "InvalidToken" });
    expect(result.stderr).not.toContain(OTP);
  });

  test("[TRD-010] [CRED-006] Error whose code is the one-time password exits 1 with the secret message", async () => {
    const started = await servers({ ws: stubWith({ buy: apiError(OTP, "Bad session") }) });
    const result = await trade([...BUY, "--output", "json"], started);
    expect(result.code).toBe(1);
    expect(error(result.stderr)).toMatchObject({ message: HOLDS_SECRET });
    expect(result.stderr).not.toContain(OTP);
    expect(result.stderr).not.toContain("apiCode");
  });
});

describe("one connection for a whole command", () => {
  test("[TRD-012] the session closes its connection when the command ends", async () => {
    const started = await servers();
    for (const argv of [
      BUY,
      ["sell", CONTRACT],
      ["cancel", CONTRACT],
      ["update", CONTRACT, "--take-profit", "5"],
      ["update", CONTRACT, "--history"],
    ]) {
      await trade([...argv, "--output", "json"], started);
    }
    expect(started.ws.connections).toBe(5);
    await vi.waitFor(() => expect(started.ws.closed).toBe(5));
  });
});

describe("real-money cards", () => {
  test("[TSAF-002] Demo accounts and --yes show no card and send no active_symbols", async () => {
    const started = await servers();
    writeConfig(started, { real_trading: true, allow_real_with_yes: true });
    const asked: string[] = [];
    const terminal = {
      auth: {
        terminal: { stdin: true, stderr: true },
        prompts: { ...testAuth().prompts, confirmTrade: async (message: string) => (asked.push(message), "y") },
      },
    };
    const demo = await trade([...BUY, "--output", "json"], started, terminal);
    const yes = await trade([...BUY, "--account", "ROT90000002", "--yes", "--output", "json"], started, terminal);
    for (const result of [demo, yes]) {
      expect(result.code).toBe(0);
      expect(result.stderr).not.toContain("REAL MONEY");
    }
    expect(asked).toEqual([]);
    expect(keysOf(started.ws)).toEqual(["proposal", "buy", "proposal", "buy"]);
  });

  test("[TSAF-002] a real-account buy whose account currency isn't plain asks nothing and sends nothing", async () => {
    const listBody = fixture("accounts.json").replace(
      '"real","status":"active","currency":"USD"',
      '"real","status":"active","currency":"US\\u001b[2KD"',
    );
    const started = await servers({ listBody });
    writeConfig(started, { real_trading: true });
    const asked: string[] = [];
    const terminal = {
      auth: {
        terminal: { stdin: true, stderr: true },
        prompts: { ...testAuth().prompts, confirmTrade: async (message: string) => (asked.push(message), "y") },
      },
    };
    const result = await trade([...BUY, "--account", "ROT90000002", "--output", "json"], started, terminal);
    expect(result.code).toBe(1);
    expect(error(result.stderr.trimEnd().split("\n").at(-1) ?? "").message).toBe("The Deriv API sent a reply that the CLI can't read.");
    expect(result.stderr).not.toContain("\u001b");
    expect(asked).toEqual([]);
    expect(sentRequests(started.ws)).toEqual([]);
  });

  test("[TSAF-012] No at a trade card", async () => {
    const started = await servers();
    writeConfig(started, { real_trading: true });
    const result = await trade(["sell", CONTRACT, "--account", "ROT90000002", "--output", "table"], started, {
      auth: { terminal: { stdin: true, stderr: true }, prompts: { ...testAuth().prompts, confirmTradeLive: async () => "n" } },
    });
    expect(result.code).toBe(1);
    expect(result.stderr.endsWith("\nCancelled. Nothing was traded.\n")).toBe(true);
    expect(result.stderr).not.toContain("Error: ");
    expect(tradeRequests(started.ws)).toEqual([]);
  });

  test("[TSAF-012] Ctrl+C at a trade card", async () => {
    const started = await servers();
    writeConfig(started, { real_trading: true });
    const exit = Object.assign(new Error("User force closed the prompt"), { name: "ExitPromptError" });
    const result = await trade(["update", CONTRACT, "--take-profit", "5", "--account", "ROT90000002", "--output", "table"], started, {
      auth: { terminal: { stdin: true, stderr: true }, prompts: { ...testAuth().prompts, confirmTrade: async () => Promise.reject(exit) } },
    });
    expect(result.code).toBe(1);
    expect(result.stderr.endsWith("\nCancelled. Nothing was traded.\n")).toBe(true);
    expect(result.stderr).not.toContain("Error: ");
    expect(tradeRequests(started.ws)).toEqual([]);
  });

  test("[TSAF-012] JSON output keeps the error object", async () => {
    const started = await servers();
    writeConfig(started, { real_trading: true });
    const result = await trade(["sell", CONTRACT, "--account", "ROT90000002", "--output", "json"], started, {
      auth: { terminal: { stdin: true, stderr: true }, prompts: { ...testAuth().prompts, confirmTradeLive: async () => "n" } },
    });
    expect(result.code).toBe(1);
    expect(JSON.parse(result.stderr.trimEnd().split("\n").at(-1) ?? "")).toEqual({
      error: { code: "unexpected_error", message: "Cancelled. Nothing was traded.", exitCode: 1 },
    });
    expect(tradeRequests(started.ws)).toEqual([]);
  });

  /** A terminal that answers y, recording each question in `asked` and each live card's lines in `cards`. */
  const askingTerminal = (asked: string[], cards: string[] = []) => ({
    auth: {
      terminal: { stdin: true, stderr: true },
      prompts: {
        ...testAuth().prompts,
        confirmTrade: async (message: string) => (asked.push(message), "y"),
        confirmTradeLive: async (card: LiveCard) => (cards.push(...card.lines), asked.push(card.lines.at(-1) ?? ""), card.answer(), "y"),
      },
    },
  });

  test("[TSAF-002] a real-account buy with deal cancellation splits the fee from the stake, and doesn't when the fee isn't plain", async () => {
    const MULT = [
      "buy",
      "R_100",
      "--type",
      "MULTUP",
      "--amount",
      "10",
      "--multiplier",
      "100",
      "--deal-cancellation",
      "60m",
      "--account",
      "ROT90000002",
    ];
    const proposalWith = (cancellation: string) =>
      stubWith({
        proposal: (request, socket) =>
          socket.send(
            withReqId(
              fixture("proposal.json")
                .replace('"ask_price":10.00,', `"ask_price":14.16,"cancellation":${cancellation},`)
                .replace('"payout":19.55,', '"payout":0,'),
              request,
            ),
          ),
      });
    const cardLines = (stderr: string) =>
      stderr.split("\n").filter((line) => line.startsWith("  Stake") || line.startsWith("  Price") || line.startsWith("  Maximum loss"));
    for (const [cancellation, lines] of [
      [
        '{"ask_price":4.16,"date_expiry":1793623042}',
        [
          "  Stake 10.00 USD · Multiplier x100 · Deal cancellation 60m (fee 4.16 USD)",
          "  Maximum loss: 14.16 USD (your stake and the deal cancellation fee)",
        ],
      ],
      [
        '{"ask_price":"4.16x"}',
        ["  Price 14.16 USD · Multiplier x100 · Deal cancellation 60m", "  Maximum loss: 14.16 USD (your stake and any deal cancellation fee)"],
      ],
    ] as const) {
      const started = await servers({ ws: proposalWith(cancellation) });
      writeConfig(started, { real_trading: true });
      const cards: string[] = [];
      const result = await trade([...MULT, "--output", "json"], started, askingTerminal([], cards));
      expect(result.code, cancellation).toBe(0);
      expect(cardLines(cards.join("\n")), cancellation).toEqual(lines);
      expect(sentRequests(started.ws).find((request) => "buy" in request)).toMatchObject({ price: 14.16 });
    }
  });

  test("[TSAF-002] a real-account buy with deal cancellation and no cancellation in the proposal shows the price", async () => {
    const MULT = [
      "buy",
      "R_100",
      "--type",
      "MULTUP",
      "--amount",
      "10",
      "--multiplier",
      "100",
      "--deal-cancellation",
      "60m",
      "--account",
      "ROT90000002",
    ];
    const started = await servers({
      ws: stubWith({
        proposal: (request, socket) =>
          socket.send(
            withReqId(
              fixture("proposal.json").replace('"ask_price":10.00,', '"ask_price":10.45,').replace('"payout":19.55,', '"payout":0,'),
              request,
            ),
          ),
      }),
    });
    writeConfig(started, { real_trading: true });
    const cards: string[] = [];
    const result = await trade([...MULT, "--output", "json"], started, askingTerminal([], cards));
    expect(result.code).toBe(0);
    const lines = cards.filter((line) => line.startsWith("  Price") || line.startsWith("  Stake") || line.startsWith("  Maximum loss"));
    expect(lines).toEqual([
      "  Price 10.45 USD · Multiplier x100 · Deal cancellation 60m",
      "  Maximum loss: 10.45 USD (your stake and any deal cancellation fee)",
    ]);
  });

  test("[TSAF-002] a real-account sell with no plain currency asks nothing and sends no sell", async () => {
    const listBody = fixture("accounts.json").replace(
      '"real","status":"active","currency":"USD"',
      '"real","status":"active","currency":"\\u001b[2K"',
    );
    const started = await servers({
      listBody,
      ws: stubWith({
        proposal_open_contract: (request, socket) =>
          socket.send(withReqId(fixture("proposal-open-contract.json").replace('"currency":"USD",', ""), request)),
      }),
    });
    writeConfig(started, { real_trading: true });
    const asked: string[] = [];
    const result = await trade(["sell", CONTRACT, "--account", "ROT90000002", "--output", "json"], started, askingTerminal(asked));
    expect(result.code).toBe(1);
    expect(error(result.stderr.trimEnd().split("\n").at(-1) ?? "").message).toBe("The Deriv API sent a reply that the CLI can't read.");
    expect(result.stderr).not.toContain("\u001b");
    expect(asked).toEqual([]);
    expect(tradeRequests(started.ws)).toEqual([]);
  });

  test("[TSAF-002] a real-account buy whose account id holds a control or format character asks nothing, sends nothing and shows no banner", async () => {
    for (const [escaped, id] of [
      ["ROT9000\\u202e0002", "ROT9000\u202e0002"],
      ["ROT9000\\u001b[2K0002", "ROT9000\u001b[2K0002"],
    ] as const) {
      const listBody = fixture("accounts.json").replace('"ROT90000002"', `"${escaped}"`);
      const started = await servers({ listBody });
      writeConfig(started, { real_trading: true });
      const asked: string[] = [];
      const result = await trade([...BUY, "--account", id, "--output", "json"], started, askingTerminal(asked));
      expect(result.code, escaped).toBe(1);
      expect(error(result.stderr.trimEnd().split("\n").at(-1) ?? "").message).toBe("The Deriv API sent a reply that the CLI can't read.");
      expect(result.stderr).not.toContain("Using REAL account");
      expect(result.stderr).not.toContain("\u001b");
      expect(result.stderr).not.toContain("\u202e");
      expect(asked).toEqual([]);
      expect(sentRequests(started.ws)).toEqual([]);
    }
  });
});

describe("WebSocket expiry on real-money cards", () => {
  const fixedSell = ["sell", CONTRACT, "--price", "9.50"];
  const fixedUpdate = ["update", CONTRACT, "--take-profit", "12"];
  const checkedContract = (request: Record<string, unknown>) => withReqId(fixture("proposal-open-contract.json"), request);
  const finalError = (stderr: string) => error(stderr.trimEnd().split("\n").at(-1) ?? "");

  test.each([
    { kind: "buy", argv: BUY },
    { kind: "sell", argv: ["sell", CONTRACT] },
    { kind: "cancel", argv: ["cancel", CONTRACT] },
  ])("[WSL-001] [WSL-003] [TRD-010] [TRD-012] dismisses a quiet live $kind card when the session expires", async ({ kind, argv }) => {
    let subscriptionId: unknown;
    let closing = false;
    const ws = stubLifecycle(
      (request, socket) => {
        if ("active_symbols" in request) socket.reply(withReqId(fixture("active-symbols.json"), request));
        else if ("ping" in request) socket.reply(closing ? serverClosing() : '{"ping":"pong"}');
        else if ("proposal" in request || "proposal_open_contract" in request) {
          let body = fixture("proposal" in request ? "proposal.json" : "proposal-open-contract.json");
          if (kind === "cancel") {
            body = body
              .replace('"contract_type":"CALL"', '"contract_type":"MULTUP"')
              .replace(
                '"is_valid_to_sell":1',
                '"is_valid_to_sell":0,"is_valid_to_cancel":1,"cancellation":{"ask_price":0.45,"date_expiry":1762431000}',
              );
          }
          if (request.subscribe === 1) {
            subscriptionId = request.req_id;
            body = body.replace(/}$/, ',"subscription":{"id":"card-1"}}');
          }
          socket.reply(withReqId(body, request));
        }
      },
      { idleTimeoutMs: 30_000 },
    );
    const gateway = stubLifecycleGateway({ real: true });
    try {
      const changed = vi.fn();
      const aborted = vi.fn();
      const prompt = vi.fn((card: LiveCard, signal: AbortSignal) => {
        card.onChange(changed);
        return new Promise<string>((resolve) =>
          signal.addEventListener(
            "abort",
            () => {
              aborted();
              resolve("n");
            },
            { once: true },
          ),
        );
      });
      const run = startLifecycleTrade(argv, gateway, { confirmTradeLive: prompt });
      await ws.waitFor(() => expect(prompt).toHaveBeenCalledOnce());
      expect(prompt.mock.calls[0]?.[0].answerable).toBe(true);
      const sockets = ws.sockets.filter((socket) => socket.url === gateway.url);
      expect(sockets).toHaveLength(1);
      const socket = ws.socket(gateway.url);
      const prep = [...socket.requests];
      await ws.advance(300_000);
      expect(socket.readyState).toBe(WebSocket.OPEN);
      expect(socket.requests.slice(prep.length)).toEqual(Array.from({ length: 15 }, () => '{"ping":1}'));
      expect(changed).not.toHaveBeenCalled();
      expect(aborted).not.toHaveBeenCalled();
      if (kind === "buy") socket.reply(serverClosing(subscriptionId));
      else if (kind === "sell") closing = true;
      await ws.advance(kind === "cancel" ? HOUR_MS - 300_000 : 20_000);
      if (kind === "cancel") socket.close();
      await ws.advance(0);
      expect(run.stderr()).toContain(LIFETIME_MESSAGE);
      expect(await run.done).toBe(1);
      expect(finalError(run.stderr()).message).toBe(CARD_EXPIRED);
      expect(aborted).toHaveBeenCalledOnce();
      expect(socket.requests.filter((request) => request !== '{"ping":1}')).toEqual(prep);
      expect(run.stdout()).toBe("");
      expect(run.interruptHandlers()).toBe(0);
      expect(gateway.otpRequests()).toHaveLength(1);
      expect(ws.sockets.filter((item) => item.url === gateway.url)).toEqual([socket]);
    } finally {
      ws.restore();
    }
  });

  test.each([
    { kind: "binary sell", argv: fixedSell, viaPing: true },
    { kind: "update", argv: fixedUpdate, viaPing: false },
  ])("[WSL-003] [WSL-004] [TRD-010] [TRD-012] dismisses a fixed $kind card and ignores a late yes", async ({ argv, viaPing }) => {
    const ws = stubLifecycle(
      (request, socket) => {
        if ("proposal_open_contract" in request) socket.reply(checkedContract(request));
        else if (viaPing && "ping" in request) socket.reply(serverClosing());
      },
      { autoOpen: viaPing },
    );
    const gateway = stubLifecycleGateway({ real: true });
    try {
      const aborted = vi.fn();
      let answer: (value: string) => void = () => {};
      const prompt = vi.fn((_message: string, signal?: AbortSignal) => {
        signal?.addEventListener("abort", aborted, { once: true });
        return new Promise<string>((resolve) => (answer = resolve));
      });
      const run = startLifecycleTrade(argv, gateway, { confirmTrade: prompt });
      if (!viaPing) {
        await ws.waitFor(() => expect(ws.sockets).toHaveLength(1));
        await ws.advance(1_000);
        ws.socket().open();
      }
      await ws.waitFor(() => expect(prompt).toHaveBeenCalledOnce());
      await ws.advance(viaPing ? 20_000 : HOUR_MS);
      if (!viaPing) ws.socket().close();
      await ws.advance(0);
      expect(aborted).toHaveBeenCalledOnce();
      expect(await run.done).toBe(1);
      expect(finalError(run.stderr()).message).toBe(CARD_EXPIRED);
      answer("yes");
      await ws.advance(0);
      expect(ws.socket().requests.filter((text) => text !== '{"ping":1}')).toEqual([
        `{"proposal_open_contract":1,"contract_id":${CONTRACT},"req_id":1}`,
      ]);
      expect(run.stdout()).toBe("");
      expect(run.interruptHandlers()).toBe(0);
      expect(ws.sockets).toHaveLength(1);
      expect(gateway.otpRequests()).toHaveLength(1);
    } finally {
      ws.restore();
    }
  });

  test("[WSL-003] [TRD-010] keeps the unknown outcome when the connection expires after a confirmed write", async () => {
    const ws = stubLifecycle((request, socket) => {
      if ("proposal_open_contract" in request) socket.reply(checkedContract(request));
    });
    const gateway = stubLifecycleGateway({ real: true });
    try {
      let answer: (value: string) => void = () => {};
      const prompt = vi.fn(() => new Promise<string>((resolve) => (answer = resolve)));
      const run = startLifecycleTrade(fixedSell, gateway, { confirmTrade: prompt });
      await ws.waitFor(() => expect(prompt).toHaveBeenCalledOnce());
      await ws.advance(HOUR_MS);
      answer("y");
      await ws.waitFor(() => expect(ws.socket().requests.filter((text) => text.startsWith('{"sell"'))).toHaveLength(1));
      ws.socket().reply(serverClosing());
      await ws.advance(0);
      expect(run.interruptHandlers()).toBe(1);
      ws.socket().close();
      expect(await run.done).toBe(1);
      expect(finalError(run.stderr()).message).toBe(`The connection to the Deriv API closed before a reply arrived. ${MAY_HAVE_GONE_THROUGH}`);
      expect(run.stdout()).toBe("");
      expect(run.interruptHandlers()).toBe(0);
      expect(ws.sockets).toHaveLength(1);
      expect(gateway.otpRequests()).toHaveLength(1);
    } finally {
      ws.restore();
    }
  });

  test("[WSL-003] [TRD-010] blocks a queued fixed-card yes if shutdown happens before the write", async () => {
    const ws = stubLifecycle((request, socket) => {
      if ("proposal_open_contract" in request) socket.reply(checkedContract(request));
    });
    const gateway = stubLifecycleGateway({ real: true });
    try {
      let answer: (value: string) => void = () => {};
      const prompt = vi.fn(() => new Promise<string>((resolve) => (answer = resolve)));
      const run = startLifecycleTrade(fixedSell, gateway, { confirmTrade: prompt });
      await ws.waitFor(() => expect(prompt).toHaveBeenCalledOnce());
      await ws.advance(HOUR_MS);
      answer("yes");
      ws.socket().close();
      expect(await run.done).toBe(1);
      expect(finalError(run.stderr()).message).toBe(CARD_EXPIRED);
      expect(ws.socket().requests.some((text) => text.startsWith('{"sell"'))).toBe(false);
    } finally {
      ws.restore();
    }
  });

  test.each(["yes", "n"])("[WSL-003] keeps the normal fixed-card outcome for %s", async (answer) => {
    const ws = stubLifecycle((request, socket) => {
      if ("proposal_open_contract" in request) socket.reply(checkedContract(request));
      else if ("sell" in request) socket.reply(withReqId(fixture("sell.json"), request));
    });
    const gateway = stubLifecycleGateway({ real: true });
    try {
      const run = startLifecycleTrade(fixedSell, gateway, { confirmTrade: async () => answer });
      expect(await run.done).toBe(answer === "yes" ? 0 : 1);
      expect(ws.socket().requests.filter((text) => text.startsWith('{"sell"'))).toHaveLength(answer === "yes" ? 1 : 0);
      if (answer === "yes") expect(run.stdout()).toContain('"sold_for": 9.50');
      else expect(finalError(run.stderr()).message).toBe("Cancelled. Nothing was traded.");
    } finally {
      ws.restore();
    }
  });
});

describe("the live quote on a real-account buy card", () => {
  const REAL_BUY = [...BUY, "--account", "ROT90000002"];
  const STAKE_LINE = "  Stake 10.05 USD · Payout 19.60 USD · 5 ticks";
  const LOSS_LINE = "  Maximum loss: 10.05 USD (your full stake)";

  const quote = (id: string, askPrice: string, payout = "19.55") =>
    fixture("proposal.json")
      .replace('"ask_price":10.00', `"ask_price":${askPrice}`)
      .replace('"payout":19.55', `"payout":${payout}`)
      .replace('"id":"8f764dfd-f06d-4d86-9e72-c2f6aa89f93d"', `"id":"${id}"`)
      .replace(/}\s*$/, ',"subscription":{"id":"sub-7"}}');

  /** A stub that answers a subscribed `proposal` with a first quote at `firstPrice` and sends more when the test asks. */
  function quoteStream(firstPrice = "10.00") {
    let send: (text: string) => void = () => {};
    let close = () => {};
    const handler: StubHandler = (request, socket, text) => {
      if ("proposal" in request && request.subscribe === 1) {
        send = (body) => socket.send(withReqId(body, request));
        close = () => socket.close();
        return send(quote("p1", firstPrice));
      }
      fixtureReplies(request, socket, text);
    };
    return { handler, send: (text: string) => send(text), close: () => close() };
  }

  /** A terminal whose live question answers with `answer`, then calls `card.answer()` before resolving, as the real prompt does on Enter. */
  const liveTerminal = (answer: (card: LiveCard, signal: AbortSignal) => Promise<string>) => ({
    auth: {
      terminal: { stdin: true, stderr: true },
      prompts: {
        ...testAuth().prompts,
        confirmTradeLive: async (card: LiveCard, signal: AbortSignal) => {
          const typed = await answer(card, signal);
          card.answer();
          return typed;
        },
      },
    },
  });

  const changed = (card: LiveCard) =>
    new Promise<readonly string[]>((resolve) => {
      const stop = card.onChange((lines) => (stop(), resolve(lines)));
    });

  /** Rejects as the real prompt does once `signal` aborts. */
  const closedBy = (signal: AbortSignal) =>
    new Promise<string>((_resolve, reject) => {
      const abort = () => reject(Object.assign(new Error("Prompt was aborted"), { name: "AbortPromptError" }));
      if (signal.aborted) abort();
      else signal.addEventListener("abort", abort);
    });

  const sessionKeys = (ws: WsStub) => keysOf(ws).filter((key) => key !== "active_symbols");
  const forgets = (ws: WsStub) => sentRequests(ws).filter((request) => "forget" in request);

  test("[TRD-014] Yes after two updates buys with the second quote and the card is redrawn with it", async () => {
    const stream = quoteStream();
    const started = await servers({ ws: stream.handler });
    writeConfig(started, { real_trading: true });
    let redrawn: readonly string[] = [];
    let answered: readonly string[] = [];
    const result = await trade(
      [...REAL_BUY, "--output", "json"],
      started,
      liveTerminal(async (card) => {
        const next = changed(card);
        stream.send(quote("p2", "10.05", "19.60"));
        redrawn = await next;
        answered = card.lines;
        return "y";
      }),
    );
    expect(result.code).toBe(0);
    await vi.waitFor(() => expect(sessionKeys(started.ws)).toEqual(["proposal", "buy", "forget"]));
    expect(sentRequests(started.ws).find((request) => "proposal" in request)).toMatchObject({ subscribe: 1 });
    expect(forgets(started.ws)).toEqual([expect.objectContaining({ forget: "sub-7" })]);
    const buys = started.ws.requests.filter((text) => text.startsWith('{"buy"'));
    expect(buys).toHaveLength(1);
    expect(buys[0]).toMatch(/^\{"buy":"p2","price":10\.05,"req_id":\d+\}$/);
    expect(redrawn).toEqual(expect.arrayContaining([STAKE_LINE, LOSS_LINE]));
    expect(answered).toEqual(redrawn);
  });

  test("[TSAF-002] [TRD-014] A live quote update redraws Stake and Payout and keeps the barriers, growth rate and limits", async () => {
    const stream = quoteStream();
    const started = await servers({ ws: stream.handler });
    writeConfig(started, { real_trading: true });
    const argv = [...REAL_BUY, "--barrier", "+0.50", "--barrier2", "-0.50", "--growth-rate", "0.05", "--take-profit", "5", "--stop-loss", "3"];
    const options = "Barrier +0.50 · Barrier 2 -0.50 · Growth rate 0.05 · Take profit 5 USD · Stop loss 3 USD";
    let first: readonly string[] = [];
    let redrawn: readonly string[] = [];
    const result = await trade(
      [...argv, "--output", "json"],
      started,
      liveTerminal(async (card) => {
        first = card.lines;
        const next = changed(card);
        stream.send(quote("p2", "10.05", "19.60"));
        redrawn = await next;
        return "y";
      }),
    );
    expect(result.code).toBe(0);
    expect(first).toContain(`  Stake 10.00 USD · Payout 19.55 USD · 5 ticks · ${options}`);
    expect(redrawn).toContain(`  Stake 10.05 USD · Payout 19.60 USD · 5 ticks · ${options}`);
  });

  test("[TRD-014] An update after Enter doesn't change the buy", async () => {
    const stream = quoteStream();
    const started = await servers({ ws: stream.handler });
    writeConfig(started, { real_trading: true });
    let changes = 0;
    const result = await trade(
      [...REAL_BUY, "--output", "json"],
      started,
      liveTerminal(async (card) => {
        card.onChange(() => void changes++);
        card.answer();
        stream.send(quote("p2", "14.50"));
        await new Promise((resolve) => setTimeout(resolve, 100));
        return "y";
      }),
    );
    expect(result.code).toBe(0);
    expect(changes).toBe(0);
    expect(started.ws.requests.filter((text) => text.startsWith('{"buy"'))).toEqual([
      expect.stringMatching(/^\{"buy":"p1","price":10\.00,"req_id":\d+\}$/),
    ]);
  });

  test("[TRD-014] The stream fails after Enter and stops the buy", async () => {
    const stream = quoteStream();
    const started = await servers({ ws: stream.handler });
    writeConfig(started, { real_trading: true });
    const result = await trade(
      [...REAL_BUY, "--output", "json"],
      started,
      liveTerminal(async (card) => {
        card.answer();
        stream.send(JSON.stringify({ error: { code: "MarketIsClosed", message: "This market is presently closed." }, msg_type: "proposal" }));
        await new Promise((resolve) => setTimeout(resolve, 100));
        return "y";
      }),
    );
    expect(result.code).toBe(1);
    expect(error(result.stderr.trimEnd().split("\n").at(-1) ?? "")).toEqual({
      code: "api_error",
      message: "This market is presently closed. Nothing was traded.",
      exitCode: 1,
      apiCode: "MarketIsClosed",
    });
    expect(tradeRequests(started.ws)).toEqual([]);
    expect(forgets(started.ws)).toEqual([]);
  });

  test("[TRD-014] A ContractBuyValidationError after Enter stops the buy and keeps the contracts hint", async () => {
    const stream = quoteStream();
    const started = await servers({ ws: stream.handler });
    writeConfig(started, { real_trading: true });
    const result = await trade(
      [...REAL_BUY, "--output", "json"],
      started,
      liveTerminal(async (card) => {
        card.answer();
        stream.send(JSON.stringify({ error: { code: "ContractBuyValidationError", message: "Invalid barrier." }, msg_type: "proposal" }));
        await new Promise((resolve) => setTimeout(resolve, 100));
        return "y";
      }),
    );
    expect(result.code).toBe(1);
    expect(error(result.stderr.trimEnd().split("\n").at(-1) ?? "")).toMatchObject({
      code: "api_error",
      message: "Invalid barrier. Nothing was traded.",
      exitCode: 1,
      apiCode: "ContractBuyValidationError",
      hint: CONTRACTS_HINT,
    });
    expect(tradeRequests(started.ws)).toEqual([]);
    expect(forgets(started.ws)).toEqual([]);
  });

  test.each(Array.from({ length: 25 }, (_, microtasks) => microtasks))(
    "[TRD-014] A stream error %i microtasks after yes stops the buy unless it is already written",
    async (microtasks) => {
      let streamId: unknown;
      const ws = stubLifecycle((request, socket) => {
        if ("active_symbols" in request) socket.reply(withReqId(fixture("active-symbols.json"), request));
        else if ("proposal" in request) {
          streamId = request.req_id;
          socket.reply(withReqId(fixture("proposal.json").replace(/}\s*$/, ',"subscription":{"id":"card-1"}}'), request));
        } else if ("buy" in request) socket.reply(withReqId(fixture("buy.json"), request));
      });
      const gateway = stubLifecycleGateway({ real: true });
      try {
        const written = { before: 0, after: 0 };
        const buysWritten = () => ws.socket(gateway.url).requests.filter((text) => text.startsWith('{"buy"')).length;
        const prompt = async (card: LiveCard) => {
          card.answer();
          void (async () => {
            for (let tick = 0; tick < microtasks; tick++) await Promise.resolve();
            written.before = buysWritten();
            ws.socket(gateway.url).reply(
              JSON.stringify({
                error: { code: "MarketIsClosed", message: "This market is presently closed." },
                msg_type: "proposal",
                req_id: streamId,
              }),
            );
            for (let tick = 0; tick < 2; tick++) await Promise.resolve();
            written.after = buysWritten();
          })();
          return "y";
        };
        const run = startLifecycleTrade(BUY, gateway, { confirmTradeLive: prompt });
        await ws.advance(0);
        const code = await run.done;
        const buys = buysWritten();
        if (written.after === 0) {
          expect(code).toBe(1);
          expect(buys).toBe(0);
          expect(error(run.stderr().trimEnd().split("\n").at(-1) ?? "")).toMatchObject({ code: "api_error", apiCode: "MarketIsClosed" });
        } else {
          expect(buys).toBe(1);
          if (written.before === 1) expect(code).toBe(0);
        }
      } finally {
        ws.restore();
      }
    },
  );

  test.each(["n", "yeah"])("[TRD-014] No (%s) after Enter still cancels when the stream also fails", async (typed) => {
    const stream = quoteStream();
    const started = await servers({ ws: stream.handler });
    writeConfig(started, { real_trading: true });
    const result = await trade(
      [...REAL_BUY, "--output", "table"],
      started,
      liveTerminal(async (card) => {
        card.answer();
        stream.send(JSON.stringify({ error: { code: "MarketIsClosed", message: "This market is presently closed." }, msg_type: "proposal" }));
        await new Promise((resolve) => setTimeout(resolve, 100));
        return typed;
      }),
    );
    expect(result.code).toBe(1);
    expect(result.stderr.endsWith("\nCancelled. Nothing was traded.\n")).toBe(true);
    expect(tradeRequests(started.ws)).toEqual([]);
  });

  test("[TRD-014] Ctrl+C after Enter still cancels when the stream also fails", async () => {
    const stream = quoteStream();
    const started = await servers({ ws: stream.handler });
    writeConfig(started, { real_trading: true });
    let entered = false;
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    const run = startTrade(
      [...REAL_BUY, "--output", "table"],
      started,
      liveTerminal(async (card) => {
        card.answer();
        stream.send(JSON.stringify({ error: { code: "MarketIsClosed", message: "This market is presently closed." }, msg_type: "proposal" }));
        entered = true;
        await held;
        return "y";
      }),
    );
    await vi.waitFor(() => expect(entered).toBe(true));
    await new Promise((resolve) => setTimeout(resolve, 50));
    run.interrupt();
    release();
    expect(await run.done).toBe(1);
    expect(run.stderr().endsWith("\nCancelled. Nothing was traded.\n")).toBe(true);
    expect(tradeRequests(started.ws)).toEqual([]);
  });

  test("[TRD-014] A stream error after the buy is written changes nothing", async () => {
    const run = async (late: boolean) => {
      const stream = quoteStream();
      const handler: StubHandler = (request, socket, text) => {
        if (late && "buy" in request) {
          stream.send(JSON.stringify({ error: { code: "MarketIsClosed", message: "This market is presently closed." }, msg_type: "proposal" }));
        }
        stream.handler(request, socket, text);
      };
      const started = await servers({ ws: handler });
      writeConfig(started, { real_trading: true });
      const result = await trade(
        [...REAL_BUY, "--output", "json"],
        started,
        liveTerminal(async () => "y"),
      );
      expect(started.ws.requests.filter((text) => text.startsWith('{"buy"'))).toHaveLength(1);
      return result;
    };
    const quiet = await run(false);
    const result = await run(true);
    expect(result.code).toBe(0);
    expect(result.stdout).toBe(quiet.stdout);
    expect(result.stderr).toBe(quiet.stderr);
  });

  test("[TRD-014] The connection closing after Enter outside WSL-003 still sends no buy", async () => {
    const stream = quoteStream();
    const started = await servers({ ws: stream.handler });
    writeConfig(started, { real_trading: true });
    const result = await trade(
      [...REAL_BUY, "--output", "json"],
      started,
      liveTerminal(async (card) => {
        card.answer();
        stream.close();
        await new Promise((resolve) => setTimeout(resolve, 100));
        return "y";
      }),
    );
    expect(result.code).toBe(1);
    expect(error(result.stderr.trimEnd().split("\n").at(-1) ?? "").message).toBe("The connection to the Deriv API closed. Nothing was traded.");
    expect(tradeRequests(started.ws)).toEqual([]);
  });

  test("[TRD-014] Ctrl+C after Enter and before the buy cancels and buys nothing", async () => {
    const stream = quoteStream();
    const started = await servers({ ws: stream.handler });
    writeConfig(started, { real_trading: true });
    let entered = false;
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    const run = startTrade(
      [...REAL_BUY, "--output", "table"],
      started,
      liveTerminal(async (card) => {
        card.answer();
        entered = true;
        await held;
        return "y";
      }),
    );
    await vi.waitFor(() => expect(entered).toBe(true));
    expect(run.interruptHandlers()).toBe(1);
    run.interrupt();
    release();
    expect(await run.done).toBe(1);
    expect(run.stderr().endsWith("\nCancelled. Nothing was traded.\n")).toBe(true);
    expect(run.stderr()).not.toContain("Error: ");
    await vi.waitFor(() => expect(forgets(started.ws)).toEqual([expect.objectContaining({ forget: "sub-7" })]));
    expect(tradeRequests(started.ws)).toEqual([]);
  });

  test("[TRD-014] [TRD-011] Ctrl+C while the buy waits for its reply sends forget only after the wait ends", async () => {
    const stream = quoteStream();
    let forgetsAtBuy: number | undefined;
    const started = await servers({
      ws: (request, socket, text) => {
        if ("buy" in request) return void (forgetsAtBuy = forgets(started.ws).length);
        stream.handler(request, socket, text);
      },
    });
    writeConfig(started, { real_trading: true });
    const run = startTrade(
      [...REAL_BUY, "--output", "json"],
      started,
      liveTerminal(async () => "y"),
    );
    await vi.waitFor(() => expect(tradeRequests(started.ws)).toHaveLength(1));
    expect(forgetsAtBuy).toBe(0);
    expect(run.interruptHandlers()).toBe(1);
    run.interrupt();
    expect(await run.done).toBe(1);
    expect(error(run.stderr().trimEnd().split("\n").at(-1) ?? "").message).toBe(
      `Stopped waiting for the Deriv API's reply. ${MAY_HAVE_GONE_THROUGH}`,
    );
    await vi.waitFor(() => expect(sessionKeys(started.ws)).toEqual(["proposal", "buy", "forget"]));
  });

  test("[TRD-014] An update that arrives while the buy waits for its reply changes nothing", async () => {
    const run = async (late: boolean) => {
      const stream = quoteStream();
      const handler: StubHandler = (request, socket, text) => {
        if (late && "buy" in request) stream.send(quote("p3", "10.10"));
        stream.handler(request, socket, text);
      };
      const started = await servers({ ws: handler });
      writeConfig(started, { real_trading: true });
      let answered = false;
      let lateChanges = 0;
      const result = await trade(
        [...REAL_BUY, "--output", "json"],
        started,
        liveTerminal(async (card) => {
          card.onChange(() => void (answered && lateChanges++));
          answered = true;
          return "y";
        }),
      );
      await vi.waitFor(() => expect(forgets(started.ws)).toHaveLength(1));
      expect(started.ws.requests.filter((text) => text.startsWith('{"buy"'))).toEqual([expect.stringMatching(/^\{"buy":"p1",/)]);
      return { result, lateChanges };
    };
    const quiet = await run(false);
    const { result, lateChanges } = await run(true);
    expect(result.code).toBe(0);
    expect(lateChanges).toBe(0);
    expect(result.stdout).toBe(quiet.result.stdout);
    expect(result.stderr).toBe(quiet.result.stderr);
  });

  test("[TRD-014] [TSAF-012] No closes the stream, buys nothing and prints the cancel with no Error:", async () => {
    const stream = quoteStream();
    const started = await servers({ ws: stream.handler });
    writeConfig(started, { real_trading: true });
    const result = await trade(
      [...REAL_BUY, "--output", "table"],
      started,
      liveTerminal(async () => "n"),
    );
    expect(result.code).toBe(1);
    expect(result.stderr.endsWith("\nCancelled. Nothing was traded.\n")).toBe(true);
    expect(result.stderr).not.toContain("Error: ");
    await vi.waitFor(() => expect(forgets(started.ws)).toEqual([expect.objectContaining({ forget: "sub-7" })]));
    expect(tradeRequests(started.ws)).toEqual([]);
  });

  test("[TRD-014] The stream fails before the answer", async () => {
    const stream = quoteStream();
    const started = await servers({ ws: stream.handler });
    writeConfig(started, { real_trading: true });
    let closed = false;
    const result = await trade(
      [...REAL_BUY, "--output", "json"],
      started,
      liveTerminal(async (_card, signal) => {
        stream.send(JSON.stringify({ error: { code: "MarketIsClosed", message: "This market is presently closed." }, msg_type: "proposal" }));
        const answer = closedBy(signal);
        answer.catch(() => (closed = true));
        return answer;
      }),
    );
    expect(result.code).toBe(1);
    expect(error(result.stderr.trimEnd().split("\n").at(-1) ?? "")).toEqual({
      code: "api_error",
      message: "This market is presently closed. Nothing was traded.",
      exitCode: 1,
      apiCode: "MarketIsClosed",
    });
    expect(closed).toBe(true);
    expect(tradeRequests(started.ws)).toEqual([]);
  });

  test("[CLX-004] Real-account live quote: a rejected streamed proposal points to deriv market contracts", async () => {
    const stream = quoteStream();
    const started = await servers({ ws: stream.handler });
    writeConfig(started, { real_trading: true });
    const result = await trade(
      [...REAL_BUY, "--output", "json"],
      started,
      liveTerminal(async (_card, signal) => {
        stream.send(JSON.stringify({ error: { code: "ContractBuyValidationError", message: "Invalid barrier." }, msg_type: "proposal" }));
        return closedBy(signal);
      }),
    );
    expect(result.code).toBe(1);
    expect(error(result.stderr.trimEnd().split("\n").at(-1) ?? "")).toMatchObject({
      code: "api_error",
      message: "Invalid barrier. Nothing was traded.",
      exitCode: 1,
      apiCode: "ContractBuyValidationError",
      hint: CONTRACTS_HINT,
    });
    expect(tradeRequests(started.ws)).toEqual([]);
  });

  test("[TRD-014] The connection closes before the answer", async () => {
    const stream = quoteStream();
    const started = await servers({ ws: stream.handler });
    writeConfig(started, { real_trading: true });
    const result = await trade(
      [...REAL_BUY, "--output", "json"],
      started,
      liveTerminal(async (_card, signal) => (stream.close(), closedBy(signal))),
    );
    expect(result.code).toBe(1);
    expect(error(result.stderr.trimEnd().split("\n").at(-1) ?? "").message).toBe("The connection to the Deriv API closed. Nothing was traded.");
    expect(tradeRequests(started.ws)).toEqual([]);
  });

  test("[TRD-014] An update with no id stops the stream and buys nothing", async () => {
    const stream = quoteStream();
    const started = await servers({ ws: stream.handler });
    writeConfig(started, { real_trading: true });
    const result = await trade(
      [...REAL_BUY, "--output", "json"],
      started,
      liveTerminal(async (_card, signal) => {
        stream.send(quote("p2", "10.05").replace('"id":"p2",', ""));
        return closedBy(signal);
      }),
    );
    expect(result.code).toBe(1);
    expect(error(result.stderr.trimEnd().split("\n").at(-1) ?? "").message).toBe(
      "The Deriv API sent a reply that the CLI can't read. Nothing was traded.",
    );
    await vi.waitFor(() => expect(forgets(started.ws)).toEqual([expect.objectContaining({ forget: "sub-7" })]));
    expect(tradeRequests(started.ws)).toEqual([]);
  });

  test("[TRD-014] An update over the stake limit refuses on yes", async () => {
    const stream = quoteStream("9.50");
    const started = await servers({ ws: stream.handler });
    writeConfig(started, { real_trading: true, max_stake: "10.00" });
    const result = await trade(
      [...REAL_BUY, "--output", "json"],
      started,
      liveTerminal(async (card) => {
        const next = changed(card);
        stream.send(quote("p2", "10.50"));
        await next;
        return "y";
      }),
    );
    expect(result.code).toBe(2);
    const refused = error(result.stderr.trimEnd().split("\n").at(-1) ?? "");
    expect(refused.code).toBe("trade_refused");
    expect(refused.message).toMatch(/^The price 10\.50 USD is above your stake limit of 10\.00 USD, so nothing was traded\./);
    await vi.waitFor(() => expect(forgets(started.ws)).toHaveLength(1));
    expect(tradeRequests(started.ws)).toEqual([]);
  });

  test("[TRD-014] Ctrl+C while the quote streams", async () => {
    const stream = quoteStream();
    const started = await servers({ ws: stream.handler });
    writeConfig(started, { real_trading: true });
    let asked = false;
    const run = startTrade(
      [...REAL_BUY, "--output", "json"],
      started,
      liveTerminal(async (_card, signal) => ((asked = true), closedBy(signal))),
    );
    await vi.waitFor(() => expect(asked).toBe(true));
    run.interrupt();
    expect(await run.done).toBe(1);
    expect(error(run.stderr().trimEnd().split("\n").at(-1) ?? "").message).toBe("Cancelled. Nothing was traded.");
    await vi.waitFor(() => expect(forgets(started.ws)).toEqual([expect.objectContaining({ forget: "sub-7" })]));
    expect(tradeRequests(started.ws)).toEqual([]);
  });

  /** Wraps `handler` so `active_symbols` is never answered, and reports when its socket closes. */
  function silentSymbols(handler: StubHandler) {
    const symbols = { asked: false, closed: false };
    const wrapped: StubHandler = (request, socket, text) => {
      if (!("active_symbols" in request)) return handler(request, socket, text);
      symbols.asked = true;
      socket.on("close", () => (symbols.closed = true));
    };
    return { handler: wrapped, symbols };
  }

  test("[TRD-014] A first quote over the stake limit refuses and closes the pending symbol lookup", async () => {
    const { handler, symbols } = silentSymbols(quoteStream("10.50").handler);
    const started = await servers({ ws: handler, timeoutMs: 10_000 });
    writeConfig(started, { real_trading: true, max_stake: "10.00" });
    let asked = false;
    const result = await trade(
      [...REAL_BUY, "--output", "json"],
      started,
      liveTerminal(async (_card, signal) => ((asked = true), closedBy(signal))),
    );
    expect(result.code).toBe(2);
    expect(error(result.stderr.trimEnd().split("\n").at(-1) ?? "").code).toBe("trade_refused");
    expect(asked).toBe(false);
    expect(symbols.asked).toBe(true);
    await vi.waitFor(() => expect(symbols.closed).toBe(true));
    expect(tradeRequests(started.ws)).toEqual([]);
  });

  test("[TRD-014] Ctrl+C before the symbol's name arrives cancels and closes the pending symbol lookup", async () => {
    const { handler, symbols } = silentSymbols(quoteStream().handler);
    const started = await servers({ ws: handler, timeoutMs: 10_000 });
    writeConfig(started, { real_trading: true });
    let asked = false;
    const run = startTrade(
      [...REAL_BUY, "--output", "json"],
      started,
      liveTerminal(async (_card, signal) => ((asked = true), closedBy(signal))),
    );
    await vi.waitFor(() => expect(symbols.asked && sentRequests(started.ws).some((request) => request.subscribe === 1)).toBe(true));
    run.interrupt();
    expect(await run.done).toBe(1);
    expect(error(run.stderr().trimEnd().split("\n").at(-1) ?? "").message).toBe("Cancelled. Nothing was traded.");
    expect(asked).toBe(false);
    await vi.waitFor(() => expect(symbols.closed).toBe(true));
    expect(tradeRequests(started.ws)).toEqual([]);
  });

  test("[TRD-014] No first quote arrives", async () => {
    const handler: StubHandler = (request, socket, text) => {
      if ("proposal" in request && request.subscribe === 1) return;
      fixtureReplies(request, socket, text);
    };
    const started = await servers({ ws: handler, timeoutMs: 200 });
    writeConfig(started, { real_trading: true });
    let asked = false;
    const result = await trade(
      [...REAL_BUY, "--output", "json"],
      started,
      liveTerminal(async (_card, signal) => ((asked = true), closedBy(signal))),
    );
    expect(result.code).toBe(1);
    expect(error(result.stderr.trimEnd().split("\n").at(-1) ?? "").message).toBe(
      "No reply from the Deriv API within 0.2 seconds. Nothing was traded.",
    );
    expect(asked).toBe(false);
    expect(tradeRequests(started.ws)).toEqual([]);
  });

  test("[TRD-014] An account WebSocket that can't be opened says it couldn't connect", async () => {
    const stalled = await startStalledServer("/trading/v1/options/ws/real");
    try {
      const started = await servers({ otpUrl: (_id, type) => `${stalled.origin}/trading/v1/options/ws/${type}?otp=${OTP}`, timeoutMs: 200 });
      writeConfig(started, { real_trading: true });
      let asked = false;
      const result = await trade([...REAL_BUY, "--output", "json"], started, {
        accountWsOrigin: stalled.origin,
        ...liveTerminal(async (_card, signal) => ((asked = true), closedBy(signal))),
      });
      expect(result.code).toBe(1);
      expect(error(result.stderr.trimEnd().split("\n").at(-1) ?? "").message).toBe(
        `Could not connect to the Deriv API at ${new URL(stalled.url).host} within 0.2 seconds. Nothing was traded.`,
      );
      expect(asked).toBe(false);
    } finally {
      await stalled.close();
    }
  });

  test("[TRD-014] No card keeps a single quote", async () => {
    const started = await servers();
    writeConfig(started, { real_trading: true, allow_real_with_yes: true });
    const terminal = liveTerminal(async () => Promise.reject(new Error("No live question here.")));
    for (const argv of [BUY, [...REAL_BUY, "--yes"], [...REAL_BUY, "--dry-run"]]) {
      const result = await trade([...argv, "--output", "json"], started, terminal);
      expect(result.code, argv.join(" ")).toBe(0);
    }
    const proposals = sentRequests(started.ws).filter((request) => "proposal" in request);
    expect(proposals).toHaveLength(3);
    for (const proposal of proposals) expect(proposal).not.toHaveProperty("subscribe");
    expect(forgets(started.ws)).toEqual([]);
  });
});

describe("the live contract on real-account sell and cancel cards", () => {
  const REAL_SELL = ["sell", CONTRACT, "--account", "ROT90000002"];
  const PRICE_LINE = "  You get: about 9.47 USD (market price) · Profit or loss: -0.53 USD";
  const CLOSED = `Contract ${CONTRACT} has already closed, so nothing was sent.`;

  /** A `proposal_open_contract` reply for a contract of `type` with these `bid_price`, `profit` and `buy_price` digits. */
  const contract = (type: string, bid: string, profit: string, buy = "10.00") =>
    fixture("proposal-open-contract.json")
      .replace('"contract_type":"CALL"', `"contract_type":"${type}"`)
      .replace('"bid_price":10.20', `"bid_price":${bid}`)
      .replace('"profit":0.20', `"profit":${profit}`)
      .replace('"buy_price":10.00', `"buy_price":${buy}`);
  const update = (bid: string, profit: string, type = "MULTUP", buy = "10.00") =>
    contract(type, bid, profit, buy).replace(/}\s*$/, ',"subscription":{"id":"sub-7"}}');

  /** A stub whose contract check returns `checked`, and that answers a subscribed `proposal_open_contract` with a first update and sends more when the test asks. */
  function contractStream(type = "MULTUP", first: string | null = update("9.43", "-0.57", type), checked = contract(type, "9.43", "-0.57")) {
    let send: (text: string) => void = () => {};
    let close = () => {};
    const handler: StubHandler = (request, socket, text) => {
      if ("proposal_open_contract" in request && request.subscribe === 1) {
        send = (body) => socket.send(withReqId(body, request));
        close = () => socket.close();
        if (first !== null) send(first);
        return;
      }
      if ("proposal_open_contract" in request) return void socket.send(withReqId(checked, request));
      fixtureReplies(request, socket, text);
    };
    return { handler, send: (text: string) => send(text), close: () => close() };
  }

  /** A terminal whose live question answers with `answer`, then calls `card.answer()` before resolving, as the real prompt does on Enter. */
  const liveTerminal = (answer: (card: LiveCard, signal: AbortSignal) => Promise<string>) => ({
    auth: {
      terminal: { stdin: true, stderr: true },
      prompts: {
        ...testAuth().prompts,
        confirmTradeLive: async (card: LiveCard, signal: AbortSignal) => {
          const typed = await answer(card, signal);
          card.answer();
          return typed;
        },
      },
    },
  });

  const changed = (card: LiveCard) =>
    new Promise<readonly string[]>((resolve) => {
      const stop = card.onChange((lines) => (stop(), resolve(lines)));
    });

  /** Rejects as the real prompt does once `signal` aborts. */
  const closedBy = (signal: AbortSignal) =>
    new Promise<string>((_resolve, reject) => {
      const abort = () => reject(Object.assign(new Error("Prompt was aborted"), { name: "AbortPromptError" }));
      if (signal.aborted) abort();
      else signal.addEventListener("abort", abort);
    });

  const sessionKeys = (ws: WsStub) => keysOf(ws).filter((key) => key !== "active_symbols");
  const forgets = (ws: WsStub) => sentRequests(ws).filter((request) => "forget" in request);
  const sells = (ws: WsStub) => ws.requests.filter((text) => text.startsWith('{"sell"'));
  const subscribed = (ws: WsStub) => sentRequests(ws).filter((request) => "proposal_open_contract" in request && "subscribe" in request);
  const lastError = (stderr: string) => error(stderr.trimEnd().split("\n").at(-1) ?? "");

  async function realServers(handler: StubHandler, extra: AccountServerOptions = {}) {
    const started = await servers({ ws: handler, ...extra });
    writeConfig(started, { real_trading: true });
    return started;
  }

  /** A terminal on a styled run whose live question records the `color` it is asked with. */
  function styledTerminal(colors: (boolean | undefined)[], styling: NonNullable<CliOptions["styling"]>) {
    return {
      isTTY: true,
      isErrTTY: true,
      styling,
      auth: {
        terminal: { stdin: true, stderr: true },
        prompts: {
          ...testAuth().prompts,
          confirmTradeLive: async (card: LiveCard, _signal: AbortSignal, color?: boolean) => (colors.push(color), card.answer(), "y"),
        },
      },
    };
  }

  test("[CLS-002] --no-color and NO_COLOR ask the real-account question with color off", async () => {
    for (const [flags, env] of [
      [["--no-color"], {}],
      [[], { NO_COLOR: "1" }],
    ] as const) {
      const started = await realServers(contractStream().handler);
      const colors: (boolean | undefined)[] = [];
      const result = await trade([...REAL_SELL, ...flags], started, styledTerminal(colors, { env }));
      expect(result.code, flags.join(" ")).toBe(0);
      expect(colors, flags.join(" ")).toEqual([false]);
    }
  });

  test("[CLS-002] a real-account question on a colored run is asked with inquirer's own styling", async () => {
    const started = await realServers(contractStream().handler);
    const colors: (boolean | undefined)[] = [];
    const result = await trade(REAL_SELL, started, styledTerminal(colors, { env: {} }));
    expect(result.code).toBe(0);
    expect(colors).toEqual([undefined]);
  });

  test("[TRD-015] Yes after an update sells with the card redrawn", async () => {
    const stream = contractStream();
    const started = await realServers(stream.handler);
    let answered: readonly string[] = [];
    const result = await trade(
      [...REAL_SELL, "--output", "json"],
      started,
      liveTerminal(async (card) => {
        const next = changed(card);
        stream.send(update("9.47", "-0.53"));
        await next;
        answered = card.lines;
        return "y";
      }),
    );
    expect(result.code).toBe(0);
    expect(answered).toContain(PRICE_LINE);
    await vi.waitFor(() => expect(sessionKeys(started.ws)).toEqual(["proposal_open_contract", "proposal_open_contract", "sell", "forget"]));
    expect(subscribed(started.ws)).toHaveLength(1);
    expect(sells(started.ws)).toEqual([expect.stringMatching(new RegExp(`^\\{"sell":${CONTRACT},"price":0,"req_id":\\d+\\}$`))]);
    expect(forgets(started.ws)).toEqual([expect.objectContaining({ forget: "sub-7" })]);
  });

  test("[TRD-015] An update after Enter changes nothing", async () => {
    const run = async (late: boolean) => {
      const stream = contractStream();
      const started = await realServers(stream.handler);
      let changes = 0;
      const result = await trade(
        [...REAL_SELL, "--output", "json"],
        started,
        liveTerminal(async (card) => {
          card.onChange(() => void changes++);
          card.answer();
          if (late) stream.send(update("12.00", "2.00"));
          await new Promise((resolve) => setTimeout(resolve, 100));
          return "y";
        }),
      );
      expect(sells(started.ws)).toEqual([expect.stringMatching(/"price":0,/)]);
      return { result, changes };
    };
    const quiet = await run(false);
    const { result, changes } = await run(true);
    expect(result.code).toBe(0);
    expect(changes).toBe(0);
    expect(result.stdout).toBe(quiet.result.stdout);
    expect(result.stderr).toBe(quiet.result.stderr);
  });

  test("[TRD-015] The stream fails after Enter", async () => {
    const stream = contractStream();
    const started = await realServers(stream.handler);
    const result = await trade(
      [...REAL_SELL, "--output", "json"],
      started,
      liveTerminal(async (card) => {
        card.answer();
        stream.send(JSON.stringify({ error: { code: "ContractNotFound", message: "Contract not found." }, msg_type: "proposal_open_contract" }));
        await new Promise((resolve) => setTimeout(resolve, 100));
        return "y";
      }),
    );
    expect(result.code).toBe(1);
    expect(lastError(result.stderr)).toEqual({
      code: "api_error",
      message: "Contract not found. Nothing was traded.",
      exitCode: 1,
      apiCode: "ContractNotFound",
    });
    expect(sells(started.ws)).toEqual([]);
    expect(forgets(started.ws)).toEqual([]);
  });

  test.each([
    ["is_sold", '"is_sold":0', '"is_sold":1'],
    ["is_expired", '"is_sold":0', '"is_expired":1,"is_sold":0'],
    ["is_valid_to_sell", '"is_valid_to_sell":1', '"is_valid_to_sell":0'],
  ])("[TRD-015] The %s flag after Enter is still ignored and sell is sent", async (_flag, from, to) => {
    const stream = contractStream();
    const started = await realServers(stream.handler);
    const result = await trade(
      [...REAL_SELL, "--output", "json"],
      started,
      liveTerminal(async (card) => {
        card.answer();
        stream.send(update("9.47", "-0.53").replace(from, to));
        await new Promise((resolve) => setTimeout(resolve, 100));
        return "y";
      }),
    );
    expect(result.code).toBe(0);
    expect(sells(started.ws)).toHaveLength(1);
  });

  test("[TRD-015] [TSAF-012] No stops the stream and sells nothing", async () => {
    for (const answer of ["n", "", "yeah"]) {
      const stream = contractStream();
      const started = await realServers(stream.handler);
      const result = await trade(
        [...REAL_SELL, "--output", "table"],
        started,
        liveTerminal(async () => answer),
      );
      expect(result.code, answer).toBe(1);
      expect(result.stderr.endsWith("\nCancelled. Nothing was traded.\n"), answer).toBe(true);
      await vi.waitFor(() => expect(forgets(started.ws)).toEqual([expect.objectContaining({ forget: "sub-7" })]));
      expect(tradeRequests(started.ws)).toEqual([]);
    }
  });

  test("[TRD-015] Ctrl+C while the contract streams", async () => {
    const stream = contractStream();
    const started = await realServers(stream.handler);
    let asked = false;
    const run = startTrade(
      [...REAL_SELL, "--output", "json"],
      started,
      liveTerminal(async (_card, signal) => ((asked = true), closedBy(signal))),
    );
    await vi.waitFor(() => expect(asked).toBe(true));
    run.interrupt();
    expect(await run.done).toBe(1);
    expect(lastError(run.stderr()).message).toBe("Cancelled. Nothing was traded.");
    await vi.waitFor(() => expect(forgets(started.ws)).toEqual([expect.objectContaining({ forget: "sub-7" })]));
    expect(tradeRequests(started.ws)).toEqual([]);
  });

  test("[TRD-015] Ctrl+C after Enter and before the sell", async () => {
    const stream = contractStream();
    const started = await realServers(stream.handler);
    let entered = false;
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    const run = startTrade(
      [...REAL_SELL, "--output", "table"],
      started,
      liveTerminal(async (card) => {
        card.answer();
        entered = true;
        await held;
        return "y";
      }),
    );
    await vi.waitFor(() => expect(entered).toBe(true));
    run.interrupt();
    release();
    expect(await run.done).toBe(1);
    expect(run.stderr().endsWith("\nCancelled. Nothing was traded.\n")).toBe(true);
    await vi.waitFor(() => expect(forgets(started.ws)).toEqual([expect.objectContaining({ forget: "sub-7" })]));
    expect(tradeRequests(started.ws)).toEqual([]);
  });

  test.each(["n", "yeah"])("[TRD-015] No (%s) after Enter still cancels when the stream also fails", async (typed) => {
    const stream = contractStream();
    const started = await realServers(stream.handler);
    const result = await trade(
      [...REAL_SELL, "--output", "table"],
      started,
      liveTerminal(async (card) => {
        card.answer();
        stream.send(JSON.stringify({ error: { code: "ContractNotFound", message: "Contract not found." }, msg_type: "proposal_open_contract" }));
        await new Promise((resolve) => setTimeout(resolve, 100));
        return typed;
      }),
    );
    expect(result.code).toBe(1);
    expect(result.stderr.endsWith("\nCancelled. Nothing was traded.\n")).toBe(true);
    expect(tradeRequests(started.ws)).toEqual([]);
  });

  test("[TRD-015] Ctrl+C after Enter still cancels when the stream also fails", async () => {
    const stream = contractStream();
    const started = await realServers(stream.handler);
    let entered = false;
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    const run = startTrade(
      [...REAL_SELL, "--output", "table"],
      started,
      liveTerminal(async (card) => {
        card.answer();
        stream.send(JSON.stringify({ error: { code: "ContractNotFound", message: "Contract not found." }, msg_type: "proposal_open_contract" }));
        entered = true;
        await held;
        return "y";
      }),
    );
    await vi.waitFor(() => expect(entered).toBe(true));
    await new Promise((resolve) => setTimeout(resolve, 50));
    run.interrupt();
    release();
    expect(await run.done).toBe(1);
    expect(run.stderr().endsWith("\nCancelled. Nothing was traded.\n")).toBe(true);
    expect(tradeRequests(started.ws)).toEqual([]);
  });

  test("[TRD-015] A stream error after the sell is written changes nothing", async () => {
    const run = async (late: boolean) => {
      const stream = contractStream();
      const handler: StubHandler = (request, socket, text) => {
        if (late && "sell" in request) {
          stream.send(JSON.stringify({ error: { code: "ContractNotFound", message: "Contract not found." }, msg_type: "proposal_open_contract" }));
        }
        stream.handler(request, socket, text);
      };
      const started = await realServers(handler);
      const result = await trade(
        [...REAL_SELL, "--output", "json"],
        started,
        liveTerminal(async () => "y"),
      );
      expect(sells(started.ws)).toHaveLength(1);
      return result;
    };
    const quiet = await run(false);
    const result = await run(true);
    expect(result.code).toBe(0);
    expect(result.stdout).toBe(quiet.stdout);
    expect(result.stderr).toBe(quiet.stderr);
  });

  test("[TRD-015] The contract closes while the question waits", async () => {
    const stream = contractStream();
    const started = await realServers(stream.handler);
    let closed = false;
    const result = await trade(
      [...REAL_SELL, "--output", "json"],
      started,
      liveTerminal(async (_card, signal) => {
        stream.send(update("9.50", "-0.50").replace('"is_sold":0', '"is_sold":1'));
        const answer = closedBy(signal);
        answer.catch(() => (closed = true));
        return answer;
      }),
    );
    expect(result.code).toBe(1);
    expect(lastError(result.stderr).message).toBe(CLOSED);
    expect(closed).toBe(true);
    await vi.waitFor(() => expect(forgets(started.ws)).toEqual([expect.objectContaining({ forget: "sub-7" })]));
    expect(tradeRequests(started.ws)).toEqual([]);
  });

  test("[TRD-015] The contract expires while the question waits", async () => {
    const stream = contractStream();
    const started = await realServers(stream.handler);
    let closed = false;
    const result = await trade(
      [...REAL_SELL, "--output", "json"],
      started,
      liveTerminal(async (_card, signal) => {
        stream.send(update("9.50", "-0.50").replace('"is_sold":0', '"is_expired":1,"is_sold":0'));
        const answer = closedBy(signal);
        answer.catch(() => (closed = true));
        return answer;
      }),
    );
    expect(result.code).toBe(1);
    expect(lastError(result.stderr).message).toBe(CLOSED);
    expect(closed).toBe(true);
    await vi.waitFor(() => expect(forgets(started.ws)).toEqual([expect.objectContaining({ forget: "sub-7" })]));
    expect(tradeRequests(started.ws)).toEqual([]);
  });

  test("[TRD-015] The stream fails before the answer", async () => {
    const stream = contractStream();
    const started = await realServers(stream.handler);
    let closed = false;
    const result = await trade(
      [...REAL_SELL, "--output", "json"],
      started,
      liveTerminal(async (_card, signal) => {
        stream.send(JSON.stringify({ error: { code: "ContractNotFound", message: "Contract not found." }, msg_type: "proposal_open_contract" }));
        const answer = closedBy(signal);
        answer.catch(() => (closed = true));
        return answer;
      }),
    );
    expect(result.code).toBe(1);
    expect(lastError(result.stderr)).toEqual({
      code: "api_error",
      message: "Contract not found. Nothing was traded.",
      exitCode: 1,
      apiCode: "ContractNotFound",
    });
    expect(closed).toBe(true);
    expect(tradeRequests(started.ws)).toEqual([]);
  });

  test("[TRD-015] The connection closes before the answer", async () => {
    const stream = contractStream();
    const started = await realServers(stream.handler);
    const result = await trade(
      [...REAL_SELL, "--output", "json"],
      started,
      liveTerminal(async (_card, signal) => (stream.close(), closedBy(signal))),
    );
    expect(result.code).toBe(1);
    expect(lastError(result.stderr).message).toBe("The connection to the Deriv API closed. Nothing was traded.");
    expect(tradeRequests(started.ws)).toEqual([]);
  });

  test("[TRD-015] An update the CLI can't read", async () => {
    const stream = contractStream();
    const started = await realServers(stream.handler);
    const result = await trade(
      [...REAL_SELL, "--output", "json"],
      started,
      liveTerminal(async (_card, signal) => {
        stream.send(update("9.47", "-0.53").replace(`"contract_id":${CONTRACT},"contract_type"`, '"contract_type"'));
        return closedBy(signal);
      }),
    );
    expect(result.code).toBe(1);
    expect(lastError(result.stderr).message).toBe("The Deriv API sent a reply that the CLI can't read. Nothing was traded.");
    await vi.waitFor(() => expect(forgets(started.ws)).toEqual([expect.objectContaining({ forget: "sub-7" })]));
    expect(tradeRequests(started.ws)).toEqual([]);
  });

  test("[TRD-015] An update that isn't an object", async () => {
    const stream = contractStream();
    const started = await realServers(stream.handler);
    const result = await trade(
      [...REAL_SELL, "--output", "json"],
      started,
      liveTerminal(async (_card, signal) => {
        stream.send('{"msg_type":"proposal_open_contract","proposal_open_contract":null,"subscription":{"id":"sub-7"}}');
        return closedBy(signal);
      }),
    );
    expect(result.code).toBe(1);
    expect(lastError(result.stderr).message).toMatch(/Nothing was traded\.$/);
    await vi.waitFor(() => expect(forgets(started.ws)).toEqual([expect.objectContaining({ forget: "sub-7" })]));
    expect(sells(started.ws)).toEqual([]);
  });

  test("[TRD-015] No first update arrives", async () => {
    const started = await realServers(contractStream("MULTUP", null).handler, { timeoutMs: 200 });
    let asked = false;
    const result = await trade(
      [...REAL_SELL, "--output", "json"],
      started,
      liveTerminal(async (_card, signal) => ((asked = true), closedBy(signal))),
    );
    expect(result.code).toBe(1);
    expect(lastError(result.stderr).message).toBe("No reply from the Deriv API within 0.2 seconds. Nothing was traded.");
    expect(asked).toBe(false);
    expect(tradeRequests(started.ws)).toEqual([]);
  });

  test("[TRD-015] A value in an update that isn't plain is left out", async () => {
    const stream = contractStream();
    const started = await realServers(stream.handler);
    let redrawn: readonly string[] = [];
    const result = await trade(
      [...REAL_SELL, "--output", "json"],
      started,
      liveTerminal(async (card) => {
        const next = changed(card);
        stream.send(update('"9.4\\u001b[2K"', "-0.53"));
        redrawn = await next;
        return "y";
      }),
    );
    expect(result.code).toBe(0);
    expect(redrawn).toEqual([
      "REAL MONEY · Account ROT90000002",
      "  Sell contract 250331908408: MULTUP",
      "Sell this contract with real money? (y/N)",
    ]);
    expect(redrawn.join("\n")).not.toContain("\u001b");
    expect(result.stderr).not.toContain("\u001b");
  });

  test("[TRD-015] Each update's own buy_price is used", async () => {
    const stream = contractStream();
    const started = await realServers(stream.handler);
    let redrawn: readonly string[] = [];
    const result = await trade(
      [...REAL_SELL, "--output", "json"],
      started,
      liveTerminal(async (card) => {
        const next = changed(card);
        stream.send(update("1.22", "0.22", "MULTUP", "1.10"));
        redrawn = await next;
        return "y";
      }),
    );
    expect(result.code).toBe(0);
    expect(redrawn).toContain("  You get: about 1.22 USD (market price) · Profit or loss: +0.12 USD");
  });

  test("[TRD-015] A buy_price in an update that isn't plain is left out", async () => {
    const stream = contractStream();
    const started = await realServers(stream.handler);
    let redrawn: readonly string[] = [];
    const result = await trade(
      [...REAL_SELL, "--output", "json"],
      started,
      liveTerminal(async (card) => {
        const next = changed(card);
        stream.send(update("9.47", "-0.53", "MULTUP", '"10.0\\u001b[2K"'));
        redrawn = await next;
        return "y";
      }),
    );
    expect(result.code).toBe(0);
    expect(redrawn).toContain("  You get: about 9.47 USD (market price)");
    expect(redrawn.join("\n")).not.toContain("Profit or loss");
    expect(result.stderr).not.toContain("\u001b");
  });

  test("[TRD-015] No live card keeps a single read", async () => {
    const started = await realServers(contractStream("CALL").handler);
    writeConfig(started, { real_trading: true, allow_real_with_yes: true });
    const terminal = {
      auth: {
        terminal: { stdin: true, stderr: true },
        prompts: {
          ...testAuth().prompts,
          confirmTrade: async () => "y",
          confirmTradeLive: async () => Promise.reject(new Error("No live question here.")),
        },
      },
    };
    for (const argv of [
      ["sell", CONTRACT],
      [...REAL_SELL, "--yes"],
      [...REAL_SELL, "--price", "12"],
      ["update", CONTRACT, "--take-profit", "5", "--account", "ROT90000002"],
    ]) {
      const result = await trade([...argv, "--output", "json"], started, terminal);
      expect(result.code, argv.join(" ")).toBe(0);
    }
    expect(subscribed(started.ws)).toEqual([]);
    expect(forgets(started.ws)).toEqual([]);
  });

  test("[TRD-016] A Multiplier with --price gets the live market-price card", async () => {
    const stream = contractStream();
    const started = await realServers(stream.handler);
    let shown: readonly string[] = [];
    const result = await trade(
      [...REAL_SELL, "--price", "12", "--output", "json"],
      started,
      liveTerminal(async (card) => ((shown = card.lines), "y")),
    );
    expect(result.code).toBe(0);
    expect(subscribed(started.ws)).toHaveLength(1);
    expect(shown.some((line) => line.includes("You get: at least"))).toBe(false);
    expect(shown).toContain("  --price doesn't apply to this contract type: it sells at the market price.");
    expect(sells(started.ws)).toEqual([expect.stringMatching(new RegExp(`^\\{"sell":${CONTRACT},"price":12,"req_id":\\d+\\}$`))]);
  });

  test("[TRD-016] Each market-price contract type gets the live card", async () => {
    for (const type of ["MULTDOWN", "ACCU"]) {
      const started = await realServers(contractStream(type).handler);
      let shown: readonly string[] = [];
      const result = await trade(
        [...REAL_SELL, "--price", "12", "--output", "json"],
        started,
        liveTerminal(async (card) => ((shown = card.lines), "y")),
      );
      expect(result.code, type).toBe(0);
      expect(subscribed(started.ws), type).toHaveLength(1);
      expect(
        shown.some((line) => line.includes("You get: at least")),
        type,
      ).toBe(false);
    }
  });

  test("[TRD-015] [TRD-016] Turbos and Vanillas with --price keep the fixed card", async () => {
    for (const type of ["TURBOSLONG", "TURBOSSHORT", "VANILLALONGCALL", "VANILLALONGPUT"]) {
      const started = await realServers(contractStream(type).handler);
      const asked: string[] = [];
      const result = await trade([...REAL_SELL, "--price", "12", "--output", "json"], started, {
        auth: {
          terminal: { stdin: true, stderr: true },
          prompts: {
            ...testAuth().prompts,
            confirmTrade: async (message: string) => (asked.push(message), "y"),
            confirmTradeLive: async () => Promise.reject(new Error("No live question here.")),
          },
        },
      });
      expect(result.code, type).toBe(0);
      expect(result.stderr, type).toContain("  You get: at least 12.00 USD\n");
      expect(result.stderr, type).not.toContain("--price doesn't apply");
      expect(asked, type).toEqual(["Sell this contract with real money? (y/N)"]);
      expect(subscribed(started.ws), type).toEqual([]);
      expect(forgets(started.ws), type).toEqual([]);
      expect(sells(started.ws), type).toEqual([expect.stringMatching(/"price":12,/)]);
    }
  });

  test("[TRD-016] A binary contract, or a contract type that isn't plain, with --price keeps the fixed card", async () => {
    for (const type of ["CALL", "CA\\u001b[2KLL"]) {
      const started = await realServers(contractStream(type).handler);
      const asked: string[] = [];
      const result = await trade([...REAL_SELL, "--price", "12", "--output", "json"], started, {
        auth: {
          terminal: { stdin: true, stderr: true },
          prompts: {
            ...testAuth().prompts,
            confirmTrade: async (message: string) => (asked.push(message), "y"),
            confirmTradeLive: async () => Promise.reject(new Error("No live question here.")),
          },
        },
      });
      expect(result.code, type).toBe(0);
      expect(result.stderr, type).toContain("  You get: at least 12.00 USD\n");
      expect(result.stderr, type).not.toContain("\u001b");
      expect(asked, type).toEqual(["Sell this contract with real money? (y/N)"]);
      expect(subscribed(started.ws), type).toEqual([]);
      expect(sells(started.ws), type).toEqual([expect.stringMatching(/"price":12,/)]);
    }
  });

  test("[TRD-016] Demo sell with --price on a Multiplier", async () => {
    const started = await servers({ ws: contractStream().handler });
    const result = await trade(["sell", CONTRACT, "--price", "9.50", "--output", "json"], started);
    expect(result.code).toBe(0);
    expect(result.stderr).not.toContain("REAL MONEY");
    expect(started.ws.requests).toEqual([`{"sell":${CONTRACT},"price":9.50,"req_id":1}`]);
  });
  test("[TRD-019] --price 0 gets the live market-price card on every contract type", async () => {
    for (const type of ["CALL", "MULTUP"]) {
      for (const price of ["0", "0.00"]) {
        const started = await realServers(contractStream(type).handler);
        let shown: readonly string[] = [];
        const result = await trade(
          [...REAL_SELL, "--price", price, "--output", "json"],
          started,
          liveTerminal(async (card) => ((shown = card.lines), "y")),
        );
        const name = `${type} --price ${price}`;
        expect(result.code, name).toBe(0);
        expect(subscribed(started.ws), name).toHaveLength(1);
        expect(shown, name).toContain("  You get: about 9.43 USD (market price) · Profit or loss: -0.57 USD");
        expect(shown.join("\n"), name).not.toContain("--price doesn't apply");
        expect(shown.join("\n"), name).not.toContain("You get: at least");
        expect(sells(started.ws), name).toEqual([
          expect.stringMatching(new RegExp(`^\\{"sell":${CONTRACT},"price":${price.replace(".", "\\.")},"req_id":\\d+\\}$`)),
        ]);
      }
    }
  });

  test("[TRD-019] A tiny non-zero --price on a binary contract keeps the fixed minimum-price card", async () => {
    const tiny = `0.${"0".repeat(400)}1`;
    const started = await realServers(contractStream("CALL").handler);
    const asked: string[] = [];
    const terminal = liveTerminal(async () => Promise.reject(new Error("No live question here.")));
    terminal.auth.prompts.confirmTrade = async (message: string) => (asked.push(message), "y");
    const result = await trade([...REAL_SELL, "--price", tiny, "--output", "json"], started, terminal);
    expect(result.code).toBe(0);
    expect(result.stderr).toContain("  You get: at least ");
    expect(asked).toEqual(["Sell this contract with real money? (y/N)"]);
    expect(subscribed(started.ws)).toEqual([]);
    expect(sells(started.ws)).toEqual([expect.stringContaining(`"price":${tiny},`)]);
  });

  describe("while the contract can't be sold", () => {
    type Seen = { lines: readonly string[]; answerable: boolean | undefined };
    const VALIDATION = "Resale of this contract is not offered.";
    const DURING_CANCELLATION = "Sell is available once your contract is worth more than your stake.";
    const NOT_NOW = "You can't sell this contract right now.";
    const QUESTION = "Sell this contract with real money? (y/N)";
    /** An update whose contract can't be sold, during deal cancellation or not, carrying the API's own reason. */
    const held = (cancellable: boolean, bid = "9.43", profit = "-0.57", buy = "10.00") =>
      update(bid, profit, "MULTUP", buy).replace(
        '"is_valid_to_sell":1',
        `"is_valid_to_sell":0,"is_valid_to_cancel":${cancellable ? 1 : 0},"validation_error":"${VALIDATION}","validation_error_code":"ContractSellValidationError"`,
      );

    test("[TRD-020] During deal cancellation the card shows DTrader's line and no question", async () => {
      const stream = contractStream("MULTUP", held(true));
      const started = await realServers(stream.handler);
      let first: Seen = { lines: [], answerable: undefined };
      const result = await trade(
        [...REAL_SELL, "--output", "json"],
        started,
        liveTerminal(async (card) => {
          first = { lines: card.lines, answerable: card.answerable };
          const next = changed(card);
          stream.send(update("9.47", "-0.53"));
          await next;
          return "y";
        }),
      );
      expect(result.code).toBe(0);
      expect(first.answerable).toBe(false);
      expect(first.lines.slice(2)).toEqual(["  Profit or loss: -0.57 USD", DURING_CANCELLATION]);
      expect(first.lines.join("\n")).not.toContain("You get");
      expect(first.lines.join("\n")).not.toContain(VALIDATION);
      expect(result.stderr).not.toContain(VALIDATION);
      expect(sells(started.ws)).toEqual([expect.stringMatching(/"price":0,/)]);
    });

    test("[TRD-020] Not sellable during deal cancellation counts the fee", async () => {
      const stream = contractStream("MULTUP", held(true, "0.95", "-0.05", "1.10"));
      const started = await realServers(stream.handler);
      let first: Seen = { lines: [], answerable: undefined };
      const result = await trade(
        [...REAL_SELL, "--output", "json"],
        started,
        liveTerminal(async (card) => {
          first = { lines: card.lines, answerable: card.answerable };
          const next = changed(card);
          stream.send(update("9.47", "-0.53"));
          await next;
          return "y";
        }),
      );
      expect(result.code).toBe(0);
      expect(first.answerable).toBe(false);
      expect(first.lines.slice(-2)).toEqual(["  Profit or loss: -0.15 USD", DURING_CANCELLATION]);
    });

    test("[TRD-020] Outside deal cancellation the card shows the generic line", async () => {
      const stream = contractStream("MULTUP", held(false));
      const started = await realServers(stream.handler);
      let first: Seen = { lines: [], answerable: undefined };
      const result = await trade(
        [...REAL_SELL, "--price", "12", "--output", "json"],
        started,
        liveTerminal(async (card) => {
          first = { lines: card.lines, answerable: card.answerable };
          const next = changed(card);
          stream.send(update("9.47", "-0.53"));
          await next;
          return "y";
        }),
      );
      expect(result.code).toBe(0);
      expect(first.answerable).toBe(false);
      expect(first.lines.slice(2)).toEqual([
        "  Profit or loss: -0.57 USD",
        "  --price doesn't apply to this contract type: it sells at the market price.",
        NOT_NOW,
      ]);
      expect(first.lines.join("\n")).not.toContain(VALIDATION);
    });

    test("[TRD-020] Enter and typed y while the question is hidden send nothing; y after it comes back sells", async () => {
      const stream = contractStream("MULTUP", held(true));
      const started = await realServers(stream.handler);
      const input = new PassThrough();
      let written = "";
      const output = new Writable({
        write(chunk: Buffer, _encoding, callback) {
          written += chunk.toString();
          callback();
        },
      });
      const shown = () => stripVTControlCharacters(written);
      const run = startTrade([...REAL_SELL, "--output", "json"], started, {
        auth: {
          terminal: { stdin: true, stderr: true },
          prompts: {
            ...testAuth().prompts,
            confirmTradeLive: (card: LiveCard, signal: AbortSignal) => liveTradePrompt({ card }, { input, output, signal }),
          },
        },
      });
      await vi.waitFor(() => expect(shown()).toContain(DURING_CANCELLATION));
      input.write("y\r");
      input.write("\r");
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(tradeRequests(started.ws)).toEqual([]);
      expect(shown()).not.toContain(QUESTION);
      stream.send(update("9.47", "-0.53"));
      await vi.waitFor(() => expect(shown()).toContain(QUESTION));
      input.write("y\r");
      expect(await run.done).toBe(0);
      expect(sells(started.ws)).toEqual([expect.stringMatching(new RegExp(`^\\{"sell":${CONTRACT},"price":0,"req_id":\\d+\\}$`))]);
      await vi.waitFor(() => expect(forgets(started.ws)).toEqual([expect.objectContaining({ forget: "sub-7" })]));
    });

    test("[TRD-020] The question hides again when the contract can't be sold any more", async () => {
      const stream = contractStream();
      const started = await realServers(stream.handler);
      let hidden: Seen = { lines: [], answerable: undefined };
      const result = await trade(
        [...REAL_SELL, "--output", "json"],
        started,
        liveTerminal(async (card) => {
          expect(card.answerable).not.toBe(false);
          let next = changed(card);
          stream.send(held(false, "9.40", "-0.60"));
          await next;
          hidden = { lines: card.lines, answerable: card.answerable };
          next = changed(card);
          stream.send(update("9.47", "-0.53"));
          await next;
          expect(card.answerable).not.toBe(false);
          expect(card.lines).toContain(PRICE_LINE);
          return "y";
        }),
      );
      expect(result.code).toBe(0);
      expect(hidden.answerable).toBe(false);
      expect(hidden.lines.slice(2)).toEqual(["  Profit or loss: -0.60 USD", NOT_NOW]);
      expect(sells(started.ws)).toHaveLength(1);
    });

    test("[TRD-020] Ctrl+C while the question is hidden cancels", async () => {
      const stream = contractStream("MULTUP", held(true));
      const started = await realServers(stream.handler);
      let asked = false;
      const run = startTrade(
        [...REAL_SELL, "--output", "json"],
        started,
        liveTerminal(async (card, signal) => ((asked = card.answerable === false), closedBy(signal))),
      );
      await vi.waitFor(() => expect(asked).toBe(true));
      run.interrupt();
      expect(await run.done).toBe(1);
      expect(lastError(run.stderr()).message).toBe("Cancelled. Nothing was traded.");
      await vi.waitFor(() => expect(forgets(started.ws)).toEqual([expect.objectContaining({ forget: "sub-7" })]));
      expect(tradeRequests(started.ws)).toEqual([]);
    });

    test("[TRD-020] An is_valid_to_sell that isn't plain counts as sellable", async () => {
      const stream = contractStream("MULTUP", update("9.43", "-0.57").replace('"is_valid_to_sell":1', '"is_valid_to_sell":"0"'));
      const started = await realServers(stream.handler);
      let first: Seen = { lines: [], answerable: undefined };
      const result = await trade(
        [...REAL_SELL, "--output", "json"],
        started,
        liveTerminal(async (card) => ((first = { lines: card.lines, answerable: card.answerable }), "y")),
      );
      expect(result.code).toBe(0);
      expect(first.answerable).not.toBe(false);
      expect(first.lines.at(-1)).toBe(QUESTION);
    });
  });

  describe("the cancel card", () => {
    const REAL_CANCEL = ["cancel", CONTRACT, "--account", "ROT90000002"];
    const ENDED = `The deal cancellation period for contract ${CONTRACT} has ended, so nothing was sent.`;
    /** A Multipliers contract in its deal cancellation period, at the server time `spot`. */
    const cancellable = (spot = "1762430400", valid = "1") =>
      contract("MULTUP", "9.43", "-0.57")
        .replace('"buy_price":10.00', '"buy_price":10.45,"cancellation":{"ask_price":0.45,"date_expiry":1762430700}')
        .replace('"current_spot_time":1762430400', `"current_spot_time":${spot}`)
        .replace('"is_valid_to_sell":1', `"is_valid_to_sell":0,"is_valid_to_cancel":${valid}`);
    const cancelUpdate = (spot = "1762430400", valid = "1") => cancellable(spot, valid).replace(/}\s*$/, ',"subscription":{"id":"sub-7"}}');
    const cancelStream = (first: string | null = cancelUpdate()) => contractStream("MULTUP", first, cancellable());
    const cancels = (ws: WsStub) => ws.requests.filter((text) => text.startsWith('{"cancel"'));

    test("[TRD-021] Yes after updates cancels", async () => {
      const stream = cancelStream();
      const started = await realServers(stream.handler);
      let first: readonly string[] = [];
      let answered: readonly string[] = [];
      const result = await trade(
        [...REAL_CANCEL, "--output", "json"],
        started,
        liveTerminal(async (card) => {
          first = card.lines;
          const next = changed(card);
          stream.send(cancelUpdate("1762430401"));
          await next;
          answered = card.lines;
          return "y";
        }),
      );
      expect(result.code).toBe(0);
      expect(first).toEqual([
        "REAL MONEY · Account ROT90000002",
        `  Cancel contract ${CONTRACT}: MULTUP`,
        "  Deal cancellation returns your stake: 10.00 USD",
        "  Cancel: 05:00 left",
        "Cancel this contract? (y/N)",
      ]);
      expect(answered[3]).toBe("  Cancel: 04:59 left");
      await vi.waitFor(() => expect(sessionKeys(started.ws)).toEqual(["proposal_open_contract", "proposal_open_contract", "cancel", "forget"]));
      expect(subscribed(started.ws)).toHaveLength(1);
      expect(cancels(started.ws)).toEqual([expect.stringMatching(new RegExp(`^\\{"cancel":${CONTRACT},"req_id":\\d+\\}$`))]);
      expect(forgets(started.ws)).toEqual([expect.objectContaining({ forget: "sub-7" })]);
    });

    test("[TRD-021] The time left uses the server's time and stops at 00:00", async () => {
      const stream = cancelStream();
      const started = await realServers(stream.handler);
      let late: readonly string[] = [];
      const result = await trade(
        [...REAL_CANCEL, "--output", "json"],
        started,
        liveTerminal(async (card) => {
          const next = changed(card);
          stream.send(cancelUpdate("1762430800"));
          late = await next;
          return "y";
        }),
      );
      expect(result.code).toBe(0);
      expect(late[3]).toBe("  Cancel: 00:00 left");
    });

    test("[TRD-021] No time left line without date_expiry or current_spot_time", async () => {
      const changes: [string, string][] = [
        [',"date_expiry":1762430700', ""],
        ['"current_spot_time":1762430400,', ""],
        ['"current_spot_time":1762430400', '"current_spot_time":"1762430400"'],
      ];
      for (const [from, to] of changes) {
        const stream = cancelStream(cancelUpdate().replace(from, to));
        const started = await realServers(stream.handler);
        let shown: readonly string[] = [];
        const result = await trade(
          [...REAL_CANCEL, "--output", "json"],
          started,
          liveTerminal(async (card) => ((shown = card.lines), "y")),
        );
        expect(result.code, from).toBe(0);
        expect(shown.join("\n"), from).not.toContain("Cancel:");
        expect(shown[2], from).toBe("  Deal cancellation returns your stake: 10.00 USD");
      }
    });

    test("[TRD-022] The deal cancellation period ends while the question waits", async () => {
      const stream = cancelStream();
      const started = await realServers(stream.handler);
      let closed = false;
      const result = await trade(
        [...REAL_CANCEL, "--output", "table"],
        started,
        liveTerminal(async (_card, signal) => {
          stream.send(cancelUpdate("1762430700", "0"));
          const answer = closedBy(signal);
          answer.catch(() => (closed = true));
          return answer;
        }),
      );
      expect(result.code).toBe(1);
      expect(result.stderr.trimEnd().split("\n").at(-1)).toBe(`Error: ${ENDED}`);
      expect(result.stderr).not.toContain("Nothing was traded.");
      expect(closed).toBe(true);
      await vi.waitFor(() => expect(forgets(started.ws)).toEqual([expect.objectContaining({ forget: "sub-7" })]));
      expect(tradeRequests(started.ws)).toEqual([]);
    });

    test("[TRD-022] The deal cancellation period has ended on the first update", async () => {
      const stream = cancelStream(cancelUpdate("1762430700", "0"));
      const started = await realServers(stream.handler);
      let asked = false;
      const result = await trade(
        [...REAL_CANCEL, "--output", "json"],
        started,
        liveTerminal(async (_card, signal) => ((asked = true), closedBy(signal))),
      );
      expect(result.code).toBe(1);
      expect(lastError(result.stderr).message).toBe(ENDED);
      expect(asked).toBe(false);
      await vi.waitFor(() => expect(forgets(started.ws)).toEqual([expect.objectContaining({ forget: "sub-7" })]));
      expect(tradeRequests(started.ws)).toEqual([]);
    });

    test("[TRD-021] The contract closes while the cancel question waits", async () => {
      const stream = cancelStream();
      const started = await realServers(stream.handler);
      const result = await trade(
        [...REAL_CANCEL, "--output", "json"],
        started,
        liveTerminal(async (_card, signal) => {
          stream.send(cancelUpdate().replace('"is_sold":0', '"is_sold":1'));
          return closedBy(signal);
        }),
      );
      expect(result.code).toBe(1);
      expect(lastError(result.stderr).message).toBe(CLOSED);
      await vi.waitFor(() => expect(forgets(started.ws)).toEqual([expect.objectContaining({ forget: "sub-7" })]));
      expect(tradeRequests(started.ws)).toEqual([]);
    });

    test("[TRD-021] The stream fails before the cancel answer", async () => {
      const stream = cancelStream();
      const started = await realServers(stream.handler);
      const result = await trade(
        [...REAL_CANCEL, "--output", "json"],
        started,
        liveTerminal(async (_card, signal) => {
          stream.send(JSON.stringify({ error: { code: "ContractNotFound", message: "Contract not found." }, msg_type: "proposal_open_contract" }));
          return closedBy(signal);
        }),
      );
      expect(result.code).toBe(1);
      expect(lastError(result.stderr)).toMatchObject({
        code: "api_error",
        message: "Contract not found. Nothing was traded.",
        apiCode: "ContractNotFound",
      });
      expect(tradeRequests(started.ws)).toEqual([]);
    });

    test("[TRD-021] The stream fails after Enter", async () => {
      const stream = cancelStream();
      const started = await realServers(stream.handler);
      const result = await trade(
        [...REAL_CANCEL, "--output", "json"],
        started,
        liveTerminal(async (card) => {
          card.answer();
          stream.send(JSON.stringify({ error: { code: "ContractNotFound", message: "Contract not found." }, msg_type: "proposal_open_contract" }));
          await new Promise((resolve) => setTimeout(resolve, 100));
          return "y";
        }),
      );
      expect(result.code).toBe(1);
      expect(lastError(result.stderr)).toEqual({
        code: "api_error",
        message: "Contract not found. Nothing was traded.",
        exitCode: 1,
        apiCode: "ContractNotFound",
      });
      expect(cancels(started.ws)).toEqual([]);
      expect(forgets(started.ws)).toEqual([]);
    });

    test.each(["n", "yeah"])("[TRD-021] No (%s) after Enter still cancels when the stream also fails", async (typed) => {
      const stream = cancelStream();
      const started = await realServers(stream.handler);
      const result = await trade(
        [...REAL_CANCEL, "--output", "table"],
        started,
        liveTerminal(async (card) => {
          card.answer();
          stream.send(JSON.stringify({ error: { code: "ContractNotFound", message: "Contract not found." }, msg_type: "proposal_open_contract" }));
          await new Promise((resolve) => setTimeout(resolve, 100));
          return typed;
        }),
      );
      expect(result.code).toBe(1);
      expect(result.stderr.endsWith("\nCancelled. Nothing was traded.\n")).toBe(true);
      expect(tradeRequests(started.ws)).toEqual([]);
    });

    test("[TRD-021] Ctrl+C after Enter still cancels when the stream also fails", async () => {
      const stream = cancelStream();
      const started = await realServers(stream.handler);
      let entered = false;
      let release = () => {};
      const held = new Promise<void>((resolve) => (release = resolve));
      const run = startTrade(
        [...REAL_CANCEL, "--output", "table"],
        started,
        liveTerminal(async (card) => {
          card.answer();
          stream.send(JSON.stringify({ error: { code: "ContractNotFound", message: "Contract not found." }, msg_type: "proposal_open_contract" }));
          entered = true;
          await held;
          return "y";
        }),
      );
      await vi.waitFor(() => expect(entered).toBe(true));
      await new Promise((resolve) => setTimeout(resolve, 50));
      run.interrupt();
      release();
      expect(await run.done).toBe(1);
      expect(run.stderr().endsWith("\nCancelled. Nothing was traded.\n")).toBe(true);
      expect(tradeRequests(started.ws)).toEqual([]);
    });

    test("[TRD-021] A stream error after the cancel is written changes nothing", async () => {
      const run = async (late: boolean) => {
        const stream = cancelStream();
        const handler: StubHandler = (request, socket, text) => {
          if (late && "cancel" in request) {
            stream.send(JSON.stringify({ error: { code: "ContractNotFound", message: "Contract not found." }, msg_type: "proposal_open_contract" }));
          }
          stream.handler(request, socket, text);
        };
        const started = await realServers(handler);
        const result = await trade(
          [...REAL_CANCEL, "--output", "json"],
          started,
          liveTerminal(async () => "y"),
        );
        expect(cancels(started.ws)).toHaveLength(1);
        return result;
      };
      const quiet = await run(false);
      const result = await run(true);
      expect(result.code).toBe(0);
      expect(result.stdout).toBe(quiet.stdout);
      expect(result.stderr).toBe(quiet.stderr);
    });

    test("[TRD-021] Ctrl+C while the cancel card streams", async () => {
      const stream = cancelStream();
      const started = await realServers(stream.handler);
      let asked = false;
      const run = startTrade(
        [...REAL_CANCEL, "--output", "json"],
        started,
        liveTerminal(async (_card, signal) => ((asked = true), closedBy(signal))),
      );
      await vi.waitFor(() => expect(asked).toBe(true));
      run.interrupt();
      expect(await run.done).toBe(1);
      expect(lastError(run.stderr()).message).toBe("Cancelled. Nothing was traded.");
      await vi.waitFor(() => expect(forgets(started.ws)).toEqual([expect.objectContaining({ forget: "sub-7" })]));
      expect(tradeRequests(started.ws)).toEqual([]);
    });

    test("[TRD-021] [TSAF-012] No at the cancel card stops the stream and cancels nothing", async () => {
      const stream = cancelStream();
      const started = await realServers(stream.handler);
      const result = await trade(
        [...REAL_CANCEL, "--output", "table"],
        started,
        liveTerminal(async () => "n"),
      );
      expect(result.code).toBe(1);
      expect(result.stderr.endsWith("\nCancelled. Nothing was traded.\n")).toBe(true);
      await vi.waitFor(() => expect(forgets(started.ws)).toEqual([expect.objectContaining({ forget: "sub-7" })]));
      expect(tradeRequests(started.ws)).toEqual([]);
    });

    const NO_DEAL_CANCELLATION = `Contract ${CONTRACT} doesn't include deal cancellation, so it can't be cancelled. Nothing was sent.`;
    /** Builds a Multipliers contract with no deal cancellation whose `is_valid_to_cancel` is `valid` (raw JSON), or missing when `null`. */
    const withoutDealCancellation = (valid: string | null = "0") =>
      contract("MULTUP", "9.43", "-0.57").replace(
        '"is_valid_to_sell":1',
        `"is_valid_to_sell":1${valid === null ? "" : `,"is_valid_to_cancel":${valid}`}`,
      );
    /** A terminal that records each fixed question and answers `y`, and fails on a live one. */
    const fixedTerminal = () => {
      const asked: string[] = [];
      const terminal = liveTerminal(async () => Promise.reject(new Error("No live question here.")));
      terminal.auth.prompts.confirmTrade = async (message: string) => (asked.push(message), "y");
      return { terminal, asked };
    };
    /** A terminal that records whether any question was asked. */
    const unaskedTerminal = () => {
      const state = { asked: false };
      const terminal = liveTerminal(async () => ((state.asked = true), Promise.reject(new Error("No live question here."))));
      terminal.auth.prompts.confirmTrade = async () => ((state.asked = true), "y");
      return { terminal, state };
    };

    test("[TRD-021] A contract with no deal cancellation keeps the fixed card", async () => {
      const started = await realServers(contractStream("MULTUP", null, withoutDealCancellation("1")).handler);
      const { terminal, asked } = fixedTerminal();
      const result = await trade([...REAL_CANCEL, "--output", "json"], started, terminal);
      expect(result.code).toBe(0);
      expect(asked).toEqual(["Cancel this contract? (y/N)"]);
      expect(result.stderr).toContain(`  Cancel contract ${CONTRACT}: MULTUP`);
      expect(result.stderr).not.toContain("Cancel: ");
      expect(result.stderr).not.toContain("deal cancellation period");
      expect(sessionKeys(started.ws)).toEqual(["proposal_open_contract", "cancel"]);
      expect(subscribed(started.ws)).toEqual([]);
      expect(forgets(started.ws)).toEqual([]);
    });

    test("[TRD-024] No deal cancellation stops before the card", async () => {
      const started = await realServers(contractStream("MULTUP", null, withoutDealCancellation()).handler);
      const { terminal, state } = unaskedTerminal();
      const result = await trade([...REAL_CANCEL, "--output", "table"], started, terminal);
      expect(result.code).toBe(1);
      expect(state.asked).toBe(false);
      expect(result.stderr).not.toContain("Cancel contract");
      expect(result.stderr.trimEnd().split("\n").at(-1)).toBe(`Error: ${NO_DEAL_CANCELLATION}`);
      expect(sessionKeys(started.ws)).toEqual(["proposal_open_contract"]);
      expect(subscribed(started.ws)).toEqual([]);
      expect(forgets(started.ws)).toEqual([]);
      expect(cancels(started.ws)).toEqual([]);
    });

    test("[TRD-024] The deal cancellation period has ended before the card", async () => {
      const started = await realServers(contractStream("MULTUP", cancelUpdate(), cancellable("1762430700", "0")).handler);
      const { terminal, state } = unaskedTerminal();
      const result = await trade([...REAL_CANCEL, "--output", "json"], started, terminal);
      expect(result.code).toBe(1);
      expect(lastError(result.stderr).message).toBe(ENDED);
      expect(state.asked).toBe(false);
      expect(sessionKeys(started.ws)).toEqual(["proposal_open_contract"]);
      expect(subscribed(started.ws)).toEqual([]);
      expect(forgets(started.ws)).toEqual([]);
      expect(cancels(started.ws)).toEqual([]);
    });

    test("[TRD-024] A contract that can be cancelled keeps its card", async () => {
      for (const valid of ["1", null, '"0"']) {
        const label = String(valid);
        const started = await realServers(contractStream("MULTUP", null, withoutDealCancellation(valid)).handler);
        const { terminal, asked } = fixedTerminal();
        const result = await trade([...REAL_CANCEL, "--output", "json"], started, terminal);
        expect(result.code, label).toBe(0);
        expect(asked, label).toEqual(["Cancel this contract? (y/N)"]);
        expect(result.stderr, label).toContain(`  Cancel contract ${CONTRACT}: MULTUP`);
        expect(result.stderr, label).not.toContain("Cancel: ");
        expect(result.stderr, label).not.toContain("deal cancellation period");
        expect(sessionKeys(started.ws), label).toEqual(["proposal_open_contract", "cancel"]);
        expect(subscribed(started.ws), label).toEqual([]);
        expect(forgets(started.ws), label).toEqual([]);
      }
    });

    test("[TRD-024] A cancellable contract with deal cancellation keeps the live card", async () => {
      const stream = contractStream("MULTUP", cancelUpdate("1762430400", "1"), cancellable("1762430400", "1"));
      const started = await realServers(stream.handler);
      let shown: readonly string[] = [];
      const result = await trade(
        [...REAL_CANCEL, "--output", "json"],
        started,
        liveTerminal(async (card) => ((shown = card.lines), "y")),
      );
      expect(result.code).toBe(0);
      expect(shown).toContain("  Cancel: 05:00 left");
      expect(subscribed(started.ws)).toEqual([expect.objectContaining({ proposal_open_contract: 1, subscribe: 1 })]);
    });

    test("[TRD-024] Demo, --yes and no terminal get the API's refusal", async () => {
      const refused = stubWith({ cancel: apiError("DealCancellationNotBought", "This contract doesn't include deal cancellation.") });
      const runs: [string[], CliOptions][] = [
        [["cancel", CONTRACT], {}],
        [[...REAL_CANCEL, "--yes"], { auth: { terminal: { stdin: true, stderr: true } } }],
        [[...REAL_CANCEL, "--yes"], { auth: { terminal: { stdin: false, stderr: false } } }],
      ];
      for (const [argv, extra] of runs) {
        const label = argv.join(" ");
        const started = await servers({ ws: refused });
        writeConfig(started, { real_trading: true, allow_real_with_yes: true });
        const result = await trade([...argv, "--output", "json"], started, extra);
        expect(result.code, label).toBe(1);
        expect(lastError(result.stderr), label).toMatchObject({ code: "api_error", apiCode: "DealCancellationNotBought" });
        expect(
          sentRequests(started.ws).filter((request) => "proposal_open_contract" in request),
          label,
        ).toEqual([]);
        expect(cancels(started.ws), label).toHaveLength(1);
      }
    });

    test("[TRD-021] Demo and --yes keep the plain cancel", async () => {
      const started = await realServers(cancelStream().handler);
      writeConfig(started, { real_trading: true, allow_real_with_yes: true });
      const terminal = liveTerminal(async () => Promise.reject(new Error("No live question here.")));
      for (const argv of [
        ["cancel", CONTRACT],
        [...REAL_CANCEL, "--yes"],
      ]) {
        const result = await trade([...argv, "--output", "json"], started, terminal);
        expect(result.code, argv.join(" ")).toBe(0);
      }
      expect(subscribed(started.ws)).toEqual([]);
      expect(forgets(started.ws)).toEqual([]);
      expect(sentRequests(started.ws).filter((request) => "proposal_open_contract" in request)).toEqual([]);
    });
  });
});

describe("secrets in trade replies and cards", () => {
  const MOVES: [string[], Record<string, string>][] = [
    [BUY, { buy: "longcode" }],
    [["sell", CONTRACT], { sell: "reference_id" }],
    [["cancel", CONTRACT], { cancel: "reference_id" }],
    [["update", CONTRACT, "--take-profit", "5"], { contract_update: "display_name" }],
  ];
  const READS: [string[], Record<string, string>][] = [
    [[...BUY, "--dry-run"], { proposal: "longcode" }],
    [["update", CONTRACT, "--history"], { contract_update_history: "display_name" }],
  ];
  const COMMANDS = [...MOVES, ...READS];
  const TRADE_NOTE =
    "The trade went through, but the Deriv API's reply holds a secret, so the CLI won't print it. Run `deriv portfolio` or `deriv statement` to see it.\n";

  test.each(LEAK_CASES)("[CRED-006] [ASES-005] a trade that went through exits 0 with a note and no reply holding %s", async (_label, leak) => {
    for (const [argv, fields] of MOVES) {
      for (const format of FORMATS) {
        let origin = "";
        const started = await startAccountServers({
          ws: injecting(fixtureReplies, fields, () => leak.text(origin)),
          ...(leak.otpUrl && { otpUrl: leak.otpUrl }),
        });
        origin = new URL(started.ws.url).origin.replace(/^http/, "ws");
        const result = await trade([...argv, "--output", format], started);
        const name = `${argv.join(" ")} ${format}`;
        expect(result.code, name).toBe(0);
        expect(result.stdout, name).toBe("");
        expect(result.stderr, name).toContain(TRADE_NOTE);
        expect(result.stderr, name).not.toContain(HOLDS_SECRET);
        expect(result.stderr, name).not.toContain(leak.text(origin));
        await closeAccountServers();
      }
    }
  });

  test.each(LEAK_CASES)("[CRED-006] [ASES-005] no trade dry run or history prints a reply holding %s", async (_label, leak) => {
    for (const [argv, fields] of READS) {
      for (const format of FORMATS) {
        let origin = "";
        const started = await startAccountServers({
          ws: injecting(fixtureReplies, fields, () => leak.text(origin)),
          ...(leak.otpUrl && { otpUrl: leak.otpUrl }),
        });
        origin = new URL(started.ws.url).origin.replace(/^http/, "ws");
        const result = await trade([...argv, "--output", format], started);
        const name = `${argv.join(" ")} ${format}`;
        expect(result.code, name).toBe(1);
        expect(result.stdout, name).toBe("");
        expect(result.stderr, name).toContain(HOLDS_SECRET);
        expect(result.stderr, name).not.toContain(leak.text(origin));
        await closeAccountServers();
      }
    }
  });

  test.each(FORMATS)(
    "[CRED-006] [ASES-005] no trade command fails on a reply with a stray percent sign or backslash in --output %s",
    async (format) => {
      for (const clean of CLEAN_TEXTS) {
        for (const [argv, fields] of COMMANDS) {
          const name = `${argv.join(" ")} ${clean}`;
          const started = await startAccountServers({ ws: injecting(fixtureReplies, fields, () => clean) });
          const result = await trade([...argv, "--output", format], started);
          expect(result.code, name).toBe(0);
          expect(
            [clean, asPrinted(clean, "json")].some((form) => result.stdout.includes(form)),
            name,
          ).toBe(true);
          await closeAccountServers();
        }
      }
    },
  );

  test.each(LEAK_CASES)("[CRED-006] [ASES-005] trade watch keeps the clean updates and drops the update holding %s", async (_label, leak) => {
    for (const format of FORMATS) {
      let origin = "";
      const dirty = injecting(fixtureReplies, { proposal_open_contract: "currency" }, () => leak.text(origin));
      const ws: StubHandler = (request, socket, text) => {
        fixtureReplies(request, socket, text);
        if ("proposal_open_contract" in request && request.subscribe === 1) dirty(request, socket, text);
      };
      const started = await startAccountServers({ ws, ...(leak.otpUrl && { otpUrl: leak.otpUrl }) });
      origin = new URL(started.ws.url).origin.replace(/^http/, "ws");
      const result = await trade(["watch", CONTRACT, "--output", format], started);
      expect(result.code, format).toBe(1);
      expect(result.stdout, format).toContain("USD");
      expect(result.stdout, format).not.toContain(leak.text(origin));
      expect(result.stderr, format).toContain(HOLDS_SECRET);
      expect(result.stderr, format).not.toContain(leak.text(origin));
      await closeAccountServers();
    }
  });

  // A symbol name over 64 characters or with a control character never reaches a card, so the long and the newline forms are left out.
  test.each(LEAK_CASES.filter(([label]) => !/percent-encoded session URL|with a quote/.test(label)))(
    "[CRED-006] [ASES-005] a real-account card whose symbol name holds %s is not written or asked",
    async (_label, leak) => {
      const asked: string[] = [];
      let origin = "";
      const started = await startAccountServers({
        ws: injecting(fixtureReplies, { active_symbols: "underlying_symbol_name" }, () => leak.text(origin)),
        ...(leak.otpUrl && { otpUrl: leak.otpUrl }),
      });
      origin = new URL(started.ws.url).origin.replace(/^http/, "ws");
      writeConfig(started, { real_trading: true });
      const result = await trade([...BUY, "--account", "ROT90000002", "--output", "json"], started, {
        auth: {
          terminal: { stdin: true, stderr: true },
          prompts: {
            confirmTrade: async (message: string) => (asked.push(message), "y"),
            confirmTradeLive: async (card: LiveCard) => (asked.push(...card.lines), card.answer(), "y"),
          },
        },
      });
      expect(result.code).toBe(1);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain(HOLDS_SECRET);
      expect(result.stderr).not.toContain(leak.text(origin));
      expect(asked).toEqual([]);
      expect(tradeRequests(started.ws)).toEqual([]);
    },
  );

  test("[CRED-006] a real-account card whose symbol name has a stray percent sign is written and asked", async () => {
    const asked: string[] = [];
    const started = await startAccountServers({ ws: injecting(fixtureReplies, { active_symbols: "underlying_symbol_name" }, () => CLEAN_TEXT) });
    writeConfig(started, { real_trading: true });
    const result = await trade([...BUY, "--account", "ROT90000002", "--output", "json"], started, {
      auth: {
        terminal: { stdin: true, stderr: true },
        prompts: {
          confirmTrade: async (message: string) => (asked.push(message), "y"),
          confirmTradeLive: async (card: LiveCard) => (asked.push(...card.lines), card.answer(), "y"),
        },
      },
    });
    expect(result.code).toBe(0);
    expect(asked.join("\n")).toContain(CLEAN_TEXT);
  });
});

describe("[TSAF-014] settings are checked again just before sending", () => {
  const ON = { real_trading: true, allow_real_with_yes: true };
  const REAL = ["--account", "ROT90000002"];
  const STATE = "yes-warned.staging.json";
  const CONFIG = "config.staging.json";
  const CANCELLABLE = fixture("proposal-open-contract.json")
    .replace('"buy_price":10.00', '"buy_price":10.45,"cancellation":{"ask_price":0.45,"date_expiry":1762430700}')
    .replace('"is_valid_to_sell":1', '"is_valid_to_sell":0,"is_valid_to_cancel":1');
  const withSubscription = (body: string) => body.replace(/}\s*$/, ',"subscription":{"id":"sub-7"}}');
  const cancellable: StubHandler = (request, socket, text) => {
    if (!("proposal_open_contract" in request)) return fixtureReplies(request, socket, text);
    socket.send(withReqId(request.subscribe === 1 ? withSubscription(CANCELLABLE) : CANCELLABLE, request));
  };
  const quote = (id: string, askPrice: string) =>
    withSubscription(
      fixture("proposal.json").replace('"ask_price":10.00', `"ask_price":${askPrice}`).replace("8f764dfd-f06d-4d86-9e72-c2f6aa89f93d", id),
    );
  const allWarning = (path: string) =>
    "Warning: --yes is placing real-money trades on all your real accounts without\n" +
    "asking. Scripts and AI agents using --yes can lose all the money in these\n" +
    `accounts. To stop it, set allow_real_with_yes to false in ${path}. This\n` +
    "warning shows once.\n";

  const OFF = { config: { real_trading: false }, code: 2, error: "trade_refused", message: /Real-money trading is turned off for ROT90000002/ };
  const UNREADABLE = { config: "not json", code: 1, error: "unexpected_error", message: /isn't valid JSON/ };
  const NO_YES = {
    config: { real_trading: true, allow_real_with_yes: false },
    code: 2,
    error: "trade_refused",
    message: /--yes doesn't work on ROT90000002/,
  };
  const LOW_STAKE = { config: { ...ON, max_stake: "1" }, code: 2, error: "trade_refused", message: /above your stake limit of 1 USD/ };
  const BAD_STAKE = { config: { ...ON, max_stake: "abc" }, code: 2, error: "trade_refused", message: /Fix "max_stake"/ };
  type Change = { config: object | string; code: number; error: string; message: RegExp };

  const lastLine = (stderr: string) => error(stderr.trimEnd().split("\n").at(-1) ?? "");
  const subscriptionForgets = (ws: WsStub) => sentRequests(ws).filter((request) => "forget" in request);

  /** A terminal whose live and fixed cards each run `before`, then answer yes, as the real prompt does on Enter. */
  const answeringYes = (before: () => void): CliOptions => ({
    auth: {
      terminal: { stdin: true, stderr: true },
      prompts: {
        ...testAuth().prompts,
        confirmTrade: async () => (before(), "y"),
        confirmTradeLive: async (card: LiveCard) => (before(), card.answer(), "y"),
      },
    },
  });

  /** Runs `argv` on the real account with `ON` settings, applies `change` while the command waits (on its card, or on the OTP with --yes), and checks that nothing was sent. */
  async function refused(argv: string[], change: Change, { live = false, ws = fixtureReplies }: { live?: boolean; ws?: StubHandler } = {}) {
    const holder: { started?: AccountServers } = {};
    const apply = () => writeConfig(holder.started ?? { configDir: "" }, change.config);
    const yes = argv.includes("--yes");
    const started = await servers({
      ws,
      ...(yes && { route: (request) => (request.method === "POST" && request.path.endsWith("/otp") && apply(), false) }),
    });
    holder.started = started;
    writeConfig(started, ON);
    const result = await trade([...argv, "--output", "json"], started, yes ? {} : answeringYes(apply));
    const label = `${argv.join(" ")} ${JSON.stringify(change.config)}`;
    expect(result.code, label).toBe(change.code);
    expect(lastLine(result.stderr).code, label).toBe(change.error);
    expect(lastLine(result.stderr).message, label).toMatch(change.message);
    expect(tradeRequests(started.ws), label).toEqual([]);
    expect(result.stderr, label).not.toContain("Warning: --yes");
    expect(existsSync(join(started.configDir, STATE)), label).toBe(false);
    if (live) await vi.waitFor(() => expect(subscriptionForgets(started.ws), label).toHaveLength(1));
    else expect(subscriptionForgets(started.ws), label).toEqual([]);
    return { started, result };
  }

  /** Runs a successful `argv`, applying `change` while the command waits, and returns what it sent. */
  async function proceeds(
    argv: string[],
    config: object | string,
    { ws = fixtureReplies, initial = ON }: { ws?: StubHandler; initial?: object } = {},
  ) {
    const holder: { started?: AccountServers } = {};
    const apply = () => writeConfig(holder.started ?? { configDir: "" }, config);
    const yes = argv.includes("--yes");
    const started = await servers({
      ws,
      ...(yes && { route: (request) => (request.method === "POST" && request.path.endsWith("/otp") && apply(), false) }),
    });
    holder.started = started;
    writeConfig(started, initial);
    const result = await trade([...argv, "--output", "json"], started, yes ? {} : answeringYes(apply));
    return { started, result };
  }

  const BUY_REAL = [...BUY, ...REAL];

  test("[TSAF-014] a live buy card is refused with no buy and a forget when the config turns real_trading off or becomes unreadable", async () => {
    for (const change of [OFF, UNREADABLE]) await refused(BUY_REAL, change, { live: true });
  });

  test("[TSAF-014] a live buy card is refused when max_stake drops below the price or becomes invalid", async () => {
    for (const change of [LOW_STAKE, BAD_STAKE]) await refused(BUY_REAL, change, { live: true });
  });

  test("[TSAF-014] buy --yes is refused with no buy and no warning when the config turns real_trading off, disallows --yes or becomes unreadable", async () => {
    for (const change of [OFF, NO_YES, UNREADABLE]) await refused([...BUY_REAL, "--yes"], change);
  });

  test("[TSAF-014] buy --yes is refused when max_stake drops below the price or becomes invalid", async () => {
    for (const change of [LOW_STAKE, BAD_STAKE]) await refused([...BUY_REAL, "--yes"], change);
  });

  test("[TSAF-014] a live buy whose quote rises above the first max_stake buys when max_stake is raised while the card waits", async () => {
    let send: (text: string) => void = () => {};
    const ws: StubHandler = (request, socket, text) => {
      if ("proposal" in request && request.subscribe === 1) {
        send = (body) => socket.send(withReqId(body, request));
        return send(quote("p1", "9.50"));
      }
      fixtureReplies(request, socket, text);
    };
    const holder: { started?: AccountServers } = {};
    const started = await servers({ ws });
    holder.started = started;
    writeConfig(started, { real_trading: true, max_stake: "10.00" });
    const result = await trade([...BUY_REAL, "--output", "json"], started, {
      auth: {
        terminal: { stdin: true, stderr: true },
        prompts: {
          ...testAuth().prompts,
          confirmTradeLive: async (card: LiveCard) => {
            const next = new Promise<void>((resolve) => {
              const stop = card.onChange(() => (stop(), resolve()));
            });
            send(quote("p2", "10.50"));
            await next;
            writeConfig(started, { real_trading: true, max_stake: "20.00" });
            card.answer();
            return "y";
          },
        },
      },
    });
    expect(result.code).toBe(0);
    expect(started.ws.requests.filter((text) => text.startsWith('{"buy"'))).toEqual([
      expect.stringMatching(/^\{"buy":"p2","price":10\.50,"req_id":\d+\}$/),
    ]);
  });

  test("[TSAF-014] buy --yes writes the all-accounts warning from the fresh settings when allow_real_with_yes changes from a list to true", async () => {
    const { started, result } = await proceeds([...BUY_REAL, "--yes"], ON, { initial: { real_trading: true, allow_real_with_yes: ["ROT90000002"] } });
    expect(result.code).toBe(0);
    expect(result.stderr).toContain(allWarning(join(started.configDir, CONFIG)));
    expect(JSON.parse(readFileSync(join(started.configDir, STATE), "utf8"))).toEqual({ accounts: [], all: true });
    expect(tradeRequests(started.ws)).toHaveLength(1);
  });

  const SELL_LIVE = ["sell", CONTRACT, ...REAL];
  const SELL_FIXED = ["sell", CONTRACT, "--price", "9", ...REAL];
  const CANCEL = ["cancel", CONTRACT, ...REAL];
  const UPDATE = ["update", CONTRACT, "--take-profit", "5", ...REAL];

  test("[TSAF-014] a live sell card is refused with no sell and a forget when the config turns real_trading off or becomes unreadable", async () => {
    for (const change of [OFF, UNREADABLE]) await refused(SELL_LIVE, change, { live: true });
  });

  test("[TSAF-014] a fixed sell card is refused with no sell when the config turns real_trading off or becomes unreadable", async () => {
    for (const change of [OFF, UNREADABLE]) await refused(SELL_FIXED, change);
  });

  test("[TSAF-014] sell --yes is refused with no sell and no warning when the config turns real_trading off, disallows --yes or becomes unreadable", async () => {
    for (const change of [OFF, NO_YES, UNREADABLE]) await refused([...SELL_LIVE, "--yes"], change);
  });

  test("[TSAF-014] sell is not refused by a max_stake that becomes invalid or too low", async () => {
    for (const argv of [SELL_LIVE, SELL_FIXED, [...SELL_LIVE, "--yes"]]) {
      for (const config of [BAD_STAKE.config, LOW_STAKE.config]) {
        const { started, result } = await proceeds(argv, config);
        expect(result.code, argv.join(" ")).toBe(0);
        expect(
          started.ws.requests.filter((text) => text.startsWith('{"sell"')),
          argv.join(" "),
        ).toHaveLength(1);
      }
    }
  });

  test("[TSAF-014] a live cancel card is refused with no cancel and a forget when the config turns real_trading off or becomes unreadable", async () => {
    for (const change of [OFF, UNREADABLE]) await refused(CANCEL, change, { live: true, ws: cancellable });
  });

  test("[TSAF-014] cancel --yes is refused with no cancel and no warning when the config turns real_trading off, disallows --yes or becomes unreadable", async () => {
    for (const change of [OFF, NO_YES, UNREADABLE]) await refused([...CANCEL, "--yes"], change, { ws: cancellable });
  });

  test("[TSAF-014] an update card and update --yes are refused with no contract_update when the config turns real_trading off or becomes unreadable", async () => {
    for (const change of [OFF, UNREADABLE]) await refused(UPDATE, change);
    for (const change of [OFF, NO_YES, UNREADABLE]) await refused([...UPDATE, "--yes"], change);
  });

  test("[TSAF-014] cancel and update are not refused by a max_stake that becomes invalid", async () => {
    for (const [argv, ws, request] of [
      [CANCEL, cancellable, '{"cancel"'],
      [[...CANCEL, "--yes"], cancellable, '{"cancel"'],
      [UPDATE, fixtureReplies, '{"contract_update"'],
      [[...UPDATE, "--yes"], fixtureReplies, '{"contract_update"'],
    ] as const) {
      const { started, result } = await proceeds([...argv], BAD_STAKE.config, { ws });
      expect(result.code, argv.join(" ")).toBe(0);
      expect(
        started.ws.requests.filter((text) => text.startsWith(request)),
        argv.join(" "),
      ).toHaveLength(1);
    }
  });

  test("[TSAF-014] a demo buy and sell proceed when the config file becomes unreadable before sending", async () => {
    for (const argv of [BUY, ["sell", CONTRACT]]) {
      const holder: { started?: AccountServers } = {};
      const started = await servers({
        route: (request) => (
          request.method === "POST" && request.path.endsWith("/otp") && writeConfig(holder.started ?? { configDir: "" }, "not json"),
          false
        ),
      });
      holder.started = started;
      writeConfig(started, ON);
      const result = await trade([...argv, "--output", "json"], started);
      expect(result.code, argv.join(" ")).toBe(0);
      expect(tradeRequests(started.ws), argv.join(" ")).toHaveLength(1);
    }
  });

  test("[TSAF-014] a demo cancel and update proceed when the config file becomes unreadable before sending", async () => {
    for (const [argv, ws, request] of [
      [["cancel", CONTRACT], cancellable, '{"cancel"'],
      [["update", CONTRACT, "--take-profit", "5"], fixtureReplies, '{"contract_update"'],
    ] as const) {
      const holder: { started?: AccountServers } = {};
      const started = await servers({
        ws,
        route: (req) => (req.method === "POST" && req.path.endsWith("/otp") && writeConfig(holder.started ?? { configDir: "" }, "not json"), false),
      });
      holder.started = started;
      writeConfig(started, ON);
      const result = await trade([...argv, "--output", "json"], started);
      expect(result.code, argv.join(" ")).toBe(0);
      expect(
        started.ws.requests.filter((text) => text.startsWith(request)),
        argv.join(" "),
      ).toHaveLength(1);
    }
  });
});

describe("trade replies match the call and the contract", () => {
  const UNREADABLE = "The Deriv API sent a reply that the CLI can't read.";
  const NOT_TRADED = `${UNREADABLE} Nothing was traded.`;
  const LONG_ID = "12345678901234567890";
  const LONG_OTHER_ID = "12345678901234567891";
  const REAL = ["--account", "ROT90000002"];

  const withType = (text: string, type: string) => text.replace(/"msg_type":"[a-z_]+"/, `"msg_type":"${type}"`);
  /** A `proposal_open_contract` reply whose record holds `contract_id` as `value`, JSON text. */
  const withContract = (text: string, value: string) => {
    const [head, body] = text.split('"proposal_open_contract":{');
    return `${head}"proposal_open_contract":{${(body ?? "").replace(/"contract_id":\d+/, `"contract_id":${value}`)}`;
  };
  const subscribed = (text: string) => text.replace(/}\s*$/, ',"subscription":{"id":"sub-7"}}');
  const forgets = (ws: WsStub) => sentRequests(ws).filter((request) => "forget" in request);
  const lastError = (stderr: string) => error(stderr.trimEnd().split("\n").at(-1) ?? "");
  const closedBy = (signal: AbortSignal) =>
    new Promise<string>((_resolve, reject) => {
      const abort = () => reject(Object.assign(new Error("Prompt was aborted"), { name: "AbortPromptError" }));
      if (signal.aborted) abort();
      else signal.addEventListener("abort", abort);
    });

  /** A terminal that records each question and lets `live` answer a live card. */
  const terminal = (asked: string[], live: (card: LiveCard, signal: AbortSignal) => Promise<string> = (_card, signal) => closedBy(signal)) => ({
    auth: {
      terminal: { stdin: true, stderr: true },
      prompts: {
        ...testAuth().prompts,
        confirmTrade: async (message: string) => (asked.push(message), "y"),
        confirmTradeLive: async (card: LiveCard, signal: AbortSignal) => {
          asked.push(...card.lines);
          const typed = await live(card, signal);
          card.answer();
          return typed;
        },
      },
    },
  });

  /** Contract replies that don't match the request for `id`, each also carrying the flag `closed` sets, which the check must not read first. */
  const mismatches = (id: string, other: string, closed: (text: string) => string) =>
    [
      ["wrong msg_type", (text: string) => closed(withType(text, "proposal"))],
      ["other contract_id", (text: string) => closed(withContract(text, other))],
      ["string contract_id", (text: string) => closed(withContract(text, `"${id}"`))],
    ] as const;

  describe("the quote on a buy", () => {
    const wrongQuote = subscribed(withType(fixture("proposal.json"), "proposal_open_contract"));
    const quoteWith = (first: string) =>
      ((request, socket, text) => {
        if ("proposal" in request)
          return void socket.send(withReqId(request.subscribe === 1 ? first : withType(fixture("proposal.json"), "proposal_open_contract"), request));
        fixtureReplies(request, socket, text);
      }) satisfies StubHandler;

    test("[TRD-028] a single buy reads a reply of the wrong type as unreadable and buys nothing", async () => {
      for (const extra of [[], [...REAL, "--yes"]]) {
        const started = await servers({ ws: quoteWith(wrongQuote) });
        writeConfig(started, { real_trading: true });
        const result = await trade([...BUY, ...extra, "--output", "json"], started);
        expect(result.code, extra.join(" ")).toBe(1);
        expect(result.stdout, extra.join(" ")).toBe("");
        expect(error(result.stderr).message, extra.join(" ")).toBe(NOT_TRADED);
        expect(tradeRequests(started.ws), extra.join(" ")).toEqual([]);
      }
    });

    test("[TRD-028] a dry run reads a reply of the wrong type as unreadable", async () => {
      const started = await servers({ ws: quoteWith(wrongQuote) });
      const result = await trade([...BUY, "--dry-run", "--output", "json"], started);
      expect(result.code).toBe(1);
      expect(result.stdout).toBe("");
      expect(error(result.stderr).message).toBe(UNREADABLE);
      expect(tradeRequests(started.ws)).toEqual([]);
    });

    test("[TRD-028] a live buy asks nothing when the first update has the wrong type", async () => {
      const started = await servers({ ws: quoteWith(wrongQuote) });
      writeConfig(started, { real_trading: true });
      const asked: string[] = [];
      const result = await trade([...BUY, ...REAL, "--output", "json"], started, terminal(asked));
      expect(result.code).toBe(1);
      expect(lastError(result.stderr).message).toBe(NOT_TRADED);
      expect(asked).toEqual([]);
      await vi.waitFor(() => expect(forgets(started.ws)).toEqual([expect.objectContaining({ forget: "sub-7" })]));
      expect(tradeRequests(started.ws)).toEqual([]);
    });

    test("[TRD-028] a live buy closes the question when a later update has the wrong type", async () => {
      let send: (text: string) => void = () => {};
      const started = await servers({
        ws: (request, socket, text) => {
          if ("proposal" in request && request.subscribe === 1) {
            send = (body) => socket.send(withReqId(body, request));
            return send(subscribed(fixture("proposal.json")));
          }
          fixtureReplies(request, socket, text);
        },
      });
      writeConfig(started, { real_trading: true });
      let redrawn = 0;
      const asked: string[] = [];
      const result = await trade(
        [...BUY, ...REAL, "--output", "json"],
        started,
        terminal(asked, async (card, signal) => {
          card.onChange(() => void redrawn++);
          send(wrongQuote);
          return closedBy(signal);
        }),
      );
      expect(result.code).toBe(1);
      expect(lastError(result.stderr).message).toBe(NOT_TRADED);
      expect(redrawn).toBe(0);
      await vi.waitFor(() => expect(forgets(started.ws)).toEqual([expect.objectContaining({ forget: "sub-7" })]));
      expect(tradeRequests(started.ws)).toEqual([]);
    });
  });

  describe("the reply to a trade that was sent", () => {
    test("[TRD-028] buy, sell, cancel and update with the wrong msg_type print nothing and say the trade went through", async () => {
      for (const [argv, name, type] of [
        [BUY, "buy", "proposal"],
        [["sell", CONTRACT], "sell", "buy"],
        [["cancel", CONTRACT], "cancel", "sell"],
        [["update", CONTRACT, "--take-profit", "5"], "contract_update", "cancel"],
      ] as const) {
        const started = await servers({
          ws: stubWith({
            [name]: (request, socket) => socket.send(withReqId(withType(fixture(`${name.replaceAll("_", "-")}.json`), type), request)),
          }),
        });
        const result = await trade([...argv, "--output", "json"], started);
        expect(result.code, name).toBe(1);
        expect(result.stdout, name).toBe("");
        expect(error(result.stderr).message, name).toBe(WENT_THROUGH_UNREADABLE);
        expect(
          tradeRequests(started.ws).filter((request) => name in request),
          name,
        ).toHaveLength(1);
      }
    });

    test("[TRD-028] sell and cancel print nothing when the receipt names another contract", async () => {
      const sell = (id: string) => (request: Record<string, unknown>, socket: Parameters<StubHandler>[1]) =>
        socket.send(withReqId(fixture("sell.json").replace('"contract_id":250331908408', `"contract_id":${id}`), request));
      const cancel = (id: string) => (request: Record<string, unknown>, socket: Parameters<StubHandler>[1]) =>
        socket.send(withReqId(fixture("cancel.json").replace('"contract_id":250331908408', `"contract_id":${id}`), request));
      for (const [argv, name, reply] of [
        [["sell", CONTRACT], "sell", sell("999999999999")],
        [["sell", LONG_ID], "sell", sell(LONG_OTHER_ID)],
        [["sell", CONTRACT], "sell", sell(`"${CONTRACT}"`)],
        [["cancel", CONTRACT], "cancel", cancel("999999999999")],
        [["cancel", LONG_ID], "cancel", cancel(LONG_OTHER_ID)],
      ] as const) {
        const started = await servers({ ws: stubWith({ [name]: reply }) });
        const result = await trade([...argv, "--output", "json"], started);
        expect(result.code, argv.join(" ")).toBe(1);
        expect(result.stdout, argv.join(" ")).toBe("");
        expect(error(result.stderr).message, argv.join(" ")).toBe(WENT_THROUGH_UNREADABLE);
      }
    });

    test("[TRD-028] a sell receipt without a contract_id still prints", async () => {
      const started = await servers({
        ws: stubWith({
          sell: (request, socket) => socket.send(withReqId(fixture("sell.json").replace('"contract_id":250331908408,', ""), request)),
        }),
      });
      const result = await trade(["sell", CONTRACT, "--output", "json"], started);
      expect(result.code).toBe(0);
      expect(JSON.parse(result.stdout)).toMatchObject({ transaction_id: 498765432202 });
    });

    test("[TRD-028] update --history with the wrong msg_type prints nothing", async () => {
      const started = await servers({
        ws: stubWith({
          contract_update_history: (request, socket) =>
            socket.send(withReqId(withType(fixture("contract-update-history.json"), "contract_update"), request)),
        }),
      });
      const result = await trade(["update", CONTRACT, "--history", "--output", "json"], started);
      expect(result.code).toBe(1);
      expect(result.stdout).toBe("");
      expect(error(result.stderr).message).toBe(UNREADABLE);
    });

    test("[TRD-029] a reply whose echo_req normalizes the numbers still succeeds", async () => {
      const normalized = (name: string) => (request: Record<string, unknown>, socket: Parameters<StubHandler>[1]) =>
        socket.send(
          withReqId(fixture(`${name}.json`).replace(/"echo_req":\{[^}]*\}/, '"echo_req":{"amount":0.05,"duration":3,"price":10}'), request),
        );
      const started = await servers({ ws: stubWith({ proposal: normalized("proposal"), buy: normalized("buy") }) });
      const bought = await trade([...BUY.map((word) => (word === "10" ? "0.050" : word)), "--output", "json"], started);
      expect(bought.code).toBe(0);
      const watched = await trade(
        ["watch", CONTRACT, "--output", "ndjson"],
        await servers({ ws: stubWith({ proposal_open_contract: normalized("proposal-open-contract-sold") }) }),
      );
      expect(watched.code).toBe(0);
    });
  });

  describe("the contract check before a real-account card", () => {
    const stubCheck = (reply: string) => stubWith({ proposal_open_contract: (request, socket) => socket.send(withReqId(reply, request)) });

    test("[TRD-028] sell, cancel and update stop when the reply has the wrong type or names another contract", async () => {
      const sold = (text: string) => text.replace('"is_sold":0', '"is_sold":1');
      const notCancellable = (text: string) => text.replace('"is_sold":0', '"is_sold":0,"is_valid_to_cancel":0');
      for (const [argv, id, other, closed] of [
        [["sell", CONTRACT], CONTRACT, "999999999999", sold],
        [["cancel", CONTRACT], CONTRACT, "999999999999", notCancellable],
        [["update", CONTRACT, "--take-profit", "5"], CONTRACT, "999999999999", sold],
        [["sell", LONG_ID], LONG_ID, LONG_OTHER_ID, sold],
        [["cancel", LONG_ID], LONG_ID, LONG_OTHER_ID, notCancellable],
      ] as const) {
        for (const [name, edit] of mismatches(id, other, closed)) {
          const started = await servers({ ws: stubCheck(edit(withContract(fixture("proposal-open-contract.json"), id))) });
          writeConfig(started, { real_trading: true });
          const asked: string[] = [];
          const label = `${argv.join(" ")} ${name}`;
          const result = await trade([...argv, ...REAL, "--output", "json"], started, terminal(asked));
          expect(result.code, label).toBe(1);
          expect(lastError(result.stderr).message, label).toBe(NOT_TRADED);
          expect(asked, label).toEqual([]);
          expect(tradeRequests(started.ws), label).toEqual([]);
        }
      }
    });
  });

  describe("the live card on a real-account sell and cancel", () => {
    const multiplier = (text: string) =>
      text
        .replace('"contract_type":"CALL"', '"contract_type":"MULTUP"')
        .replace('"buy_price":10.00', '"buy_price":10.45,"cancellation":{"ask_price":0.45,"date_expiry":1762430700}')
        .replace('"is_valid_to_sell":1', '"is_valid_to_sell":0,"is_valid_to_cancel":1');
    const stream = () => {
      let send: (text: string) => void = () => {};
      return {
        send: (text: string) => send(subscribed(text)),
        start: (first: string | null) =>
          ((request, socket, text) => {
            if ("proposal_open_contract" in request && request.subscribe === 1) {
              send = (body) => socket.send(withReqId(body, request));
              if (first !== null) send(subscribed(first));
              return;
            }
            if ("proposal_open_contract" in request) return void socket.send(withReqId(multiplier(fixture("proposal-open-contract.json")), request));
            fixtureReplies(request, socket, text);
          }) satisfies StubHandler,
      };
    };
    const expired = (text: string) => text.replace('"is_sold":0', '"is_sold":0,"is_expired":1');
    const notCancellable = (text: string) => text.replace('"is_valid_to_cancel":1', '"is_valid_to_cancel":0');
    const variants = (closed: (text: string) => string) =>
      mismatches(CONTRACT, "999999999999", closed).map(([name, edit]) => [name, edit(multiplier(fixture("proposal-open-contract.json")))] as const);

    test("[TRD-028] a first update with the wrong type or contract shows no card, even when it says closed", async () => {
      for (const [argv, closed] of [
        [["sell", CONTRACT], expired],
        [["cancel", CONTRACT], notCancellable],
      ] as const) {
        for (const [name, reply] of variants(closed)) {
          const live = stream();
          const started = await servers({ ws: live.start(reply) });
          writeConfig(started, { real_trading: true });
          const asked: string[] = [];
          const label = `${argv[0]} ${name}`;
          const result = await trade([...argv, ...REAL, "--output", "json"], started, terminal(asked));
          expect(result.code, label).toBe(1);
          expect(lastError(result.stderr).message, label).toBe(NOT_TRADED);
          expect(asked, label).toEqual([]);
          await vi.waitFor(() => expect(forgets(started.ws), label).toEqual([expect.objectContaining({ forget: "sub-7" })]));
          expect(tradeRequests(started.ws), label).toEqual([]);
        }
      }
    });

    test("[TRD-028] a later update with the wrong type or contract closes the question and redraws nothing", async () => {
      for (const [argv, closed] of [
        [["sell", CONTRACT], expired],
        [["cancel", CONTRACT], notCancellable],
      ] as const) {
        for (const [name, reply] of variants(closed)) {
          const live = stream();
          const started = await servers({ ws: live.start(multiplier(fixture("proposal-open-contract.json"))) });
          writeConfig(started, { real_trading: true });
          let redrawn = 0;
          const label = `${argv[0]} ${name}`;
          const result = await trade(
            [...argv, ...REAL, "--output", "json"],
            started,
            terminal([], async (card, signal) => {
              card.onChange(() => void redrawn++);
              live.send(reply);
              return closedBy(signal);
            }),
          );
          expect(result.code, label).toBe(1);
          expect(lastError(result.stderr).message, label).toBe(NOT_TRADED);
          expect(redrawn, label).toBe(0);
          await vi.waitFor(() => expect(forgets(started.ws), label).toEqual([expect.objectContaining({ forget: "sub-7" })]));
          expect(tradeRequests(started.ws), label).toEqual([]);
        }
      }
    });
  });

  describe("watch", () => {
    const open = subscribed(fixture("proposal-open-contract.json"));
    const bad = [
      ["wrong msg_type", subscribed(withType(fixture("proposal-open-contract.json"), "proposal"))],
      ["other contract_id", subscribed(withContract(fixture("proposal-open-contract.json"), "999999999999"))],
      ["string contract_id", subscribed(withContract(fixture("proposal-open-contract.json"), `"${CONTRACT}"`))],
    ] as const;
    const sends =
      (...texts: string[]): StubHandler =>
      (request, socket) => {
        if ("forget" in request) return void socket.send(JSON.stringify({ forget: 1, msg_type: "forget", req_id: request.req_id }));
        texts.forEach((text, index) => setTimeout(() => socket.send(withReqId(text, request)), index * 5));
      };

    test("[TRD-028] a first update with the wrong type or contract writes nothing and forgets the subscription", async () => {
      for (const [name, text] of bad) {
        const started = await servers({ ws: sends(text) });
        const result = await trade(["watch", CONTRACT, "--output", "ndjson"], started);
        expect(result.code, name).toBe(1);
        expect(result.stdout, name).toBe("");
        expect(error(result.stderr).message, name).toBe(UNREADABLE);
        await vi.waitFor(() => expect(forgets(started.ws), name).toEqual([expect.objectContaining({ forget: "sub-7" })]));
      }
    });

    test("[TRD-028] a later update with the wrong type or contract isn't written", async () => {
      for (const [name, text] of bad) {
        const started = await servers({ ws: sends(open, text) });
        const result = await trade(["watch", CONTRACT, "--output", "ndjson"], started);
        expect(result.code, name).toBe(1);
        expect(result.stdout.trimEnd().split("\n"), name).toHaveLength(1);
        expect(error(result.stderr).message, name).toBe(UNREADABLE);
        await vi.waitFor(() => expect(forgets(started.ws), name).toEqual([expect.objectContaining({ forget: "sub-7" })]));
      }
    });
  });
});
