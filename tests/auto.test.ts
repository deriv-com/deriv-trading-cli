import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import * as accountConfig from "../src/account-config.js";
import { contractTemplate, type TemplateOptions } from "../src/contract-options.js";
import type { AuthContext } from "../src/context.js";
import * as publicApi from "../src/public-api.js";
import type { Row } from "../src/output.js";
import { resumeCard, resumeCardTerms, startCard, startCardTerms } from "../src/real-money-card.js";
import { isRawNumber, parseReply, rawNumber, type JsonValue } from "../src/raw-json.js";
import {
  closeAccountServers,
  OTP,
  sentRequests,
  startAccountServers,
  stubAccountConnection,
  STORED_TOKEN,
  writeConfig,
  type AccountServerOptions,
  type AccountServers,
  type RouteHandler,
} from "./support/accounts.js";
import { cli, startCli, testAuth, type CliOptions } from "./support/cli.js";
import { asPrinted, CLEAN_TEXTS, FORMATS, LEAK_CASES } from "./support/leaks.js";
import { memoryKeychain } from "./support/keychain.js";
import { trackTimers } from "./support/timers.js";
import { HOUR_MS, LIFETIME_MESSAGE, serverClosing, stubLifecycle, stubLifecycleGateway } from "./support/ws-lifecycle.js";
import { fixture, startClosingServer, startStalledServer, startStub, withReqId, type StubHandler, type WsStub } from "./support/ws-stub.js";

const STRATEGIES = fixture("auto-strategies.json");
const RUN_FIXTURE = fixture("auto-run.json");
const RUN = RUN_FIXTURE.slice('{"auto_get":'.length, RUN_FIXTURE.indexOf(',"echo_req"'));
const CONFIG_LIST = "Run `deriv config list` to see all your settings.";
const START_UNREADABLE = "The run started, but the CLI can't read the Deriv API's reply. Run `deriv auto list` to see it.";
const resumeUnreadable = (id: string) => `The run resumed, but the CLI can't read the Deriv API's reply. Run \`deriv auto get ${id}\` to see it.`;
/** A reply timeout no other timer in a test run uses, so a leaked one is the CLI's. */
const REPLY_TIMEOUT = 2_345;
const DEMO_START = [
  "start",
  "martingale",
  "R_100",
  "--type",
  "CALL",
  "--amount",
  "1",
  "--duration",
  "5t",
  "--params",
  '{"take_profit":"5","stop_loss":"5"}',
];
const REAL_START = [
  "start",
  "martingale",
  "R_100",
  "--type",
  "CALL",
  "--duration",
  "5t",
  "--amount",
  "10.00",
  "--param",
  "take_profit=20",
  "--param",
  "stop_loss=50.00",
];
const REAL = ["--account", "ROT90000002"];
const START_QUESTION = "Start this run with real money? (y/N)";
const RESUME_QUESTION = "Resume this run with real money? (y/N)";
const RUN_GOES_ON = "This run keeps trading real money until it stops or you stop it.";
/** The card lines a real-account start or resume wrote to stderr: the heading, the indented details and the run lines. */
const cardOf = (stderr: string) =>
  stderr
    .split("\n")
    .filter((line) => line.startsWith("REAL MONEY") || line.startsWith("  ") || line === RUN_GOES_ON || line.startsWith("Stop it any time"));
const FLAT =
  '{"strategy_id":"flat","display_name":"Flat","description":"Same stake every time.","supported_contract_types":["CALL"],"parameters":{"$schema":"http://json-schema.org/draft-07/schema#","type":"object","required":["initial_stake"],"additionalProperties":false,"properties":{"initial_stake":{"type":"string"}}}}';
/** A strategy whose `max_stake` is a number of at most 100, so a filled-in 500.00 fails its schema. */
const CAPPED =
  '{"strategy_id":"capped","display_name":"Capped","description":"Caps the stake.","supported_contract_types":["CALL"],"parameters":{"$schema":"http://json-schema.org/draft-07/schema#","type":"object","required":["initial_stake"],"additionalProperties":false,"properties":{"initial_stake":{"type":"string"},"max_stake":{"type":"number","maximum":100}}}}';
/** A strategy whose `max_stake` is a whole number of contracts' worth, so a filled-in limit must have no fraction. */
const WHOLE =
  '{"strategy_id":"whole","display_name":"Whole","description":"Takes whole stakes.","supported_contract_types":["CALL"],"parameters":{"$schema":"http://json-schema.org/draft-07/schema#","type":"object","required":["initial_stake"],"additionalProperties":false,"properties":{"initial_stake":{"type":"string"},"max_stake":{"type":"integer"}}}}';
/** A strategy whose `initial_stake` is optional, so the server would choose the run's first stake. */
const LOOSE =
  '{"strategy_id":"loose","display_name":"Loose","description":"Takes any stake.","supported_contract_types":["CALL"],"parameters":{"$schema":"http://json-schema.org/draft-07/schema#","type":"object","required":["take_profit"],"additionalProperties":false,"properties":{"initial_stake":{"type":"string"},"max_stake":{"type":"string"},"take_profit":{"type":"string"}}}}';

/** A strategy with a `max_stake` and no `initial_stake`, so only the stake limit itself can refuse it. */
const UNCAPPED_START =
  '{"strategy_id":"open","display_name":"Open","description":"Takes a stake cap only.","supported_contract_types":["CALL"],"parameters":{"$schema":"http://json-schema.org/draft-07/schema#","type":"object","required":["take_profit"],"additionalProperties":false,"properties":{"max_stake":{"type":"string"},"take_profit":{"type":"string"}}}}';

/** A strategy with no `initial_stake`, so its runs have no stake to put in the contract template. */
const NO_STAKE =
  '{"strategy_id":"nostake","display_name":"No stake","description":"Takes no stake.","supported_contract_types":["CALL"],"parameters":{"$schema":"http://json-schema.org/draft-07/schema#","type":"object","required":["take_profit"],"additionalProperties":false,"properties":{"take_profit":{"type":"string"}}}}';

/** A strategy whose `initial_stake` is optional and has no `max_stake`, so a demo run can leave the stake out. */
const OPTIONAL_STAKE =
  '{"strategy_id":"optstake","display_name":"Optional stake","description":"Takes an optional stake.","supported_contract_types":["CALL"],"parameters":{"$schema":"http://json-schema.org/draft-07/schema#","type":"object","required":["take_profit"],"additionalProperties":false,"properties":{"initial_stake":{"type":"string"},"take_profit":{"type":"string"}}}}';

/** A strategy whose `initial_stake` is a JSON number, so its digits arrive as raw number text. */
const NUMBER_STAKE =
  '{"strategy_id":"numstake","display_name":"Number stake","description":"Takes a number stake.","supported_contract_types":["CALL"],"parameters":{"$schema":"http://json-schema.org/draft-07/schema#","type":"object","required":["initial_stake","take_profit"],"additionalProperties":false,"properties":{"initial_stake":{"type":"number"},"take_profit":{"type":"string"}}}}';

/** The recorded account list with the real account's currency holding an escape sequence. */
const ESCAPED_CURRENCY_ACCOUNTS = fixture("accounts.json").replace(
  '"real","status":"active","currency":"USD"',
  '"real","status":"active","currency":"US\\u001b[2KD"',
);

/** The recorded strategy list with `extra` strategies added to it. */
const withStrategies = (...extra: string[]) => STRATEGIES.replace(']},"echo_req"', `,${extra.join(",")}]},"echo_req"`);

const publicStubs: WsStub[] = [];
afterEach(async () => {
  for (const stub of publicStubs.splice(0)) await stub.close();
  await closeAccountServers();
});

/** A run record with `status`, `run_id` and any of its fields replaced. */
function runText(status: string, fields: Record<string, string> = {}): string {
  let text = RUN.replace('"status":"paused"', `"status":"${status}"`);
  for (const [key, value] of Object.entries(fields)) text = text.replace(new RegExp(`"${key}":("[^"]*"|\\{[^}]*\\})`), `"${key}":${value}`);
  return text;
}

const reply = (name: string, body: string, request: Record<string, unknown>) =>
  withReqId(`{"${name}":${body},"echo_req":{},"msg_type":"${name}"}`, request);

const TEMPLATE_BASE = '"underlying_symbol":"R_100","contract_type":"CALL","currency":"USD"';

/** Answers `auto_get` with the paused fixture run whose `contract_template` is `{TEMPLATE_BASE,<fields>}`, which may hold `limit_order`. */
const pausedWithTemplate = (fields: string) =>
  autoReplies("paused", {
    auto_get: (request, socket) =>
      socket.send(
        reply(
          "auto_get",
          runText("paused").replace(/"contract_template":\{[^}]*\}/, () => `"contract_template":{${TEMPLATE_BASE},${fields}}`),
          request,
        ),
      ),
  });

/** Answers the auto calls: auto_start echoes its request as run r2, auto_get the fixture with `getStatus`, and the rest a run record. */
function autoReplies(getStatus = "paused", overrides: Record<string, StubHandler> = {}): StubHandler {
  return (request, socket, text) => {
    const key = Object.keys(overrides).find((name) => name in request);
    if (key !== undefined) return overrides[key]?.(request, socket, text);
    if ("forget" in request) return void socket.send(JSON.stringify({ forget: 1, msg_type: "forget", req_id: request.req_id }));
    if ("auto_start" in request) {
      const sent = JSON.parse(text) as Record<string, unknown>;
      const body = runText("running", {
        run_id: '"r2"',
        contract_template: JSON.stringify(sent.contract_template),
        strategy_parameters: JSON.stringify(sent.strategy_parameters),
      });
      return void socket.send(reply("auto_start", body, request));
    }
    if ("auto_get" in request) {
      const body = runText(getStatus, { run_id: JSON.stringify(request.run_id) });
      const text = reply("auto_get", body, request);
      return void socket.send(request.subscribe === 1 ? text.replace(/}$/, ',"subscription":{"id":"sub-1"}}') : text);
    }
    if ("auto_list" in request) {
      const runs = `[${runText("running", { run_id: '"r1"' })},${runText("stopped", { run_id: '"r3"' })}]`;
      return void socket.send(reply("auto_list", `{"runs":${runs}}`, request));
    }
    for (const [name, status] of [
      ["auto_pause", "paused"],
      ["auto_resume", "running"],
      ["auto_stop", "stopped"],
    ] as const) {
      if (name in request) return void socket.send(reply(name, runText(status, { run_id: JSON.stringify(request.run_id) }), request));
    }
  };
}

const apiError =
  (code: string, message: string): StubHandler =>
  (request, socket) =>
    socket.send(JSON.stringify({ error: { code, message }, msg_type: Object.keys(request)[0], req_id: request.req_id }));

/** Answers `active_symbols` with its fixture and every other request with the strategy list. */
const publicReplies: StubHandler = (request, socket) =>
  socket.send(withReqId("active_symbols" in request ? fixture("active-symbols.json") : STRATEGIES, request));

async function publicStub(handler: StubHandler = publicReplies): Promise<WsStub> {
  const stub = await startStub(handler);
  publicStubs.push(stub);
  return stub;
}

interface Setup {
  started: AccountServers;
  pub: WsStub;
}

async function setup(serverOptions: AccountServerOptions = {}, strategies?: string): Promise<Setup> {
  const started = await startAccountServers({ ws: autoReplies(), ...serverOptions });
  const pub = await publicStub(strategies === undefined ? undefined : (request, socket) => socket.send(withReqId(strategies, request)));
  return { started, pub };
}

function options({ started }: Setup, extra: CliOptions = {}): CliOptions {
  return { ...started.options, ...extra, auth: { ...started.options.auth, ...extra.auth } };
}

function auto(argv: string[], s: Setup, extra: CliOptions = {}) {
  return cli(["auto", ...argv], s.pub.url, options(s, extra));
}

function startAuto(argv: string[], s: Setup, extra: CliOptions = {}) {
  return startCli(["auto", ...argv], s.pub.url, options(s, extra));
}

function lastError(stderr: string): { code: string; message: string; exitCode: number; apiCode?: string; hint?: string } {
  const line = stderr.trimEnd().split("\n").at(-1) ?? "";
  return (JSON.parse(line) as { error: { code: string; message: string; exitCode: number; apiCode?: string; hint?: string } }).error;
}

/** The error message `stderr` ends with, read the way `format` writes it. */
function message(stderr: string, format: "table" | "json"): string {
  if (format === "json") return lastError(stderr).message;
  return (stderr.trimEnd().split("\n").at(-1) ?? "").replace(/^Error: /, "");
}

const sent = (ws: WsStub, key: string) => sentRequests(ws).filter((request) => key in request);
/** The raw text of the first `auto_start` the account session received. */
const startText = (s: Setup) => s.started.ws.requests.find((request) => request.includes('"auto_start"')) ?? "";
const withoutReqId = (request: Record<string, unknown>) => Object.fromEntries(Object.entries(request).filter(([key]) => key !== "req_id"));

function terminal(answer: string | (() => Promise<string>), asked: string[] = []): Partial<AuthContext> {
  return {
    terminal: { stdin: true, stderr: true },
    prompts: {
      ...testAuth().prompts,
      confirmTrade: async (message: string) => {
        asked.push(message);
        return typeof answer === "string" ? answer : answer();
      },
    },
  };
}

/** Whether nothing reached the public stub, the gateway or the account session. */
function nothingSent(s: Setup): void {
  expect(s.pub.requests).toEqual([]);
  expect(s.started.gateway.requests).toEqual([]);
  expect(s.started.ws.requests).toEqual([]);
}

/** Whether no OTP was fetched and no money-moving auto call was sent. */
function nothingStarted(s: Setup): void {
  expect(s.started.otpRequests()).toEqual([]);
  expect(sent(s.started.ws, "auto_start")).toEqual([]);
  expect(sent(s.started.ws, "auto_resume")).toEqual([]);
}

/** Whether the gateway was never called, so neither the account list nor an OTP was fetched, and no account session was opened. */
function noAccountCall(s: Setup): void {
  expect(s.started.gateway.requests).toEqual([]);
  expect(s.started.ws.connections).toBe(0);
}

describe("[AUTO-001] the deriv auto group", () => {
  test.each([
    ["auto", "table", []],
    ["auto", "json", []],
    ["auto start", "table", ["start"]],
    ["auto start", "json", ["start"]],
    ["auto resume", "table", ["resume"]],
    ["auto resume", "json", ["resume"]],
  ] as const)("[AUTO-017] %s help (%s) explains stop_loss without config or a server", async (_name, format, command) => {
    const savedAccount = vi.spyOn(accountConfig, "readSavedAccount");
    const tradeSettings = vi.spyOn(accountConfig, "readTradeSettings");
    const fetch = vi.spyOn(globalThis, "fetch");
    const websocket = vi.spyOn(globalThis, "WebSocket");
    try {
      const result = await cli(["auto", ...command, "--help", "--output", format], "ws://127.0.0.1:1");
      expect(result).toMatchObject({ code: 0, stderr: "" });
      expect(savedAccount).not.toHaveBeenCalled();
      expect(tradeSettings).not.toHaveBeenCalled();
      expect(fetch).not.toHaveBeenCalled();
      expect(websocket).not.toHaveBeenCalled();
      const description = format === "json" ? (JSON.parse(result.stdout) as { description: string }).description : result.stdout.replace(/\s+/g, " ");
      expect(description).toContain(
        "Deriv's server stops the run once its loss reaches the strategy's stop_loss threshold. The last stake can take the loss above it.",
      );
    } finally {
      savedAccount.mockRestore();
      tradeSettings.mockRestore();
      fetch.mockRestore();
      websocket.mockRestore();
    }
  });

  test.each(["table", "json"])("[AUTO-017] %s start help distinguishes --stop-loss from the run threshold", async (format) => {
    const result = await cli(["auto", "start", "--help", "--output", format], "ws://127.0.0.1:1");
    const flag = "--stop-loss <amount>";
    const description = "Stop loss amount of each contract. The strategy's stop_loss parameter sets the run's threshold.";
    expect(result).toMatchObject({ code: 0, stderr: "" });
    if (format === "table") expect(result.stdout.replace(/\s+/g, " ")).toContain(`${flag} ${description}`);
    else expect(JSON.parse(result.stdout).options).toContainEqual({ flags: flag, description });
  });

  test("[AUTO-019] start help names no contract types for take profit and stop loss", async () => {
    const result = await cli(["auto", "start", "--help", "--output", "json"], "ws://127.0.0.1:1");
    const help = JSON.parse(result.stdout) as { options: { flags: string; description: string }[] };
    expect(help.options).toContainEqual({
      flags: "--take-profit <amount>",
      description: "Take profit amount of each contract. The run's own limit is the strategy's take_profit parameter.",
    });
    expect(help.options).toContainEqual({
      flags: "--stop-loss <amount>",
      description: "Stop loss amount of each contract. The strategy's stop_loss parameter sets the run's threshold.",
    });
  });

  test("[AUTO-017] root help keeps the short automation summary", async () => {
    const result = await cli(["--help", "--output", "json"], "ws://127.0.0.1:1");
    expect(result).toMatchObject({ code: 0, stderr: "" });
    expect(JSON.parse(result.stdout).commands).toContainEqual({
      name: "auto",
      description: "List the automated trading strategies, and start, follow, pause, resume and stop runs. Default: your demo account.",
    });
  });

  test("[AUTO-001] group help lists the seven commands with a description each", async () => {
    const result = await cli(["auto", "--help", "--output", "json"], "ws://127.0.0.1:1");
    expect(result.code).toBe(0);
    const help = JSON.parse(result.stdout) as { commands: { name: string; description: string }[] };
    const commands = help.commands.filter((command) => !command.name.startsWith("help"));
    expect(commands.map((command) => command.name.split(" ")[0])).toEqual(["strategies", "start", "list", "get", "pause", "stop", "resume"]);
    for (const command of commands) expect(command.description, command.name).toMatch(/^[^\n]+$/);
  });

  test("[AUTO-005] start and resume --yes help says allow_real_with_yes set to false turns it off", async () => {
    for (const name of ["start", "resume"]) {
      const result = await cli(["auto", name, "--help", "--output", "json"], "ws://127.0.0.1:1");
      const help = JSON.parse(result.stdout) as { description: string; options: { flags: string; description: string }[] };
      expect(help.options.find((option) => option.flags === "--yes")?.description, name).toBe(
        "Don't ask before a real-account run. allow_real_with_yes set to false, or to a list without this account, turns this off.",
      );
      expect(help.description, name).toContain("--yes works on a real account unless allow_real_with_yes turns it off.");
    }
  });

  test("[AUTO-001] start and resume help name the settings, and the config file changes nothing", async () => {
    const s = await setup();
    for (const name of ["start", "resume"]) {
      const plain = await auto([name, "--help", "--output", "table"], s);
      writeConfig(s.started, { real_trading: true, max_stake: false });
      const configured = await auto([name, "--help", "--output", "table"], s);
      writeConfig(s.started, {});
      expect(plain.code).toBe(0);
      expect(configured.stdout).toBe(plain.stdout);
      const text = plain.stdout.replace(/\s+/g, " ");
      for (const word of [
        "real_trading",
        "allow_real_with_yes",
        "keeps each stake in the run at or below max_stake, a stake limit of 500.00 in the account's currency by default",
        "It limits each stake, not the run's total.",
        "deriv config list",
        "deriv auto stop <run_id>",
      ]) {
        expect(text, `${name} ${word}`).toContain(word);
      }
    }
  });

  test("[AUTO-001] signed out, deriv auto list exits 3 and sends nothing", async () => {
    const s = await setup({ auth: { keychain: memoryKeychain() } });
    const result = await auto(["list"], s);
    expect(result.code).toBe(3);
    expect(s.started.ws.requests).toEqual([]);
    expect(s.pub.requests).toEqual([]);
  });

  test("[AUTO-001] a real account gets the banner and its records start with the account", async () => {
    const s = await setup();
    const result = await auto(["list", ...REAL, "--output", "json"], s, { auth: { terminal: { stdin: false, stderr: true } } });
    expect(result.code).toBe(0);
    expect(result.stderr).toContain("Using REAL account ROT90000002: real money.");
    const runs = JSON.parse(result.stdout) as Record<string, unknown>[];
    for (const run of runs)
      expect(Object.entries(run).slice(0, 2)).toEqual([
        ["account_id", "ROT90000002"],
        ["account_type", "real"],
      ]);
  });
});

describe("[AUTO-002] deriv auto strategies", () => {
  test("[AUTO-002] lists the strategies with no sign-in", async () => {
    const s = await setup({ auth: { keychain: memoryKeychain() } });
    const result = await auto(["strategies", "--output", "json"], s);
    expect(result.code).toBe(0);
    expect(sentRequests(s.pub).map(withoutReqId)).toEqual([{ auto_list_strategies: 1 }]);
    expect(s.started.gateway.requests).toEqual([]);
    const list = JSON.parse(result.stdout) as Record<string, unknown>[];
    expect(list.map((strategy) => strategy.strategy_id)).toEqual(["martingale", "dalembert"]);
    for (const strategy of list) {
      expect(Object.keys(strategy)).toEqual(["strategy_id", "display_name", "description", "supported_contract_types"]);
    }
  });

  test("[AUTO-002] one strategy's parameters as a table, and its schema in json", async () => {
    const s = await setup();
    const table = await auto(["strategies", "martingale", "--output", "table"], s);
    expect(table.code).toBe(0);
    const rows = table.stdout
      .trimEnd()
      .split("\n")
      .slice(1)
      .map((line) => line.split(/ +/));
    expect(rows.map((row) => row[0])).toEqual(["initial_stake", "max_stake", "multiplier", "take_profit", "stop_loss", "max_contracts"]);
    expect(Object.fromEntries(rows.map((row) => [row[0], row[2]]))).toEqual({
      initial_stake: "true",
      max_stake: "false",
      multiplier: "false",
      take_profit: "true",
      stop_loss: "true",
      max_contracts: "false",
    });
    expect(table.stdout.split("\n")[0]?.split(/ +/)).toEqual(["name", "type", "required", "description"]);
    const json = JSON.parse((await auto(["strategies", "dalembert", "--output", "json"], s)).stdout) as Record<string, unknown>;
    expect(Object.keys(json)).toEqual(["strategy_id", "display_name", "description", "supported_contract_types", "parameters"]);
    expect((json.parameters as { required: string[] }).required).toEqual(["unit", "initial_stake", "take_profit", "stop_loss"]);
  });

  test("[AUTO-002] an unknown strategy exits 2 without repeating the ID", async () => {
    const s = await setup();
    const result = await auto(["strategies", "nosuch"], s);
    expect(result.code).toBe(2);
    expect(lastError(result.stderr)).toMatchObject({
      message: "The Deriv API has no strategy with that ID.",
      hint: "Run `deriv auto strategies` to see them.",
    });
    expect(result.stderr).not.toContain("nosuch");
  });

  test("[AUTO-002] a malformed strategy ID exits 2 before the list is fetched", async () => {
    const s = await setup();
    const result = await auto(["strategies", "no-such!"], s);
    expect(result.code).toBe(2);
    expect(lastError(result.stderr)).toMatchObject({
      message: "Enter the strategy's ID, such as martingale.",
      hint: "Run `deriv auto strategies` to see them.",
    });
    expect(result.stderr).not.toContain("no-such!");
    nothingSent(s);
  });

  test("[AUTO-002] an API error exits 1 as api_error", async () => {
    const s = await setup();
    const pub = await publicStub(apiError("RateLimit", "Too many requests."));
    const result = await cli(["auto", "strategies"], pub.url, options(s));
    expect(result.code).toBe(1);
    expect(lastError(result.stderr)).toMatchObject({ code: "api_error", apiCode: "RateLimit" });
  });
});

describe("[AUTO-003] deriv auto start checks its options first", () => {
  const base = ["start", "martingale", "R_100", "--type", "CALL", "--duration", "5t"];
  const cases: [string, string[], string][] = [
    ["missing duration", ["start", "martingale", "R_100", "--type", "CALL", "--amount", "1"], "This contract type needs --duration."],
    ["a malformed --param", [...base, "--param", "initial_stake"], "Enter each parameter as name=value, such as initial_stake=10.00."],
    ["a repeated --param", [...base, "--param", "stop_loss=5", "--param", "stop_loss=6"], "Give each parameter once."],
    ["--params that isn't JSON", [...base, "--params", "x"], "--params isn't valid JSON."],
    [
      "a second --params",
      [...base, "--params", '{"stop_loss":"50.00"}', "--params", '{"take_profit":"20"}'],
      "Give --params once; put all the parameters in one JSON object, or use --param for each.",
    ],
    ["--params that isn't an object", [...base, "--params", "[1]"], `--params must be a JSON object, such as '{"initial_stake":"10.00"}'.`],
    [
      "a name in --param and --params",
      [...base, "--param", "stop_loss=5", "--params", '{"stop_loss":"9"}'],
      "Give each parameter once, with --param or in --params.",
    ],
    [
      "--amount and initial_stake",
      [...base, "--amount", "1", "--param", "initial_stake=1"],
      "Give the initial stake with --amount or initial_stake, not both.",
    ],
    [
      "--multiplier on CALL",
      [...base, "--amount", "1", "--multiplier", "3", "--param", "take_profit=5", "--param", "stop_loss=5"],
      "--multiplier works with Multipliers only. For a strategy's multiplier, use --param multiplier=<value>.",
    ],
    ["Multipliers without --multiplier", ["start", "martingale", "R_100", "--type", "MULTUP"], "Multipliers need --multiplier."],
    ["Accumulators without --growth-rate", ["start", "martingale", "R_100", "--type", "ACCU"], "Accumulators need --growth-rate."],
    ["a malformed strategy ID", ["start", "no-such!", "R_100", "--type", "CALL", "--duration", "5t"], "Enter the strategy's ID, such as martingale."],
  ];
  for (const [name, argv, message] of cases) {
    test(`[AUTO-003] ${name} exits 2 and sends nothing`, async () => {
      const s = await setup();
      const result = await auto(argv, s);
      expect(result.code).toBe(2);
      expect(lastError(result.stderr).message).toBe(message);
      nothingSent(s);
    });
  }

  for (const option of [
    ["--basis", "stake"],
    ["--currency", "USD"],
    ["--deal-cancellation", "5m"],
  ]) {
    test(`[AUTO-003] ${option[0]} is an unknown option`, async () => {
      const s = await setup();
      const result = await auto([...DEMO_START, ...option], s);
      expect(result.code).toBe(2);
      expect(lastError(result.stderr).message).toBe("Unknown option.");
      nothingSent(s);
    });
  }

  test("[AUTO-003] --take-profit and --stop-loss on any contract type pass the checks", async () => {
    const s = await setup();
    const result = await auto(
      [
        ...base,
        "--amount",
        "1",
        "--param",
        "take_profit=20",
        "--param",
        "stop_loss=50",
        "--take-profit",
        "5",
        "--stop-loss",
        "3",
        "--output",
        "json",
      ],
      s,
    );
    expect(result.code).toBe(0);
    expect(startText(s)).toMatch(/"contract_template":\{[^{}]*"limit_order":\{"take_profit":5,"stop_loss":3\}/);
    expect(result.stderr).not.toContain("works with Multipliers and Accumulators only");
  });

  test("[AUTO-003] --multiplier on Multipliers passes the check", async () => {
    const s = await setup();
    const result = await auto(["start", "martingale", "R_100", "--type", "MULTUP", "--multiplier", "3", "--amount", "1"], s);
    expect(result.code).toBe(2);
    expect(lastError(result.stderr).message).toMatch(/^This strategy doesn't support that contract type\./);
  });

  test("[AUTO-003] --multiplier's help names Multipliers and --param, and trade buy keeps its own", async () => {
    const helpOf = async (argv: string[]) =>
      (
        JSON.parse((await cli([...argv, "--help", "--output", "json"], "ws://127.0.0.1:1")).stdout) as {
          options: { flags: string; description: string }[];
        }
      ).options.find((option) => option.flags === "--multiplier <multiplier>")?.description;
    expect(await helpOf(["auto", "start"])).toBe(
      "Multiplier for Multipliers contracts, such as 100. For a strategy's multiplier, use --param multiplier=<value>.",
    );
    expect(await helpOf(["trade", "buy"])).toBe("Multiplier, such as 100.");
  });

  test("[AUTO-003] a typed value isn't repeated in the message", async () => {
    const s = await setup();
    const result = await auto([...base, "--param", "x-SECRET-9", "--params", "x-SECRET-8"], s);
    expect(result.code).toBe(2);
    expect(result.stderr).not.toContain("SECRET");
  });
});

describe("[AUTO-018] deriv auto start sends a take profit or stop loss for any contract type", () => {
  const START = [
    "start",
    "martingale",
    "R_100",
    "--type",
    "CALL",
    "--duration",
    "5t",
    "--amount",
    "1",
    "--param",
    "take_profit=20",
    "--param",
    "stop_loss=50",
  ];

  test("[AUTO-018] Rise/fall run with a take profit", async () => {
    const s = await setup();
    const result = await auto([...START, "--take-profit", "5", "--output", "json"], s);
    expect(result.code).toBe(0);
    expect(sent(s.started.ws, "auto_start")).toHaveLength(1);
    expect(startText(s)).toMatch(/"contract_template":\{[^{}]*"contract_type":"CALL"[^{}]*"limit_order":\{"take_profit":5\}/);
  });

  test("[AUTO-018] The API refuses the limit", async () => {
    const message = "stop_loss is not a valid input for contract type CALL.";
    const s = await setup({ ws: autoReplies("paused", { auto_start: apiError("InvalidInput", message) }) });
    const result = await auto([...START, "--stop-loss", "3", "--output", "json"], s);
    expect(result.code).toBe(1);
    expect(lastError(result.stderr)).toMatchObject({ code: "api_error", apiCode: "InvalidInput", message });
    expect(result.stderr).not.toContain("The run may have started");
    expect(sent(s.started.ws, "auto_start")).toHaveLength(1);
  });
});

describe("[AUTO-004] deriv auto start checks the strategy and sends one auto_start", () => {
  test("[AUTO-004] demo start with no question", async () => {
    const s = await setup();
    const result = await auto([...DEMO_START, "--output", "json"], s);
    expect(result.code).toBe(0);
    expect(sent(s.started.ws, "auto_start").map(withoutReqId)).toEqual([
      {
        auto_start: 1,
        strategy_id: "martingale",
        contract_template: {
          underlying_symbol: "R_100",
          contract_type: "CALL",
          duration: 5,
          duration_unit: "t",
          amount: 1,
          basis: "stake",
          currency: "USD",
        },
        strategy_parameters: { take_profit: "5", stop_loss: "5", initial_stake: "1" },
      },
    ]);
    expect(startText(s)).toContain('"duration_unit":"t","amount":1,"basis":"stake","currency":"USD"');
    const record = JSON.parse(result.stdout) as Record<string, unknown>;
    expect(Object.entries(record).slice(0, 2)).toEqual([
      ["account_id", "DOT90000001"],
      ["account_type", "demo"],
    ]);
    expect(record.run_id).toBe("r2");
    expect(result.stderr).toBe("Run r2 started. Stop it any time: deriv auto stop r2\n");
    expect(sentRequests(s.pub).map(withoutReqId)).toEqual([{ auto_list_strategies: 1 }]);
  });

  test("[AUTO-004] [SYNC-004] the template's amount from --param initial_stake", async () => {
    const s = await setup();
    const argv = ["start", "martingale", "R_100", "--type", "CALL", "--duration", "5t", "--param", "initial_stake=1.00"];
    const result = await auto([...argv, "--param", "take_profit=5", "--param", "stop_loss=5"], s);
    expect(result.code).toBe(0);
    const text = startText(s);
    expect(text).toContain(
      '"contract_template":{"underlying_symbol":"R_100","contract_type":"CALL","duration":5,"duration_unit":"t","amount":1.00,"basis":"stake","currency":"USD"}',
    );
    expect(text).toContain('"initial_stake":"1.00"');
  });

  test("[AUTO-004] the template's amount from --params", async () => {
    const s = await setup();
    const argv = [
      "start",
      "martingale",
      "R_100",
      "--type",
      "CALL",
      "--duration",
      "5t",
      "--params",
      '{"initial_stake":"2.50","take_profit":"5","stop_loss":"5"}',
    ];
    const result = await auto(argv, s);
    expect(result.code).toBe(0);
    expect(startText(s)).toContain('"amount":2.50,"basis":"stake"');
  });

  test("[AUTO-004] [SYNC-004] a run with no initial_stake sends basis stake and no amount", async () => {
    const s = await setup({}, withStrategies(NO_STAKE));
    const result = await auto(["start", "nostake", "R_100", "--type", "CALL", "--duration", "5t", "--param", "take_profit=5"], s);
    expect(result.code).toBe(0);
    const template = sent(s.started.ws, "auto_start")[0]?.contract_template as Record<string, unknown>;
    expect(template).toEqual({ underlying_symbol: "R_100", contract_type: "CALL", duration: 5, duration_unit: "t", basis: "stake", currency: "USD" });
    expect(template).not.toHaveProperty("amount");
  });

  test("[AUTO-004] [SYNC-004] a run whose optional initial_stake is left out sends basis stake and no amount", async () => {
    const s = await setup({}, withStrategies(OPTIONAL_STAKE));
    const result = await auto(["start", "optstake", "R_100", "--type", "CALL", "--duration", "5t", "--param", "take_profit=5"], s);
    expect(result.code).toBe(0);
    const request = sent(s.started.ws, "auto_start")[0];
    const template = request?.contract_template as Record<string, unknown>;
    expect(template).toEqual({ underlying_symbol: "R_100", contract_type: "CALL", duration: 5, duration_unit: "t", basis: "stake", currency: "USD" });
    expect(template).not.toHaveProperty("amount");
    expect(request?.strategy_parameters).not.toHaveProperty("initial_stake");
  });

  test("[AUTO-008] [SYNC-004] --dry-run of a run with no initial_stake prints basis stake and no amount", async () => {
    const s = await setup({}, withStrategies(NO_STAKE));
    const result = await auto(
      ["start", "nostake", "R_100", "--type", "CALL", "--duration", "5t", "--param", "take_profit=5", "--dry-run", "--output", "json"],
      s,
    );
    expect(result.code).toBe(0);
    expect(sent(s.started.ws, "auto_start")).toEqual([]);
    expect(JSON.parse(result.stdout).contract_template).toEqual({
      underlying_symbol: "R_100",
      contract_type: "CALL",
      duration: 5,
      duration_unit: "t",
      basis: "stake",
      currency: "USD",
    });
  });

  test("[AUTO-004] an initial_stake that isn't a plain amount is refused before sign-in", async () => {
    for (const value of ["-1", "1e2", "abc", "01", "-7.123"]) {
      const s = await setup();
      const argv = ["start", "martingale", "R_100", "--type", "CALL", "--duration", "5t", "--param", `initial_stake=${value}`];
      const result = await auto([...argv, "--param", "take_profit=5", "--param", "stop_loss=5"], s);
      expect(result.code, value).toBe(2);
      expect(lastError(result.stderr)).toMatchObject({
        message: "Give initial_stake as an amount such as 10 or 10.50, with no sign, exponent or leading zeros.",
        hint: "Run `deriv auto strategies martingale` to see its parameters.",
      });
      expect(result.stderr, value).not.toContain(value);
      nothingStarted(s);
      noAccountCall(s);
    }
  });

  test("[AUTO-004] a JSON-number initial_stake keeps its digits in the template's amount", async () => {
    const s = await setup({}, withStrategies(NUMBER_STAKE));
    const argv = ["start", "numstake", "R_100", "--type", "CALL", "--duration", "5t", "--params", '{"initial_stake":1.50,"take_profit":"5"}'];
    const result = await auto(argv, s);
    expect(result.code).toBe(0);
    const text = startText(s);
    expect(text).toMatch(/"contract_template":\{[^}]*"amount":1\.50,"basis":"stake"/);
    expect(text).toMatch(/"strategy_parameters":\{[^}]*"initial_stake":1\.50[,}]/);
  });

  test("[AUTO-004] a JSON-number initial_stake that isn't a plain amount is refused before sign-in", async () => {
    for (const value of ["1e2", "-1"]) {
      const s = await setup({}, withStrategies(NUMBER_STAKE));
      const argv = ["start", "numstake", "R_100", "--type", "CALL", "--duration", "5t", "--params", `{"initial_stake":${value},"take_profit":"5"}`];
      const result = await auto(argv, s);
      expect(result.code, value).toBe(2);
      expect(lastError(result.stderr)).toMatchObject({
        message: "Give initial_stake as an amount such as 10 or 10.50, with no sign, exponent or leading zeros.",
        hint: "Run `deriv auto strategies numstake` to see its parameters.",
      });
      nothingStarted(s);
      noAccountCall(s);
    }
  });

  test("[AUTO-004] an unsupported contract type names the supported ones", async () => {
    const s = await setup();
    const result = await auto(
      ["start", "martingale", "R_100", "--type", "MULTUP", "--multiplier", "100", "--amount", "1", "--params", '{"take_profit":"5","stop_loss":"5"}'],
      s,
    );
    expect(result.code).toBe(2);
    expect(lastError(result.stderr).message).toMatch(/^This strategy doesn't support that contract type\. It supports: ACCU, CALL, /);
    nothingStarted(s);
    noAccountCall(s);
  });

  test("[AUTO-004] a strategy with no contract types listed can't be started", async () => {
    const empty =
      '{"strategy_id":"empty","display_name":"Empty","description":"Lists none.","supported_contract_types":[],"parameters":{"type":"object","properties":{}}}';
    const missing = '{"strategy_id":"missing","display_name":"Missing","description":"Lists none.","parameters":{"type":"object","properties":{}}}';
    const s = await setup({}, withStrategies(empty, missing));
    for (const strategy of ["empty", "missing"]) {
      const result = await auto(["start", strategy, "R_100", "--type", "CALL", "--duration", "5t"], s);
      expect(result.code, strategy).toBe(2);
      expect(lastError(result.stderr).message).toBe("The Deriv API lists no contract types for this strategy, so it can't be started.");
    }
    nothingStarted(s);
    noAccountCall(s);
  });

  test("[AUTO-004] an unknown strategy", async () => {
    const s = await setup();
    const result = await auto(["start", "nosuch", "R_100", "--type", "CALL", "--duration", "5t"], s);
    expect(result.code).toBe(2);
    expect(lastError(result.stderr).message).toBe("The Deriv API has no strategy with that ID.");
    expect(result.stderr).not.toContain("nosuch");
    nothingStarted(s);
    noAccountCall(s);
  });

  test("[AUTO-004] missing parameters are all named, with the hint", async () => {
    const s = await setup();
    const result = await auto(["start", "dalembert", "R_100", "--type", "CALL", "--duration", "5t", "--amount", "1"], s);
    expect(result.code).toBe(2);
    expect(lastError(result.stderr)).toMatchObject({
      message: "The strategy needs the parameters `unit`, `take_profit` and `stop_loss`.",
      hint: "Run `deriv auto strategies dalembert` to see its parameters.",
    });
    nothingStarted(s);
    noAccountCall(s);
  });

  test("[AUTO-004] a parameter of the wrong type", async () => {
    const s = await setup();
    const result = await auto(
      ["start", "martingale", "R_100", "--type", "CALL", "--duration", "5t", "--params", '{"initial_stake":1,"take_profit":"5","stop_loss":"5"}'],
      s,
    );
    expect(result.code).toBe(2);
    expect(lastError(result.stderr).message).toBe("`/initial_stake` must be a string.");
    nothingStarted(s);
    noAccountCall(s);
  });

  test("[AUTO-004] a --param number keeps its digits", async () => {
    const s = await setup();
    const argv = ["start", "martingale", "R_100", "--type", "CALL", "--duration", "5t", "--amount", "1.50"];
    const result = await auto([...argv, "--param", "multiplier=2.50", "--param", "take_profit=5", "--param", "stop_loss=5"], s);
    expect(result.code).toBe(0);
    const text = s.started.ws.requests.find((request) => request.includes('"auto_start"')) ?? "";
    expect(text).toContain('"multiplier":2.50');
    expect(text).toContain('"initial_stake":"1.50"');
  });

  test("[AUTO-004] an unknown parameter isn't named", async () => {
    const s = await setup();
    const result = await auto(
      [
        "start",
        "martingale",
        "R_100",
        "--type",
        "CALL",
        "--duration",
        "5t",
        "--amount",
        "1",
        "--params",
        '{"take_profit":"5","stop_loss":"5","colour":"red"}',
      ],
      s,
    );
    expect(result.code).toBe(2);
    expect(lastError(result.stderr).message).toBe("One of the parameters isn't one this strategy takes.");
    expect(result.stderr).not.toContain("colour");
    nothingStarted(s);
    noAccountCall(s);
  });

  test("[AUTO-004] a request the pinned schema refuses gets the field message", async () => {
    const s = await setup();
    const result = await auto([...DEMO_START, "--barrier", "abc"], s);
    expect(result.code).toBe(2);
    expect(lastError(result.stderr).message).toBe("`/contract_template/barrier` doesn't have the format this call expects.");
    nothingStarted(s);
  });

  test("[AUTO-004] a strategy the CLI can't check exits 1", async () => {
    const broken = STRATEGIES.replace('"initial_stake":{"type":"string"', '"initial_stake":{"type":"nope"');
    const s = await setup({}, broken);
    const result = await auto(DEMO_START, s);
    expect(result.code).toBe(1);
    expect(lastError(result.stderr).message).toBe("The Deriv API sent a strategy the CLI can't check, so nothing was started.");
    nothingStarted(s);
    noAccountCall(s);
  });

  test("[AUTO-004] a run_id that isn't a run ID stops the command before it follows", async () => {
    const s = await setup({
      ws: autoReplies("paused", {
        auto_start: (request, socket) => socket.send(reply("auto_start", runText("running", { run_id: JSON.stringify("r2\u001b[2K") }), request)),
      }),
    });
    const result = await auto([...DEMO_START, "--follow", "--output", "table"], s);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain(START_UNREADABLE);
    expect(result.stderr).not.toContain("\u001b");
    expect(result.stderr).not.toContain("2K");
    expect(sent(s.started.ws, "auto_get")).toEqual([]);
  });

  test("[AUTO-004] an API error on auto_list_strategies exits 1 and starts nothing", async () => {
    const s = await setup();
    const pub = await publicStub(apiError("RateLimit", "Too many requests."));
    const result = await cli(["auto", ...DEMO_START], pub.url, options(s));
    expect(result.code).toBe(1);
    expect(lastError(result.stderr)).toMatchObject({ code: "api_error", apiCode: "RateLimit" });
    nothingStarted(s);
  });
});

describe("[AUTO-005] the real-account rules for start and resume", () => {
  const RESUME = ["resume", "r1"];

  for (const yes of [false, true]) {
    for (const inTerminal of [false, true]) {
      test(`[AUTO-005] default settings refuse start and resume (${yes ? "--yes" : "no --yes"}, ${inTerminal ? "terminal" : "no terminal"})`, async () => {
        const s = await setup();
        for (const [argv, verb] of [
          [REAL_START, "started"],
          [RESUME, "resumed"],
        ] as const) {
          const result = await auto([...argv, ...REAL, ...(yes ? ["--yes"] : [])], s, inTerminal ? { auth: terminal("y") } : {});
          expect(result.code, argv[0]).toBe(2);
          const error = lastError(result.stderr);
          expect(error.code).toBe("trade_refused");
          expect(error.message).toMatch(new RegExp(`^Real-money trading is turned off for ROT90000002, so nothing was ${verb}\\.`));
        }
        nothingStarted(s);
        expect(s.started.ws.requests).toEqual([]);
        expect(sentRequests(s.pub).map(withoutReqId)).toEqual([{ auto_list_strategies: 1 }]);
      });
    }
  }

  test("[TSAF-006] a refused real-account start in a table ends with the deriv config list sentence and no deriv --help line", async () => {
    const s = await setup();
    const result = await auto([...REAL_START, ...REAL, "--output", "table"], s);
    expect(result.code).toBe(2);
    expect(result.stderr.startsWith("Error: ")).toBe(true);
    expect(result.stderr.endsWith("Run `deriv config list` to see all your settings.\n")).toBe(true);
    expect(result.stderr).not.toContain("deriv --help");
    nothingStarted(s);
  });

  test("[AUTO-005] no terminal and no --yes is refused", async () => {
    const s = await setup();
    writeConfig(s.started, { real_trading: true });
    for (const [argv, verb] of [
      [REAL_START, "started"],
      [RESUME, "resumed"],
    ] as const) {
      const result = await auto([...argv, ...REAL], s);
      expect(result.code, argv[0]).toBe(2);
      expect(lastError(result.stderr)).toMatchObject({
        code: "trade_refused",
        message: `A real-account run needs confirmation in a terminal, so nothing was ${verb}. Or add --yes. ${CONFIG_LIST}`,
      });
    }
    nothingStarted(s);
  });

  test("[AUTO-005] --yes while allow_real_with_yes is off is refused", async () => {
    const s = await setup();
    writeConfig(s.started, { real_trading: true, allow_real_with_yes: false });
    for (const [argv, verb] of [
      [REAL_START, "started"],
      [RESUME, "resumed"],
    ] as const) {
      const result = await auto([...argv, ...REAL, "--yes"], s);
      expect(result.code, argv[0]).toBe(2);
      expect(lastError(result.stderr).message).toMatch(new RegExp(`^--yes doesn't work on ROT90000002, so nothing was ${verb}\\.`));
    }
    nothingStarted(s);
  });

  test("[AUTO-005] --yes with both settings on sends one auto_start and one auto_resume with no question", async () => {
    const s = await setup();
    writeConfig(s.started, { real_trading: true, allow_real_with_yes: true });
    expect((await auto([...REAL_START, ...REAL, "--yes"], s)).code).toBe(0);
    expect((await auto([...RESUME, ...REAL, "--yes"], s)).code).toBe(0);
    expect(sent(s.started.ws, "auto_start")).toHaveLength(1);
    expect(sent(s.started.ws, "auto_resume")).toHaveLength(1);
  });

  test("[AUTO-005] --yes with no allow_real_with_yes in the file starts and resumes with no question", async () => {
    const s = await setup();
    writeConfig(s.started, { real_trading: true });
    const asked: string[] = [];
    const started = await auto([...REAL_START, ...REAL, "--yes"], s, { auth: terminal("n", asked) });
    expect(started.code).toBe(0);
    expect(started.stderr).toContain("Warning: --yes is placing real-money trades on all your real accounts without");
    expect((await auto([...RESUME, ...REAL, "--yes"], s, { auth: terminal("n", asked) })).code).toBe(0);
    expect(asked).toEqual([]);
    expect(sent(s.started.ws, "auto_start")).toHaveLength(1);
    expect(sent(s.started.ws, "auto_resume")).toHaveLength(1);
  });

  test("[AUTO-005] demo with or without --yes asks nothing", async () => {
    const s = await setup();
    const asked: string[] = [];
    expect((await auto([...DEMO_START, "--yes"], s, { auth: terminal("n", asked) })).code).toBe(0);
    expect((await auto(DEMO_START, s, { auth: terminal("n", asked) })).code).toBe(0);
    expect((await auto(RESUME, s, { auth: terminal("n", asked) })).code).toBe(0);
    expect(asked).toEqual([]);
    expect(sent(s.started.ws, "auto_start")).toHaveLength(2);
  });

  for (const answer of ["y", " YES "]) {
    test(`[AUTO-005] ${JSON.stringify(answer)} starts the run`, async () => {
      const s = await setup();
      writeConfig(s.started, { real_trading: true });
      const result = await auto([...REAL_START, ...REAL], s, { auth: terminal(answer) });
      expect(result.code).toBe(0);
      expect(sent(s.started.ws, "auto_start")).toHaveLength(1);
    });
  }

  const exit = Object.assign(new Error("User force closed the prompt"), { name: "ExitPromptError" });
  for (const [name, answer] of [
    ["n", "n"],
    ["Enter", ""],
    ["Ctrl+C", async (): Promise<string> => Promise.reject(exit)],
  ] as const) {
    test(`[AUTO-005] ${name} at the start question cancels before the OTP`, async () => {
      const s = await setup();
      writeConfig(s.started, { real_trading: true });
      const result = await auto([...REAL_START, ...REAL], s, { auth: terminal(answer) });
      expect(result.code).toBe(1);
      expect(lastError(result.stderr).message).toBe("Cancelled. Nothing was started.");
      nothingStarted(s);
    });
  }

  test("[AUTO-005] resume answered no sends only auto_get", async () => {
    const s = await setup();
    writeConfig(s.started, { real_trading: true });
    const result = await auto([...RESUME, ...REAL], s, { auth: terminal("n") });
    expect(result.code).toBe(1);
    expect(lastError(result.stderr).message).toBe("Cancelled. Nothing was resumed.");
    expect(sentRequests(s.started.ws).map(withoutReqId)).toEqual([{ auto_get: 1, run_id: "r1" }]);
  });

  test("[TSAF-012] No at the auto start and resume cards", async () => {
    for (const [argv, cancelled] of [
      [REAL_START, "Cancelled. Nothing was started."],
      [RESUME, "Cancelled. Nothing was resumed."],
    ] as const) {
      const s = await setup();
      writeConfig(s.started, { real_trading: true });
      const result = await auto([...argv, ...REAL, "--output", "table"], s, { auth: terminal("n") });
      expect(result.code, cancelled).toBe(1);
      expect(result.stderr.endsWith(`\n${cancelled}\n`), cancelled).toBe(true);
      expect(result.stderr, cancelled).not.toContain("Error: ");
      expect(sent(s.started.ws, "auto_start")).toEqual([]);
      expect(sent(s.started.ws, "auto_resume")).toEqual([]);
    }
  });
});

describe("[AUTO-006] the real-account card", () => {
  test("[AUTO-006] Start card with the default limit", async () => {
    const s = await setup();
    writeConfig(s.started, { real_trading: true });
    const asked: string[] = [];
    const result = await auto([...REAL_START, ...REAL], s, { auth: terminal("y", asked) });
    expect(result.code).toBe(0);
    expect(cardOf(result.stderr)).toEqual([
      "REAL MONEY · Account ROT90000002",
      "  Start martingale on Volatility 100 Index · CALL · 5 ticks",
      "  Stake from 10.00 USD up to 500.00 USD per contract",
      "  Stops after a total loss of 50.00 USD or a total profit of 20.00 USD",
      RUN_GOES_ON,
    ]);
    expect(asked).toEqual([START_QUESTION]);
    expect(sent(s.pub, "active_symbols").map(withoutReqId)).toEqual([{ active_symbols: "brief" }]);
  });

  test("[AUTO-006] Start card with no limit", async () => {
    const s = await setup();
    writeConfig(s.started, { real_trading: true, max_stake: false });
    const result = await auto([...REAL_START, ...REAL], s, { auth: terminal("n") });
    expect(cardOf(result.stderr)[2]).toBe("  Stake from 10.00 USD, with no cap per contract");
  });

  test("[AUTO-006] Start card with no limit shows a max_stake that isn't a plain decimal as sent", async () => {
    const s = await setup({}, withStrategies(CAPPED));
    writeConfig(s.started, { real_trading: true, max_stake: false });
    const argv = ["start", "capped", "R_100", "--type", "CALL", "--duration", "5t", "--amount", "10", "--param", "max_stake=5e1"];
    const result = await auto([...argv, ...REAL], s, { auth: terminal("n") });
    expect(cardOf(result.stderr)[2]).toBe("  Stake from 10.00 USD up to 5e1 USD per contract");
  });

  test("[AUTO-006] Start card shows a max_stake filled in from the config file with its digits", async () => {
    const s = await setup();
    writeConfig(s.started, { real_trading: true, max_stake: 1000 });
    const argv = [
      "start",
      "martingale",
      "R_100",
      "--type",
      "CALL",
      "--duration",
      "5t",
      "--amount",
      "1",
      "--param",
      "take_profit=20",
      "--param",
      "stop_loss=50",
    ];
    const result = await auto([...argv, ...REAL], s, { auth: terminal("n") });
    expect(cardOf(result.stderr)[2]).toBe("  Stake from 1.00 USD up to 1000 USD per contract");
  });

  test("[AUTO-006] Start card pads a max_stake the user typed", async () => {
    const s = await setup();
    writeConfig(s.started, { real_trading: true, max_stake: 1000 });
    const argv = [
      "start",
      "martingale",
      "R_100",
      "--type",
      "CALL",
      "--duration",
      "5t",
      "--amount",
      "1",
      "--param",
      "take_profit=20",
      "--param",
      "stop_loss=50",
      "--param",
      "max_stake=50",
    ];
    const result = await auto([...argv, ...REAL], s, { auth: terminal("n") });
    expect(cardOf(result.stderr)[2]).toBe("  Stake from 1.00 USD up to 50.00 USD per contract");
  });

  describe("strategy parameters on the start card", () => {
    const SCALED =
      '{"strategy_id":"scaled","display_name":"Scaled","description":"Scales the stake.","supported_contract_types":["CALL","MULTUP"],"parameters":{"$schema":"http://json-schema.org/draft-07/schema#","type":"object","required":["initial_stake","take_profit","stop_loss"],"additionalProperties":false,"properties":{"initial_stake":{"type":"string"},"max_stake":{"type":"string"},"take_profit":{"type":"string"},"stop_loss":{"type":"string"},"multiplier":{"type":"number"},"max_contracts":{"type":"integer"}}}}';
    const CUSTOM =
      '{"strategy_id":"custom","display_name":"Custom","description":"Takes custom parameters.","supported_contract_types":["CALL"],"parameters":{"$schema":"http://json-schema.org/draft-07/schema#","type":"object","required":["initial_stake","take_profit","stop_loss"],"additionalProperties":false,"properties":{"initial_stake":{"type":"string"},"max_stake":{"type":"string"},"take_profit":{"type":"string"},"stop_loss":{"type":"string"},"cooldown":{"type":"number"},"mode":{"type":"string"},"allow_hedging":{"type":"boolean"},"empty":{"type":"string"},"levels":{"type":"array"}}}}';
    const STOPS = ["--param", "take_profit=20", "--param", "stop_loss=50"];
    const BASE = ["R_100", "--type", "CALL", "--duration", "5t"];
    const STAKES = "  Stake from 1.00 USD up to 500.00 USD per contract";
    const STOPS_LINE = "  Stops after a total loss of 50.00 USD or a total profit of 20.00 USD";

    async function card(strategy: string, argv: string[], strategies = STRATEGIES) {
      const started = await startAccountServers({ ws: autoReplies() });
      const pub = await publicStub((request, socket) =>
        socket.send(withReqId("active_symbols" in request ? fixture("active-symbols.json") : strategies, request)),
      );
      writeConfig(started, { real_trading: true });
      const result = await auto(["start", strategy, ...argv, ...REAL], { started, pub }, { auth: terminal("n") });
      return { result, started };
    }

    test("[AUTO-006] Start card shows the martingale multiplier and max contracts", async () => {
      const { result } = await card("martingale", [...BASE, "--amount", "1", ...STOPS, "--param", "multiplier=10", "--param", "max_contracts=20"]);
      expect(cardOf(result.stderr)).toEqual([
        "REAL MONEY · Account ROT90000002",
        "  Start martingale on Volatility 100 Index · CALL · 5 ticks",
        STAKES,
        STOPS_LINE,
        "  Stake grows x10 after a loss",
        "  Up to 20 contracts",
        RUN_GOES_ON,
      ]);
    });

    test("[AUTO-006] Start card shows a max_contracts of 0 as sent", async () => {
      const { result } = await card("martingale", [...BASE, "--amount", "1", ...STOPS, "--param", "max_contracts=0"]);
      expect(cardOf(result.stderr).slice(4)).toEqual(["  max_contracts: 0", RUN_GOES_ON]);
    });

    test("[AUTO-006] Start card shows the dalembert unit and one max contract", async () => {
      const { result } = await card("dalembert", [...BASE, "--amount", "1", ...STOPS, "--param", "unit=0.5", "--param", "max_contracts=1"]);
      expect(cardOf(result.stderr).slice(2)).toEqual([
        STAKES,
        STOPS_LINE,
        "  Stake increases by 0.50 USD after a loss, decreases after a win",
        "  Up to 1 contract",
        RUN_GOES_ON,
      ]);
    });

    test("[AUTO-006] Start card keeps the contract multiplier apart from the strategy multiplier", async () => {
      const { result } = await card(
        "scaled",
        ["R_100", "--type", "MULTUP", "--multiplier", "100", "--amount", "1", ...STOPS, "--param", "multiplier=2.50"],
        withStrategies(SCALED),
      );
      expect(cardOf(result.stderr).slice(1)).toEqual([
        "  Start scaled on Volatility 100 Index · MULTUP · Multiplier x100",
        STAKES,
        STOPS_LINE,
        "  Stake grows x2.50 after a loss",
        RUN_GOES_ON,
      ]);
    });

    test("[AUTO-006] Start card shows custom parameters and escapes control and format characters", async () => {
      const { result } = await card(
        "custom",
        [
          ...BASE,
          "--amount",
          "1",
          ...STOPS,
          "--params",
          '{"levels":[1,2]}',
          "--param",
          "cooldown=5",
          "--param",
          "mode=fast\u001b[2K\u202e",
          "--param",
          "allow_hedging=true",
          "--param",
          "empty=",
        ],
        withStrategies(CUSTOM),
      );
      expect(cardOf(result.stderr).slice(4)).toEqual([
        "  levels: [1,2]",
        "  cooldown: 5",
        '  mode: "fast\\u001b[2K\\u202e"',
        "  allow_hedging: true",
        '  empty: ""',
        RUN_GOES_ON,
      ]);
      expect(result.stderr).not.toContain("\u001b");
      expect(result.stderr).not.toContain("\u202e");
    });

    test("[AUTO-006] Start card shows a custom parameter whose value holds a control character", async () => {
      const { result } = await card("custom", [...BASE, "--amount", "1", ...STOPS, "--params", '{"mode":"a\\u001b[2Kb"}'], withStrategies(CUSTOM));
      expect(cardOf(result.stderr).slice(4)).toEqual(['  mode: "a\\u001b[2Kb"', RUN_GOES_ON]);
      expect(result.stderr).not.toContain("\u001b");
    });

    test("[AUTO-006] Start card writes a control character the same way at the top level and inside an array", async () => {
      const params = '{"mode":"a\\u001bb","levels":["a\\u001bb","c\\"d"]}';
      const { result } = await card("custom", [...BASE, "--amount", "1", ...STOPS, "--params", params], withStrategies(CUSTOM));
      expect(cardOf(result.stderr).slice(4)).toEqual(['  mode: "a\\u001bb"', '  levels: ["a\\u001bb","c\\"d"]', RUN_GOES_ON]);
      expect(result.stderr).not.toContain("\u001b");
    });

    async function confirmed(strategy: string, argv: string[], strategies: string) {
      const started = await startAccountServers({ ws: autoReplies() });
      const pub = await publicStub((request, socket) =>
        socket.send(withReqId("active_symbols" in request ? fixture("active-symbols.json") : strategies, request)),
      );
      writeConfig(started, { real_trading: true });
      const result = await auto(["start", strategy, ...argv, ...REAL], { started, pub }, { auth: terminal("y") });
      return { result, started };
    }

    test.each([
      ["an empty string", ["--param", "mode="], '  mode: ""', ""],
      ["two double quotes", ["--params", '{"mode":"\\"\\""}'], '  mode: "\\"\\""', '""'],
    ])("[AUTO-006] Start card writes %s in double quotes and starts the run with the value as sent", async (_name, params, line, value) => {
      const { result, started } = await confirmed("custom", [...BASE, "--amount", "1", ...STOPS, ...params], withStrategies(CUSTOM));
      expect(cardOf(result.stderr).slice(4)).toEqual([line, RUN_GOES_ON]);
      const starts = sent(started.ws, "auto_start");
      expect(starts).toHaveLength(1);
      expect((starts[0]?.strategy_parameters as Record<string, unknown>).mode).toBe(value);
      expect(result.code).toBe(0);
    });

    const backslashLine = (count: number) => `  mode: ${JSON.stringify("\\".repeat(count))}`;

    test("[AUTO-006] Start card shows a string of 7 backslashes doubled and starts the run with the value as sent", async () => {
      expect(publicApi.holdsSecret(backslashLine(7), [STORED_TOKEN])).toBe(false);
      expect(publicApi.holdsSecret(`${backslashLine(8).slice(0, -1)}n"`, [STORED_TOKEN])).toBe(true);
      expect(publicApi.holdsSecret(`${backslashLine(9).slice(0, -1)}n"`, [STORED_TOKEN])).toBe(false);
      const value = "\\".repeat(7);
      const { result, started } = await confirmed("custom", [...BASE, "--amount", "1", ...STOPS, "--param", `mode=${value}`], withStrategies(CUSTOM));
      expect(cardOf(result.stderr).slice(4)).toEqual([`  mode: "${"\\".repeat(14)}"`, RUN_GOES_ON]);
      const starts = sent(started.ws, "auto_start");
      expect(starts).toHaveLength(1);
      expect((starts[0]?.strategy_parameters as Record<string, unknown>).mode).toBe(value);
      expect(result.code).toBe(0);
    });

    test.each([8, 16])(
      "[AUTO-006] Start card refuses %i backslashes, which nest deeper than the secret guard decodes, and sends nothing",
      async (count) => {
        expect(publicApi.holdsSecret(backslashLine(count), [STORED_TOKEN])).toBe(true);
        const { result, started } = await card(
          "custom",
          [...BASE, "--amount", "1", ...STOPS, "--param", `mode=${"\\".repeat(count)}`],
          withStrategies(CUSTOM),
        );
        expect(result.code).not.toBe(0);
        expect(result.stderr).toContain("The Deriv API sent a reply that holds a secret, so the CLI won't print it.");
        expect(result.stderr).not.toContain(RUN_GOES_ON);
        expect(result.stderr).not.toContain("Start this run with real money?");
        expect(sent(started.ws, "auto_start")).toEqual([]);
      },
    );

    test.each([
      ["raw in a string parameter", ["--param", `mode=x${STORED_TOKEN}y`]],
      ["JSON-escaped in a string parameter", ["--params", JSON.stringify({ mode: JSON.stringify(STORED_TOKEN) })]],
      ["inside an array parameter", ["--params", JSON.stringify({ levels: [1, `x${STORED_TOKEN}`] })]],
    ])("[AUTO-006] Start card refuses the access token %s, and sends nothing", async (_name, params) => {
      const { result, started } = await card("custom", [...BASE, "--amount", "1", ...STOPS, ...params], withStrategies(CUSTOM));
      expect(result.code).not.toBe(0);
      expect(result.stderr).toContain("The Deriv API sent a reply that holds a secret, so the CLI won't print it.");
      expect(result.stderr).not.toContain(STORED_TOKEN);
      expect(result.stderr).not.toContain(RUN_GOES_ON);
      expect(sent(started.ws, "auto_start")).toEqual([]);
    });

    test("[AUTO-006] Start card refuses the access token JSON-escaped and then percent-encoded, and sends nothing", async () => {
      const encoded = STORED_TOKEN.replaceAll("-", "%5Cu002d");
      const { result, started } = await card("custom", [...BASE, "--amount", "1", ...STOPS, "--param", `mode=${encoded}`], withStrategies(CUSTOM));
      expect(result.code).not.toBe(0);
      expect(result.stderr).toContain("The Deriv API sent a reply that holds a secret, so the CLI won't print it.");
      expect(result.stderr).not.toContain(encoded);
      expect(result.stderr).not.toContain(RUN_GOES_ON);
      expect(result.stderr).not.toContain("Start this run with real money?");
      expect(sent(started.ws, "auto_start")).toEqual([]);
    });

    test("[AUTO-006] Start card refuses the access token encoded so the card's own escaping comes off first, and sends nothing", async () => {
      const forced = (text: string) => [...text].map((char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`).join("");
      const percent = (text: string) => [...text].map((char) => `%${char.charCodeAt(0).toString(16).padStart(2, "0")}`).join("");
      const encoded = forced(percent(forced(STORED_TOKEN)));
      const { result, started } = await card("custom", [...BASE, "--amount", "1", ...STOPS, "--param", `mode=${encoded}`], withStrategies(CUSTOM));
      expect(result.code).not.toBe(0);
      expect(result.stderr).toContain("The Deriv API sent a reply that holds a secret, so the CLI won't print it.");
      expect(result.stderr).not.toContain(RUN_GOES_ON);
      expect(result.stderr).not.toContain("Start this run with real money?");
      expect(sent(started.ws, "auto_start")).toEqual([]);
    });

    const SESSION_URL = "wss://api.example.test/trading/v1/options/ws/real?otp=FAKEOTP1234";

    test.each([
      ["a custom string parameter", ["--param", `mode=${SESSION_URL}`], "custom", withStrategies(CUSTOM)],
      ["a percent-encoded custom string parameter", ["--param", `mode=${encodeURIComponent(SESSION_URL)}`], "custom", withStrategies(CUSTOM)],
      ["a JSON-escaped array parameter", ["--params", JSON.stringify({ levels: [1, SESSION_URL] })], "custom", withStrategies(CUSTOM)],
      ["a URL with a trailing slash", ["--param", `mode=${SESSION_URL.replace("real?", "real/?")}`], "custom", withStrategies(CUSTOM)],
      [
        "a URL with another query parameter first",
        ["--param", `mode=${SESSION_URL.replace("?otp=", "?lang=en&otp=")}`],
        "custom",
        withStrategies(CUSTOM),
      ],
      ["stop_loss", ["--param", "take_profit=20", "--param", `stop_loss=${SESSION_URL}`], "martingale", STRATEGIES],
    ])(
      "[AUTO-006] Start card refuses a session URL this command never registered in %s, and sends nothing",
      async (_name, params, strategy, strategies) => {
        const { result, started } = await card(strategy, [...BASE, "--amount", "1", ...(strategy === "custom" ? STOPS : []), ...params], strategies);
        expect(result.code).toBe(2);
        expect(result.stderr).toContain("usage_error");
        expect(result.stderr).toContain("A strategy parameter holds a one-time session URL, so the CLI won't show or send it.");
        expect(result.stderr).not.toContain("holds a secret");
        expect(result.stderr).not.toContain("FAKEOTP1234");
        expect(result.stderr).not.toContain("/trading/v1/options/ws/");
        expect(result.stderr).not.toContain(RUN_GOES_ON);
        expect(result.stderr).not.toContain("Start this run with real money?");
        expect(sent(started.ws, "auto_start")).toEqual([]);
      },
    );

    const SESSION_URL_REFUSAL = "A strategy parameter holds a one-time session URL, so the CLI won't show or send it.";

    function refusedWithoutTheUrl(result: { code: number; stdout: string; stderr: string }) {
      expect(result.code).toBe(2);
      expect(result.stderr).toContain("usage_error");
      expect(result.stderr).toContain(SESSION_URL_REFUSAL);
      for (const output of [result.stdout, result.stderr]) {
        expect(output).not.toContain("FAKEOTP1234");
        expect(output).not.toContain("/trading/v1/options/ws/");
      }
    }

    test.each([
      ["a real account with --yes", ["--yes"]],
      ["a real account with --dry-run", ["--dry-run", "--output", "json"]],
    ])("[AUTO-006] Start refuses a session URL in a string parameter on %s, and sends nothing", async (_name, flags) => {
      const { result, started } = await card(
        "custom",
        [...BASE, "--amount", "1", ...STOPS, "--param", `mode=${SESSION_URL}`, ...flags],
        withStrategies(CUSTOM),
      );
      refusedWithoutTheUrl(result);
      expect(sent(started.ws, "auto_start")).toEqual([]);
    });

    test("[AUTO-006] Start --dry-run does not refuse a string parameter whose session URL has an empty OTP", async () => {
      const empty = "wss://x.test/trading/v1/options/ws/demo?otp=";
      const { result, started } = await card(
        "custom",
        [...BASE, "--amount", "1", ...STOPS, "--param", `mode=${empty}`, "--dry-run", "--output", "json"],
        withStrategies(CUSTOM),
      );
      expect(result.code).toBe(0);
      expect(result.stderr).not.toContain(SESSION_URL_REFUSAL);
      expect((JSON.parse(result.stdout).strategy_parameters as Record<string, unknown>).mode).toBe(empty);
      expect(sent(started.ws, "auto_start")).toEqual([]);
    });

    test("[AUTO-006] Start on a real account still refuses a session URL with a non-empty OTP", async () => {
      const { result, started } = await card(
        "custom",
        [...BASE, "--amount", "1", ...STOPS, "--param", "mode=wss://x.test/trading/v1/options/ws/demo?otp=abc"],
        withStrategies(CUSTOM),
      );
      expect(result.code).toBe(2);
      expect(result.stderr).toContain(SESSION_URL_REFUSAL);
      expect(sent(started.ws, "auto_start")).toEqual([]);
    });

    test("[AUTO-006] Start refuses a session URL in a string parameter on a demo account, and sends nothing", async () => {
      const s = await setup({}, withStrategies(CUSTOM));
      const argv = ["start", "custom", ...BASE, "--amount", "1", ...STOPS, "--param", `mode=${SESSION_URL}`];
      const result = await auto(argv, s);
      refusedWithoutTheUrl(result);
      expect(sent(s.started.ws, "auto_start")).toEqual([]);
    });

    test("[AUTO-006] Start card shows Hebrew and Arabic letters as escapes and starts the run with the value as sent", async () => {
      const { result, started } = await confirmed(
        "custom",
        [...BASE, "--amount", "1", ...STOPS, "--params", JSON.stringify({ mode: "שלום", levels: ["مرحبا"] })],
        withStrategies(CUSTOM),
      );
      expect(cardOf(result.stderr).slice(4)).toEqual([
        '  mode: "\\u05e9\\u05dc\\u05d5\\u05dd"',
        '  levels: ["\\u0645\\u0631\\u062d\\u0628\\u0627"]',
        RUN_GOES_ON,
      ]);
      const starts = sent(started.ws, "auto_start");
      expect(starts).toHaveLength(1);
      expect((starts[0]?.strategy_parameters as Record<string, unknown>).mode).toBe("שלום");
    });

    test("[AUTO-006] Start card shows a stop_loss string that isn't a plain decimal on its own line", async () => {
      const { result } = await card("martingale", [...BASE, "--amount", "1", "--param", "take_profit=20", "--param", "stop_loss=5e3"]);
      expect(cardOf(result.stderr).slice(2)).toEqual([STAKES, "  Stops after a total profit of 20.00 USD", '  stop_loss: "5e3"', RUN_GOES_ON]);
    });

    test("[AUTO-006] Start card shows a max_stake string that isn't a plain decimal on its own line", async () => {
      const started = await startAccountServers({ ws: autoReplies() });
      const pub = await publicStub((request, socket) =>
        socket.send(withReqId("active_symbols" in request ? fixture("active-symbols.json") : STRATEGIES, request)),
      );
      writeConfig(started, { real_trading: true, max_stake: false });
      const argv = ["start", "martingale", ...BASE, "--amount", "1", ...STOPS, "--param", "max_stake=5e2"];
      const result = await auto([...argv, ...REAL], { started, pub }, { auth: terminal("n") });
      expect(cardOf(result.stderr).slice(2)).toEqual(["  Stake from 1.00 USD per contract", STOPS_LINE, '  max_stake: "5e2"', RUN_GOES_ON]);
    });

    test("[AUTO-006] Start card keeps a plain stop_loss on the stops line only", async () => {
      const { result } = await card("martingale", [...BASE, "--amount", "1", ...STOPS]);
      expect(cardOf(result.stderr).filter((line) => line.includes("stop_loss"))).toEqual([]);
    });

    test("[AUTO-006] Start card is unchanged when only the stake and stop parameters are given", async () => {
      const { result } = await card("martingale", [...BASE, "--amount", "1", ...STOPS]);
      expect(cardOf(result.stderr)).toEqual([
        "REAL MONEY · Account ROT90000002",
        "  Start martingale on Volatility 100 Index · CALL · 5 ticks",
        STAKES,
        STOPS_LINE,
        RUN_GOES_ON,
      ]);
    });

    test("[AUTO-006] Resume card leaves out the strategy parameters the run holds", async () => {
      const params =
        '{"initial_stake":"10.00","max_stake":"200.00","take_profit":"20","stop_loss":"50.00","multiplier":2,"max_contracts":20,"unit":"0.5"}';
      const s = await setup({
        ws: autoReplies("paused", {
          auto_get: (request, socket) => socket.send(reply("auto_get", runText("paused", { strategy_parameters: params }), request)),
        }),
      });
      writeConfig(s.started, { real_trading: true });
      const result = await auto(["resume", "r1", ...REAL], s, { auth: terminal("y") });
      expect(result.code).toBe(0);
      expect(cardOf(result.stderr)).toEqual([
        "REAL MONEY · Account ROT90000002",
        "  Resume run r1: martingale on Volatility 100 Index · CALL · 5 ticks",
        "  Stake from 10.00 USD up to 200.00 USD per contract",
        "  Stops after a total loss of 50.00 USD or a total profit of 20 USD",
        RUN_GOES_ON,
        "Stop it any time: deriv auto stop r1",
      ]);
    });
  });

  describe("contract terms on the start card", () => {
    const TERMS =
      '{"strategy_id":"terms","display_name":"Terms","description":"Takes contract terms.","supported_contract_types":["CALL","EXPIRYRANGE","MULTUP","ACCU"],"parameters":{"$schema":"http://json-schema.org/draft-07/schema#","type":"object","required":["initial_stake","take_profit","stop_loss"],"additionalProperties":false,"properties":{"initial_stake":{"type":"string"},"max_stake":{"type":"string"},"take_profit":{"type":"string"},"stop_loss":{"type":"string"}}}}';
    const STOPS = ["--param", "take_profit=20.00", "--param", "stop_loss=50.00"];
    const PLAIN_STOPS = ["--param", "take_profit=20", "--param", "stop_loss=50"];
    const startLine = (stderr: string) => cardOf(stderr)[1];

    async function card(argv: string[], strategy: string) {
      const strategies = withStrategies(TERMS);
      const started = await startAccountServers({ ws: autoReplies() });
      const pub = await publicStub((request, socket) =>
        socket.send(withReqId("active_symbols" in request ? fixture("active-symbols.json") : strategies, request)),
      );
      const s = { started, pub };
      writeConfig(s.started, { real_trading: true });
      const result = await auto(["start", strategy, "R_100", ...argv, ...REAL], s, { auth: terminal("n") });
      return { result };
    }

    test("[AUTO-006] Start card shows a barrier and a per-contract take profit beside the strategy stops", async () => {
      const { result } = await card(
        ["--type", "CALL", "--duration", "5t", "--amount", "10.00", "--barrier", "+5.00", "--take-profit", "5", ...STOPS],
        "martingale",
      );
      expect(cardOf(result.stderr)).toEqual([
        "REAL MONEY · Account ROT90000002",
        "  Start martingale on Volatility 100 Index · CALL · 5 ticks · Barrier +5.00 · Take profit 5 USD per contract",
        "  Stake from 10.00 USD up to 500.00 USD per contract",
        "  Stops after a total loss of 50.00 USD or a total profit of 20.00 USD",
        RUN_GOES_ON,
      ]);
    });

    test("[AUTO-006] Start card shows two barriers", async () => {
      const { result } = await card(
        ["--type", "EXPIRYRANGE", "--duration", "1m", "--amount", "10", "--barrier", "+0.50", "--barrier2", "-0.50", ...STOPS],
        "terms",
      );
      expect(startLine(result.stderr)).toBe("  Start terms on Volatility 100 Index · EXPIRYRANGE · 1 minute · Barrier +0.50 · Barrier 2 -0.50");
    });

    test("[AUTO-006] Start card shows a multiplier with per-contract limits", async () => {
      const { result } = await card(
        ["--type", "MULTUP", "--multiplier", "100", "--amount", "10", "--take-profit", "5", "--stop-loss", "3.50", ...STOPS],
        "terms",
      );
      expect(startLine(result.stderr)).toBe(
        "  Start terms on Volatility 100 Index · MULTUP · Multiplier x100 · Take profit 5 USD per contract · Stop loss 3.50 USD per contract",
      );
    });

    test("[AUTO-006] Start card shows a growth rate and per-contract limits apart from the strategy stops", async () => {
      const { result } = await card(
        ["--type", "ACCU", "--amount", "10", "--growth-rate", "0.05", "--take-profit", "5", "--stop-loss", "3", ...PLAIN_STOPS],
        "martingale",
      );
      expect(cardOf(result.stderr).slice(1, 4)).toEqual([
        "  Start martingale on Volatility 100 Index · ACCU · Growth rate 0.05 · Take profit 5 USD per contract · Stop loss 3 USD per contract",
        "  Stake from 10.00 USD up to 500.00 USD per contract",
        "  Stops after a total loss of 50.00 USD or a total profit of 20.00 USD",
      ]);
    });
  });

  test("[AUTO-006] every contract term the template sends is one the start card shows", () => {
    const options: Required<TemplateOptions> = {
      type: "ACCU",
      duration: { duration: 5, unit: "t" },
      amount: rawNumber("10"),
      barrier: "+0.50",
      barrier2: "-0.50",
      multiplier: rawNumber("100"),
      growthRate: rawNumber("0.05"),
      takeProfit: rawNumber("5"),
      stopLoss: rawNumber("3"),
    };
    const template = contractTemplate("R_100", options, "USD", rawNumber("10"));
    const shownElsewhere = ["underlying_symbol", "contract_type", "duration", "duration_unit", "amount", "basis", "currency"];
    const text = (value: unknown) => (isRawNumber(value) ? value.rawJSON : String(value));
    const terms = new Map<string, string>();
    for (const [key, value] of Object.entries(template)) {
      if (shownElsewhere.includes(key)) continue;
      if (key === "limit_order") {
        for (const [inner, limit] of Object.entries(value as Record<string, unknown>)) terms.set(`${key}.${inner}`, text(limit));
      } else terms.set(key, text(value));
    }
    expect([...terms.keys()].sort()).toEqual([
      "barrier",
      "barrier2",
      "growth_rate",
      "limit_order.stop_loss",
      "limit_order.take_profit",
      "multiplier",
    ]);

    const card = startCard({
      accountId: "ROT90000002",
      strategyId: "martingale",
      symbolName: "Volatility 100 Index",
      contractType: options.type,
      duration: options.duration,
      ...startCardTerms(options),
      params: {},
      typed: [],
      currency: "USD",
    });
    const shown = (card.find((line) => line.startsWith("  Start ")) ?? "").split(" · ");
    expect(shown).toEqual(
      expect.arrayContaining([
        `Barrier ${terms.get("barrier")}`,
        `Barrier 2 ${terms.get("barrier2")}`,
        `Multiplier x${terms.get("multiplier")}`,
        `Growth rate ${terms.get("growth_rate")}`,
        `Take profit ${terms.get("limit_order.take_profit")} USD per contract`,
        `Stop loss ${terms.get("limit_order.stop_loss")} USD per contract`,
      ]),
    );

    const reread = resumeCardTerms(parseReply(JSON.stringify(template)) as Row);
    expect(reread).toBeDefined();
    const resumed = resumeCard({
      accountId: "ROT90000002",
      runId: "r1",
      strategyId: "martingale",
      symbolName: "Volatility 100 Index",
      contractType: options.type,
      ...reread,
      params: {},
      currency: "USD",
    });
    expect((resumed.find((line) => line.startsWith("  Resume run ")) ?? "").split(" · ").slice(1)).toEqual(shown.slice(1));
  });

  test("[AUTO-006] every parameter the recorded strategies declare is one the start card shows", () => {
    const { auto_list_strategies } = JSON.parse(STRATEGIES) as {
      auto_list_strategies: { strategies: { strategy_id: string; parameters: { properties: Record<string, { type: string }> } }[] };
    };
    const base = { accountId: "ROT90000002", symbolName: "Volatility 100 Index", contractType: "CALL", currency: "USD", typed: [] };
    const sample = (type: string): JsonValue => (type === "string" ? "1" : type === "boolean" ? true : rawNumber("2"));
    const shownByStakes = ["initial_stake", "max_stake", "stop_loss", "take_profit"];
    const strategies = auto_list_strategies.strategies;
    expect(strategies.map(({ strategy_id }) => strategy_id)).toEqual(expect.arrayContaining(["martingale", "dalembert"]));
    for (const { strategy_id, parameters } of strategies) {
      for (const [name, { type }] of Object.entries(parameters.properties)) {
        if (shownByStakes.includes(name)) continue;
        const without = startCard({ ...base, strategyId: strategy_id, params: {} });
        const lines = startCard({ ...base, strategyId: strategy_id, params: { [name]: sample(type) } });
        expect(lines, `${strategy_id} ${name}`).toHaveLength(without.length + 1);
        expect(lines.slice(3, -2)[0], `${strategy_id} ${name}`).toMatch(/\S/);
      }
    }
  });

  test("[AUTO-006] Note after a real-account start", async () => {
    const s = await setup();
    writeConfig(s.started, { real_trading: true });
    const result = await auto([...REAL_START, ...REAL], s, { auth: terminal("y") });
    expect(result.code).toBe(0);
    expect(result.stderr.endsWith("Run r2 started. Stop it any time: deriv auto stop r2\n")).toBe(true);
  });

  test("[AUTO-006] No at the question sends no auto_start", async () => {
    const s = await setup();
    writeConfig(s.started, { real_trading: true });
    const result = await auto([...REAL_START, ...REAL, "--output", "json"], s, { auth: terminal("n") });
    expect(result.code).toBe(1);
    expect(lastError(result.stderr).message).toBe("Cancelled. Nothing was started.");
    expect(sent(s.started.ws, "auto_start")).toEqual([]);
  });

  test("[AUTO-006] Resume card", async () => {
    const s = await setup();
    writeConfig(s.started, { real_trading: true });
    const asked: string[] = [];
    const result = await auto(["resume", "r1", ...REAL], s, { auth: terminal("y", asked) });
    expect(result.code).toBe(0);
    expect(cardOf(result.stderr)).toEqual([
      "REAL MONEY · Account ROT90000002",
      "  Resume run r1: martingale on Volatility 100 Index · CALL · 5 ticks",
      "  Stake from 10.00 USD up to 200.00 USD per contract",
      "  Stops after a total loss of 50.00 USD or a total profit of 20 USD",
      RUN_GOES_ON,
      "Stop it any time: deriv auto stop r1",
    ]);
    expect(asked).toEqual([RESUME_QUESTION]);
  });

  test("[AUTO-006] the resume card names only the parts the run holds", async () => {
    const s = await setup({
      ws: autoReplies("paused", {
        auto_get: (request, socket) => socket.send(reply("auto_get", runText("paused", { contract_template: '{"currency":"USD"}' }), request)),
      }),
    });
    writeConfig(s.started, { real_trading: true });
    const result = await auto(["resume", "r1", ...REAL], s, { auth: terminal("y") });
    expect(result.code).toBe(0);
    expect(cardOf(result.stderr)[1]).toBe("  Resume run r1: martingale");
    expect(sent(s.pub, "active_symbols")).toEqual([]);
  });

  test("[AUTO-006] Resume card with parts missing", async () => {
    const bare = runText("paused", { contract_template: '{"currency":"USD"}', strategy_parameters: "{}" }).replace('"strategy_id":"martingale",', "");
    const s = await setup({ ws: autoReplies("paused", { auto_get: (request, socket) => socket.send(reply("auto_get", bare, request)) }) });
    writeConfig(s.started, { real_trading: true, max_stake: false });
    const asked: string[] = [];
    const result = await auto(["resume", "r1", ...REAL], s, { auth: terminal("y", asked) });
    expect(result.code).toBe(0);
    expect(cardOf(result.stderr)).toEqual([
      "REAL MONEY · Account ROT90000002",
      "  Resume run r1",
      RUN_GOES_ON,
      "Stop it any time: deriv auto stop r1",
    ]);
    expect(result.stderr).not.toMatch(/Stake|Stops after/);
    expect(asked).toEqual([RESUME_QUESTION]);
  });

  test("[AUTO-006] a resume whose take_profit is null shows no total profit and resumes", async () => {
    const params = '{"initial_stake":"10.00","max_stake":"200.00","stop_loss":"50.00","take_profit":null}';
    const s = await setup({
      ws: autoReplies("paused", {
        auto_get: (request, socket) => socket.send(reply("auto_get", runText("paused", { strategy_parameters: params }), request)),
      }),
    });
    writeConfig(s.started, { real_trading: true });
    const asked: string[] = [];
    const result = await auto(["resume", "r1", ...REAL], s, { auth: terminal("y", asked) });
    expect(result.code).toBe(0);
    expect(cardOf(result.stderr)[3]).toBe("  Stops after a total loss of 50.00 USD");
    expect(result.stderr).not.toContain("a total profit of");
    expect(asked).toEqual([RESUME_QUESTION]);
    expect(sent(s.started.ws, "auto_resume")).toHaveLength(1);
  });

  test("[AUTO-006] a resume whose max_stake is null reads as no cap and resumes", async () => {
    const params = '{"initial_stake":"10.00","max_stake":null}';
    const s = await setup({
      ws: autoReplies("paused", {
        auto_get: (request, socket) => socket.send(reply("auto_get", runText("paused", { strategy_parameters: params }), request)),
      }),
    });
    writeConfig(s.started, { real_trading: true, max_stake: false });
    const asked: string[] = [];
    const result = await auto(["resume", "r1", ...REAL], s, { auth: terminal("y", asked) });
    expect(result.code).toBe(0);
    expect(cardOf(result.stderr)[2]).toBe("  Stake from 10.00 USD, with no cap per contract");
    expect(result.stderr).not.toContain("max_stake:");
    expect(asked).toEqual([RESUME_QUESTION]);
  });

  test("[AUTO-006] a resume whose contract_type is null shows the card without it and resumes", async () => {
    const template = '{"underlying_symbol":"R_100","contract_type":null,"currency":"USD"}';
    const s = await setup({
      ws: autoReplies("paused", {
        auto_get: (request, socket) => socket.send(reply("auto_get", runText("paused", { contract_template: template }), request)),
      }),
    });
    writeConfig(s.started, { real_trading: true });
    const asked: string[] = [];
    const result = await auto(["resume", "r1", ...REAL], s, { auth: terminal("y", asked) });
    expect(result.code).toBe(0);
    expect(cardOf(result.stderr)[1]).toBe("  Resume run r1: martingale on Volatility 100 Index");
    expect(result.stderr).not.toContain("null");
    expect(asked).toEqual([RESUME_QUESTION]);
    expect(sent(s.started.ws, "auto_resume")).toHaveLength(1);
  });

  test("[AUTO-006] a resume whose strategy_id is null shows the card without it and resumes", async () => {
    const text = runText("paused").replace('"strategy_id":"martingale"', '"strategy_id":null');
    const s = await setup({ ws: autoReplies("paused", { auto_get: (request, socket) => socket.send(reply("auto_get", text, request)) }) });
    writeConfig(s.started, { real_trading: true });
    const asked: string[] = [];
    const result = await auto(["resume", "r1", ...REAL], s, { auth: terminal("y", asked) });
    expect(result.code).toBe(0);
    expect(cardOf(result.stderr)[1]).toBe("  Resume run r1: on Volatility 100 Index · CALL · 5 ticks");
    expect(result.stderr).not.toContain("null");
    expect(asked).toEqual([RESUME_QUESTION]);
    expect(sent(s.started.ws, "auto_resume")).toHaveLength(1);
  });

  test("[AUTO-006] a resume whose underlying_symbol is null shows the card without it and resumes", async () => {
    const template = '{"underlying_symbol":null,"contract_type":"CALL","currency":"USD"}';
    const s = await setup({
      ws: autoReplies("paused", {
        auto_get: (request, socket) => socket.send(reply("auto_get", runText("paused", { contract_template: template }), request)),
      }),
    });
    writeConfig(s.started, { real_trading: true });
    const asked: string[] = [];
    const result = await auto(["resume", "r1", ...REAL], s, { auth: terminal("y", asked) });
    expect(result.code).toBe(0);
    expect(cardOf(result.stderr)[1]).toBe("  Resume run r1: martingale · CALL");
    expect(result.stderr).not.toContain("null");
    expect(sent(s.pub, "active_symbols")).toEqual([]);
    expect(asked).toEqual([RESUME_QUESTION]);
    expect(sent(s.started.ws, "auto_resume")).toHaveLength(1);
  });

  describe("contract terms on the resume card", () => {
    const NAMED = "  Resume run r1: martingale on Volatility 100 Index · CALL";

    async function resumeLine(fields: string): Promise<string> {
      const s = await setup({ ws: pausedWithTemplate(fields) });
      writeConfig(s.started, { real_trading: true });
      const asked: string[] = [];
      const result = await auto(["resume", "r1", ...REAL], s, { auth: terminal("y", asked) });
      expect(result.code).toBe(0);
      expect(result.stderr).not.toMatch(/null|undefined/);
      expect(asked).toEqual([RESUME_QUESTION]);
      expect(sent(s.started.ws, "auto_resume")).toHaveLength(1);
      return cardOf(result.stderr)[1] ?? "";
    }

    test("[AUTO-006] a resume whose template has no duration keeps the card without one", async () => {
      expect(await resumeLine('"limit_order":null')).toBe(NAMED);
    });

    test.each([
      ["a duration in ticks", '"duration":5,"duration_unit":"t"', "5 ticks"],
      ["a duration of 1 minute", '"duration":1,"duration_unit":"m"', "1 minute"],
      ["a barrier", '"barrier":"+0.50"', "Barrier +0.50"],
      ["two barriers", '"barrier":"+0.50","barrier2":"-0.50"', "Barrier +0.50 · Barrier 2 -0.50"],
      ["a multiplier", '"multiplier":100', "Multiplier x100"],
      ["a growth rate", '"growth_rate":0.05', "Growth rate 0.05"],
      ["a take profit", '"limit_order":{"take_profit":5}', "Take profit 5 USD per contract"],
      ["a stop loss", '"limit_order":{"stop_loss":3.50}', "Stop loss 3.50 USD per contract"],
      [
        "limits sent as strings",
        '"limit_order":{"take_profit":"5","stop_loss":"3.50"}',
        "Take profit 5 USD per contract · Stop loss 3.50 USD per contract",
      ],
    ])("[AUTO-006] the resume card shows %s", async (_name, fields, shown) => {
      expect(await resumeLine(fields)).toBe(`${NAMED} · ${shown}`);
    });

    test("[AUTO-006] the resume card shows every term in order with raw digits, apart from the strategy stops", async () => {
      const fields =
        '"limit_order":{"stop_loss":3.50,"take_profit":5},"growth_rate":0.05,"multiplier":100,"barrier2":"-0.50","barrier":"+0.50","duration_unit":"m","duration":1';
      const s = await setup({ ws: pausedWithTemplate(fields) });
      writeConfig(s.started, { real_trading: true });
      const result = await auto(["resume", "r1", ...REAL], s, { auth: terminal("y") });
      expect(result.code).toBe(0);
      expect(cardOf(result.stderr).slice(1, 4)).toEqual([
        `${NAMED} · 1 minute · Barrier +0.50 · Barrier 2 -0.50 · Multiplier x100 · Growth rate 0.05 · Take profit 5 USD per contract · Stop loss 3.50 USD per contract`,
        "  Stake from 10.00 USD up to 200.00 USD per contract",
        "  Stops after a total loss of 50.00 USD or a total profit of 20 USD",
      ]);
    });

    test.each([
      ["a duration of null", '"duration":null,"duration_unit":"t"'],
      ["a duration unit with no duration", '"duration_unit":"t"'],
      ["a barrier of null", '"barrier":null,"barrier2":null'],
      ["a multiplier and growth rate of null", '"multiplier":null,"growth_rate":null'],
      ["a limit order of null", '"limit_order":null'],
      ["a take profit and stop loss of null", '"limit_order":{"take_profit":null,"stop_loss":null}'],
      [
        "every term of null",
        '"duration":null,"duration_unit":null,"barrier":null,"barrier2":null,"multiplier":null,"growth_rate":null,"limit_order":null',
      ],
    ])("[AUTO-006] a resume with %s leaves the term out and resumes", async (_name, fields) => {
      expect(await resumeLine(fields)).toBe(NAMED);
    });

    test.each([
      ["a duration with no duration_unit", '"duration":5'],
      ["a duration with a duration_unit of null", '"duration":5,"duration_unit":null'],
    ])("[AUTO-006] a resume with %s shows the duration as Duration 5", async (_name, fields) => {
      expect(await resumeLine(fields)).toBe(`${NAMED} · Duration 5`);
    });

    test("[AUTO-006] a resume with a duration and no unit shows it before the other terms", async () => {
      expect(await resumeLine('"duration":5,"barrier":"+0.50"')).toBe(`${NAMED} · Duration 5 · Barrier +0.50`);
    });

    test("[AUTO-006] a resume whose take profit is null still shows its stop loss", async () => {
      expect(await resumeLine('"limit_order":{"take_profit":null,"stop_loss":3}')).toBe(`${NAMED} · Stop loss 3 USD per contract`);
    });
  });

  test("[AUTO-006] a real-account start whose account currency isn't plain asks nothing and sends nothing", async () => {
    const s = await setup({ listBody: ESCAPED_CURRENCY_ACCOUNTS });
    writeConfig(s.started, { real_trading: true });
    const asked: string[] = [];
    const result = await auto([...REAL_START, ...REAL, "--output", "json"], s, { auth: terminal("y", asked) });
    expect(result.code).toBe(1);
    expect(lastError(result.stderr).message).toBe("The Deriv API sent a reply that the CLI can't read.");
    expect(result.stderr).not.toContain("\u001b");
    expect(asked).toEqual([]);
    nothingStarted(s);
  });
});

describe("[TSAF-009] the one-time --yes warning on a run", () => {
  test("[TSAF-009] A run with --yes writes the warning before auto_start, once", async () => {
    let stderrAtStart: string | undefined;
    const holder: { run?: ReturnType<typeof startAuto> } = {};
    const s = await setup({
      ws: autoReplies("paused", {
        auto_start: (request, socket, text) => {
          stderrAtStart = holder.run?.stderr();
          autoReplies()(request, socket, text);
        },
      }),
    });
    writeConfig(s.started, { real_trading: true, allow_real_with_yes: ["ROT90000002"] });
    holder.run = startAuto([...REAL_START, ...REAL, "--yes", "--output", "json"], s);
    expect(await holder.run.done).toBe(0);
    expect(stderrAtStart).toContain("Warning: --yes is placing real-money trades on ROT90000002 without asking.\n");
    const again = await auto([...REAL_START, ...REAL, "--yes", "--output", "json"], s);
    expect(again.code).toBe(0);
    expect(again.stderr).not.toContain("Warning: --yes");
    const resume = await auto(["resume", "r1", ...REAL, "--yes", "--output", "json"], s);
    expect(resume.code).toBe(0);
    expect(resume.stderr).not.toContain("Warning: --yes");
  });

  test("[TSAF-009] auto start refused by the stake limit writes no warning and records nothing, so the next --yes run warns", async () => {
    const s = await setup();
    const state = join(s.started.configDir, "yes-warned.staging.json");
    writeConfig(s.started, { real_trading: true, allow_real_with_yes: ["ROT90000002"] });
    const over = REAL_START.map((arg) => (arg === "10.00" ? "600.00" : arg));
    const refused = await auto([...over, ...REAL, "--yes", "--output", "json"], s);
    expect(refused.code).toBe(2);
    expect(refused.stderr).not.toContain("Warning: --yes");
    expect(sent(s.started.ws, "auto_start")).toHaveLength(0);
    expect(existsSync(state)).toBe(false);
    const next = await auto([...REAL_START, ...REAL, "--yes", "--output", "json"], s);
    expect(next.code).toBe(0);
    expect(next.stderr).toContain("Warning: --yes is placing real-money trades on ROT90000002 without asking.\n");
    expect(JSON.parse(readFileSync(state, "utf8"))).toEqual({ accounts: ["ROT90000002"], all: false });
  });

  test("[TSAF-009] auto start --yes whose account session can't be opened writes no warning and records nothing", async () => {
    const route: RouteHandler = (request, response) => {
      if (request.method !== "POST" || !request.path.endsWith("/otp")) return false;
      response.writeHead(500, { "Content-Type": "text/plain" }).end("Internal error");
      return true;
    };
    const s = await setup({ route });
    const state = join(s.started.configDir, "yes-warned.staging.json");
    writeConfig(s.started, { real_trading: true, allow_real_with_yes: ["ROT90000002"] });
    const result = await auto([...REAL_START, ...REAL, "--yes", "--output", "json"], s);
    expect(result.code).toBe(1);
    expect(result.stderr).not.toContain("Warning: --yes");
    expect(sent(s.started.ws, "auto_start")).toHaveLength(0);
    expect(existsSync(state) ? (JSON.parse(readFileSync(state, "utf8")) as { accounts: string[] }).accounts : []).not.toContain("ROT90000002");
  });

  test("[TSAF-009] auto start --dry-run and auto resume without --yes write no warning", async () => {
    const s = await setup();
    writeConfig(s.started, { real_trading: true, allow_real_with_yes: ["ROT90000002"] });
    const dryRun = await auto([...REAL_START, ...REAL, "--yes", "--dry-run", "--output", "json"], s);
    const resume = await auto(["resume", "r1", ...REAL, "--output", "json"], s, { auth: terminal("y") });
    expect(dryRun.code).toBe(0);
    expect(resume.code).toBe(0);
    expect(dryRun.stderr + resume.stderr).not.toContain("Warning: --yes");
    const resumeYes = await auto(["resume", "r1", ...REAL, "--yes", "--output", "json"], s);
    expect(resumeYes.stderr).toContain("Warning: --yes is placing real-money trades on ROT90000002 without asking.\n");
  });

  test("[TSAF-009] auto resume --yes writes the warning before auto_resume and records the account, once", async () => {
    let stderrAtResume: string | undefined;
    const holder: { run?: ReturnType<typeof startAuto> } = {};
    const s = await setup({
      ws: autoReplies("paused", {
        auto_resume: (request, socket, text) => {
          stderrAtResume = holder.run?.stderr();
          autoReplies("paused")(request, socket, text);
        },
      }),
    });
    const state = join(s.started.configDir, "yes-warned.staging.json");
    const path = writeConfig(s.started, { real_trading: true, allow_real_with_yes: ["ROT90000002"] });
    holder.run = startAuto(["resume", "r1", ...REAL, "--yes", "--output", "json"], s);
    expect(await holder.run.done).toBe(0);
    expect(stderrAtResume).toContain(
      "Warning: --yes is placing real-money trades on ROT90000002 without asking.\n" +
        "Scripts and AI agents using this setting can lose all the money in this\n" +
        "account. To stop it, remove ROT90000002 from allow_real_with_yes in\n" +
        `${path}. This warning shows once.\n`,
    );
    expect(JSON.parse(readFileSync(state, "utf8"))).toEqual({ accounts: ["ROT90000002"], all: false });
    const again = await auto(["resume", "r1", ...REAL, "--yes", "--output", "json"], s);
    expect(again.code).toBe(0);
    expect(again.stderr).not.toContain("Warning: --yes");
    expect(sent(s.started.ws, "auto_resume")).toHaveLength(2);
  });

  test("[TSAF-009] auto resume --yes refused by the run's stake checks writes no warning and records nothing", async () => {
    const s = await setup();
    const state = join(s.started.configDir, "yes-warned.staging.json");
    writeConfig(s.started, { real_trading: true, allow_real_with_yes: ["ROT90000002"], max_stake: "100" });
    const result = await auto(["resume", "r1", ...REAL, "--yes", "--output", "json"], s);
    expect(result.code).toBe(2);
    expect(result.stderr).not.toContain("Warning: --yes");
    expect(sent(s.started.ws, "auto_resume")).toEqual([]);
    expect(existsSync(state) ? (JSON.parse(readFileSync(state, "utf8")) as { accounts: string[] }).accounts : []).not.toContain("ROT90000002");
  });

  test("[TSAF-009] auto start --dry-run forgets an account no longer allowed, so --yes warns again", async () => {
    const s = await setup();
    const state = join(s.started.configDir, "yes-warned.staging.json");
    writeFileSync(state, JSON.stringify({ accounts: ["ROT90000002"], all: false }));
    writeConfig(s.started, { real_trading: true });
    const dryRun = await auto([...REAL_START, ...REAL, "--dry-run", "--output", "json"], s);
    expect(dryRun.code).toBe(0);
    expect(dryRun.stderr).not.toContain("Warning: --yes");
    expect(JSON.parse(readFileSync(state, "utf8"))).toEqual({ accounts: [], all: false });
    writeConfig(s.started, { real_trading: true, allow_real_with_yes: ["ROT90000002"] });
    const again = await auto([...REAL_START, ...REAL, "--yes", "--output", "json"], s);
    expect(again.stderr).toContain("Warning: --yes is placing real-money trades on ROT90000002 without asking.\n");
  });
});

describe("[AUTO-007] the stake limit of a real-account run", () => {
  const ON = { real_trading: true, allow_real_with_yes: true };
  const START = ["start", "martingale", "R_100", "--type", "CALL", "--duration", "5t", "--param", "take_profit=20", "--param", "stop_loss=50"];
  const CAPPED_START = ["start", "capped", "R_100", "--type", "CALL", "--duration", "5t", "--amount", "10"];
  const startParams = (s: Setup) => (sent(s.started.ws, "auto_start")[0]?.strategy_parameters ?? {}) as Record<string, unknown>;

  test("[AUTO-007] an initial_stake that isn't a plain amount gets AUTO-004's usage error first", async () => {
    const s = await setup();
    writeConfig(s.started, ON);
    const result = await auto([...START, "--param", "initial_stake=1e2", ...REAL, "--yes"], s);
    expect(result.code).toBe(2);
    expect(lastError(result.stderr)).toMatchObject({
      message: "Give initial_stake as an amount such as 10 or 10.50, with no sign, exponent or leading zeros.",
      hint: "Run `deriv auto strategies martingale` to see its parameters.",
    });
    nothingStarted(s);
    noAccountCall(s);
  });

  test("[AUTO-007] the CLI fills in max_stake", async () => {
    const s = await setup();
    writeConfig(s.started, ON);
    expect((await auto([...START, "--amount", "10", ...REAL, "--yes"], s)).code).toBe(0);
    expect(startParams(s).max_stake).toBe("500.00");
  });

  test("[AUTO-007] a max_stake within the limit is kept", async () => {
    const s = await setup();
    writeConfig(s.started, ON);
    expect((await auto([...START, "--amount", "10", "--param", "max_stake=200", ...REAL, "--yes"], s)).code).toBe(0);
    expect(startParams(s).max_stake).toBe("200");
  });

  test("[AUTO-007] a max_stake above the limit is refused before the OTP", async () => {
    const s = await setup();
    writeConfig(s.started, ON);
    const result = await auto([...START, "--amount", "10", "--param", "max_stake=800.00", ...REAL, "--yes"], s);
    expect(result.code).toBe(2);
    const error = lastError(result.stderr);
    expect(error.code).toBe("trade_refused");
    expect(error.message.split("\n")[0]).toBe("The strategy's max_stake 800.00 USD is above your stake limit of 500.00 USD, so nothing was started.");
    nothingStarted(s);
  });

  test("[AUTO-007] an initial stake above the limit is refused", async () => {
    const s = await setup();
    writeConfig(s.started, ON);
    const result = await auto([...START, "--amount", "600", ...REAL, "--yes"], s);
    expect(result.code).toBe(2);
    expect(lastError(result.stderr).message.split("\n")[0]).toBe(
      "The initial stake 600 USD is above your stake limit of 500.00 USD, so nothing was started.",
    );
    nothingStarted(s);
  });

  test("[AUTO-007] a max_stake the CLI can't compare also says how to change the limit", async () => {
    const s = await setup();
    writeConfig(s.started, ON);
    const result = await auto([...START, "--amount", "10", "--param", "max_stake=abc", ...REAL, "--yes"], s);
    expect(result.code).toBe(2);
    const lines = lastError(result.stderr).message.split("\n");
    expect(lines[0]).toBe("The CLI can't compare max_stake with your stake limit of 500.00 USD, so nothing was started.");
    expect(lines[1]).toMatch(/^To change the limit, edit .+ and set "max_stake" to an amount/);
    expect(result.stderr).not.toContain("abc");
    nothingStarted(s);
  });

  test("[AUTO-007] a filled-in max_stake is checked against the strategy's schema", async () => {
    const s = await setup({}, withStrategies(CAPPED));
    writeConfig(s.started, ON);
    const result = await auto([...CAPPED_START, ...REAL, "--yes"], s);
    expect(result.code).toBe(2);
    expect(lastError(result.stderr)).toMatchObject({
      message: "`/max_stake` must be at most 100.",
      hint: "Run `deriv auto strategies capped` to see its parameters.",
    });
    nothingStarted(s);
  });

  test("[AUTO-007] a strategy whose max_stake is an integer gets the limit as a whole number", async () => {
    const s = await setup({}, withStrategies(WHOLE));
    writeConfig(s.started, ON);
    const whole = ["start", "whole", "R_100", "--type", "CALL", "--duration", "5t", "--amount", "10"];
    expect((await auto([...whole, ...REAL, "--yes"], s)).code).toBe(0);
    const text = s.started.ws.requests.find((request) => request.includes('"auto_start"')) ?? "";
    expect(text).toContain('"max_stake":500');
    expect(text).not.toContain("500.00");
  });

  test("[AUTO-007] a strategy whose max_stake is an integer refuses a limit with a fraction", async () => {
    const s = await setup({}, withStrategies(WHOLE));
    const path = writeConfig(s.started, { ...ON, max_stake: "499.50" });
    const whole = ["start", "whole", "R_100", "--type", "CALL", "--duration", "5t", "--amount", "10"];
    const result = await auto([...whole, ...REAL, "--yes"], s);
    expect(result.code).toBe(2);
    expect(lastError(result.stderr)).toMatchObject({
      code: "trade_refused",
      message: `This strategy takes max_stake as a whole number, but your stake limit is 499.50 USD. Set max_stake to a whole number in ${path}. Nothing was started. ${CONFIG_LIST}`,
    });
    nothingStarted(s);
  });

  test("[AUTO-007] a strategy whose initial_stake is optional needs one on a real account", async () => {
    const s = await setup({}, withStrategies(LOOSE));
    writeConfig(s.started, ON);
    const loose = ["start", "loose", "R_100", "--type", "CALL", "--duration", "5t", "--param", "take_profit=5"];
    const real = await auto([...loose, ...REAL, "--yes"], s);
    expect(real.code).toBe(2);
    expect(lastError(real.stderr)).toMatchObject({
      code: "trade_refused",
      message: `Give the initial stake with --amount or --param initial_stake, so the CLI can check it against your stake limit. Nothing was started. ${CONFIG_LIST}`,
    });
    nothingStarted(s);
    expect((await auto(loose, s)).code).toBe(0);
    expect(startParams(s)).toEqual({ take_profit: "5" });
  });

  test("[AUTO-007] a strategy with no max_stake in its schema is refused on real and starts on demo", async () => {
    const s = await setup({}, withStrategies(FLAT));
    writeConfig(s.started, ON);
    const flat = ["start", "flat", "R_100", "--type", "CALL", "--duration", "5t", "--amount", "1"];
    const real = await auto([...flat, ...REAL, "--yes"], s);
    expect(real.code).toBe(2);
    expect(lastError(real.stderr).message).toBe(
      `This strategy has no stake limit, so the CLI can't keep it within max_stake on a real account. It works on demo. ${CONFIG_LIST}`,
    );
    nothingStarted(s);
    expect((await auto(flat, s)).code).toBe(0);
    expect(sent(s.started.ws, "auto_start")).toHaveLength(1);
    expect(startParams(s)).toEqual({ initial_stake: "1" });
  });

  test("[AUTO-007] max_stake false checks nothing", async () => {
    const s = await setup();
    writeConfig(s.started, { ...ON, max_stake: false });
    expect((await auto([...START, "--amount", "900", ...REAL, "--yes"], s)).code).toBe(0);
    expect(startParams(s)).toEqual({ take_profit: "20", stop_loss: "50", initial_stake: "900" });
  });

  test("[AUTO-007] demo has no stake checks", async () => {
    const s = await setup();
    expect((await auto([...START, "--amount", "900", "--param", "max_stake=5000"], s)).code).toBe(0);
    expect(startParams(s)).toMatchObject({ initial_stake: "900", max_stake: "5000" });
  });

  test("[AUTO-007] resume of a run with no limit is refused", async () => {
    const s = await setup({
      ws: autoReplies("paused", {
        auto_get: (request, socket) =>
          socket.send(reply("auto_get", runText("paused", { strategy_parameters: '{"initial_stake":"10.00","stop_loss":"50.00"}' }), request)),
      }),
    });
    writeConfig(s.started, ON);
    const result = await auto(["resume", "r1", ...REAL, "--yes"], s);
    expect(result.code).toBe(2);
    expect(lastError(result.stderr).message).toBe(
      `Run r1 has no stake limit, so the CLI can't keep it within max_stake on a real account. Nothing was resumed. ${CONFIG_LIST}`,
    );
    expect(sent(s.started.ws, "auto_resume")).toEqual([]);
  });

  test("[AUTO-007] a max_stake of 0 is refused and starts nothing", async () => {
    const s = await setup();
    writeConfig(s.started, ON);
    const result = await auto([...START, "--amount", "10", "--param", "max_stake=0", ...REAL, "--yes"], s);
    expect(result.code).toBe(2);
    expect(lastError(result.stderr)).toMatchObject({
      code: "trade_refused",
      message: `The strategy's max_stake 0 USD isn't above 0, so the CLI can't keep the run within your stake limit. Nothing was started. ${CONFIG_LIST}`,
    });
    nothingStarted(s);
  });

  test("[AUTO-007] a stake limit of 0 refuses a start and a dry run says so", async () => {
    const s = await setup({}, withStrategies(UNCAPPED_START));
    writeConfig(s.started, { ...ON, max_stake: "0" });
    const open = ["start", "open", "R_100", "--type", "CALL", "--duration", "5t", "--param", "take_profit=5", ...REAL, "--yes"];
    const result = await auto(open, s);
    expect(result.code).toBe(2);
    const error = lastError(result.stderr);
    expect(error.code).toBe("trade_refused");
    expect(error.message.split("\n")[0]).toBe("Your stake limit is 0 USD, so the CLI can't keep a run within it. Nothing was started.");
    expect(error.message.endsWith(`\n${CONFIG_LIST}`)).toBe(true);
    nothingStarted(s);

    const dry = await auto([...open, "--dry-run", "--output", "json"], s);
    expect(dry.code).toBe(0);
    expect((JSON.parse(dry.stdout) as { strategy_parameters: object }).strategy_parameters).toEqual({ take_profit: "5" });
    expect(dry.stderr).toBe(`Note: without --dry-run, this run would be refused: your stake limit is 0 USD. ${CONFIG_LIST}\n`);
    nothingStarted(s);
  });

  test("[AUTO-007] a max_stake below the initial stake is refused and starts nothing", async () => {
    const s = await setup();
    writeConfig(s.started, ON);
    const result = await auto([...START, "--amount", "10", "--param", "max_stake=5", ...REAL, "--yes"], s);
    expect(result.code).toBe(2);
    expect(lastError(result.stderr)).toMatchObject({
      code: "trade_refused",
      message: `The strategy's max_stake 5 USD is below the initial stake of 10 USD, so nothing was started. ${CONFIG_LIST}`,
    });
    nothingStarted(s);
  });

  test("[AUTO-007] a dry run with a max_stake of 0 prints the record and the note", async () => {
    const s = await setup();
    writeConfig(s.started, ON);
    const result = await auto([...START, "--amount", "10", "--param", "max_stake=0", ...REAL, "--yes", "--dry-run", "--output", "json"], s);
    expect(result.code).toBe(0);
    expect((JSON.parse(result.stdout) as { strategy_parameters: object }).strategy_parameters).toMatchObject({ max_stake: "0" });
    expect(result.stderr).toBe(`Note: without --dry-run, this run would be refused: the strategy's max_stake 0 USD isn't above 0. ${CONFIG_LIST}\n`);
    expect(s.started.ws.connections).toBe(0);
  });

  test("[AUTO-007] resume of a run whose max_stake is 0 is refused", async () => {
    const s = await setup({
      ws: autoReplies("paused", {
        auto_get: (request, socket) =>
          socket.send(reply("auto_get", runText("paused", { strategy_parameters: '{"initial_stake":"10.00","max_stake":"0.00"}' }), request)),
      }),
    });
    writeConfig(s.started, ON);
    const result = await auto(["resume", "r1", ...REAL, "--yes"], s);
    expect(result.code).toBe(2);
    expect(lastError(result.stderr)).toMatchObject({
      code: "trade_refused",
      message: `Run r1's max_stake 0.00 USD isn't above 0, so the CLI can't keep the run within your stake limit. Nothing was resumed. ${CONFIG_LIST}`,
    });
    expect(sent(s.started.ws, "auto_resume")).toEqual([]);
  });

  test("[AUTO-007] resume of a run above the limit is refused", async () => {
    const s = await setup();
    writeConfig(s.started, { ...ON, max_stake: "100" });
    const result = await auto(["resume", "r1", ...REAL, "--yes"], s);
    expect(result.code).toBe(2);
    expect(lastError(result.stderr).message.split("\n")[0]).toBe(
      "Run r1's max_stake 200.00 USD is above your stake limit of 100 USD, so nothing was resumed.",
    );
    expect(sent(s.started.ws, "auto_resume")).toEqual([]);
  });
});

describe("[AUTO-008] --dry-run", () => {
  const note = (reason: string) => `Note: without --dry-run, this run would be refused: ${reason}. ${CONFIG_LIST}\n`;

  test("[AUTO-008] demo dry run prints the request and opens no account session", async () => {
    const s = await setup();
    const result = await auto([...DEMO_START, "--dry-run", "--output", "json"], s);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      account_id: "DOT90000001",
      account_type: "demo",
      strategy_id: "martingale",
      contract_template: {
        underlying_symbol: "R_100",
        contract_type: "CALL",
        duration: 5,
        duration_unit: "t",
        amount: 1,
        basis: "stake",
        currency: "USD",
      },
      strategy_parameters: { take_profit: "5", stop_loss: "5", initial_stake: "1" },
    });
    expect(result.stderr).toBe("");
    expect(s.started.otpRequests()).toEqual([]);
    expect(s.started.ws.connections).toBe(0);
    expect(sentRequests(s.pub).map(withoutReqId)).toEqual([{ auto_list_strategies: 1 }]);
  });

  test("[AUTO-008] demo dry run keeps the digits of the template's amount", async () => {
    const s = await setup();
    const argv = [
      "start",
      "martingale",
      "R_100",
      "--type",
      "CALL",
      "--duration",
      "5t",
      "--param",
      "initial_stake=1.00",
      "--param",
      "take_profit=5",
      "--param",
      "stop_loss=5",
    ];
    const result = await auto([...argv, "--dry-run", "--output", "json"], s);
    expect(result.code).toBe(0);
    expect(result.stdout).toMatch(/"amount": ?1\.00,/);
    expect(result.stdout).toMatch(/"basis": ?"stake"/);
  });

  test("[AUTO-008] a dry run with an initial_stake that isn't a plain amount exits 2 before sign-in", async () => {
    const s = await setup();
    writeConfig(s.started, { real_trading: true, allow_real_with_yes: true });
    const argv = [
      "start",
      "martingale",
      "R_100",
      "--type",
      "CALL",
      "--duration",
      "5t",
      "--param",
      "initial_stake=1e2",
      "--param",
      "take_profit=5",
      "--param",
      "stop_loss=5",
    ];
    const result = await auto([...argv, "--account", "ROT90000002", "--dry-run", "--output", "json"], s);
    expect(result.code).toBe(2);
    expect(result.stdout).toBe("");
    expect(lastError(result.stderr)).toMatchObject({
      message: "Give initial_stake as an amount such as 10 or 10.50, with no sign, exponent or leading zeros.",
      hint: "Run `deriv auto strategies martingale` to see its parameters.",
    });
    expect(result.stderr).not.toContain("Note: without --dry-run");
    noAccountCall(s);
  });

  test("[AUTO-008] real dry run with real_trading off fills in max_stake and writes the note", async () => {
    const s = await setup();
    const result = await auto([...REAL_START, ...REAL, "--dry-run", "--output", "json"], s);
    expect(result.code).toBe(0);
    expect((JSON.parse(result.stdout) as { strategy_parameters: object }).strategy_parameters).toEqual({
      take_profit: "20",
      stop_loss: "50.00",
      initial_stake: "10.00",
      max_stake: "500.00",
    });
    expect(result.stderr).toBe(note("real-money trading is turned off for ROT90000002"));
    expect(s.started.ws.connections).toBe(0);
    expect(s.started.otpRequests()).toEqual([]);
  });

  test("[AUTO-008] a real dry run above the limit writes the stake reason", async () => {
    const s = await setup();
    writeConfig(s.started, { real_trading: true, allow_real_with_yes: true });
    const result = await auto([...REAL_START, "--param", "max_stake=800", ...REAL, "--yes", "--dry-run"], s);
    expect(result.code).toBe(0);
    expect(result.stderr).toBe(note("the strategy's max_stake 800 USD is above your stake limit of 500.00 USD"));
    expect(s.started.ws.connections).toBe(0);
  });

  test("[AUTO-008] a real dry run with --yes while allow_real_with_yes is off writes the note", async () => {
    const s = await setup();
    writeConfig(s.started, { real_trading: true, allow_real_with_yes: false });
    const asked: string[] = [];
    const result = await auto([...REAL_START, ...REAL, "--yes", "--dry-run"], s, { auth: terminal("y", asked) });
    expect(result.code).toBe(0);
    expect(result.stderr).toContain(note("--yes doesn't work on ROT90000002"));
    expect(asked).toEqual([]);
    expect(s.started.ws.connections).toBe(0);
  });

  test("[AUTO-008] a dry run with an invalid parameter still exits 2", async () => {
    const s = await setup();
    const result = await auto(["start", "dalembert", "R_100", "--type", "CALL", "--duration", "5t", "--amount", "1", "--dry-run"], s);
    expect(result.code).toBe(2);
    expect(lastError(result.stderr).message).toBe("The strategy needs the parameters `unit`, `take_profit` and `stop_loss`.");
  });

  test("[AUTO-008] a dry run whose filled-in max_stake fails the schema exits 2 and prints no request", async () => {
    const s = await setup({}, withStrategies(CAPPED));
    writeConfig(s.started, { real_trading: true, allow_real_with_yes: true });
    const argv = ["start", "capped", "R_100", "--type", "CALL", "--duration", "5t", "--amount", "10"];
    const result = await auto([...argv, ...REAL, "--yes", "--dry-run"], s);
    expect(result.code).toBe(2);
    expect(lastError(result.stderr).message).toBe("`/max_stake` must be at most 100.");
    expect(result.stdout).toBe("");
  });

  test("[AUTO-008] --follow with --dry-run exits 2 before any request", async () => {
    const s = await setup();
    const result = await auto([...DEMO_START, "--dry-run", "--follow"], s);
    expect(result.code).toBe(2);
    expect(lastError(result.stderr).message).toBe("--follow doesn't work with --dry-run, because nothing is started.");
    nothingSent(s);
  });
});

describe("[AUTO-009] one auto_start or auto_resume, never retried", () => {
  const silent: StubHandler = () => {};

  test("[AUTO-009] no reply after auto_start", async () => {
    const s = await setup({ ws: autoReplies("paused", { auto_start: silent }), timeoutMs: 300 });
    const result = await auto(DEMO_START, s);
    expect(result.code).toBe(1);
    expect(lastError(result.stderr).message).toBe(
      "No reply from the Deriv API within 0.3 seconds. The run may have started: run `deriv auto list` to check, and `deriv auto stop <run_id>` to stop it.",
    );
    expect(sent(s.started.ws, "auto_start")).toHaveLength(1);
  });

  test("[AUTO-009] connection closed after auto_start", async () => {
    const s = await setup({ ws: autoReplies("paused", { auto_start: (_request, socket) => socket.close() }) });
    const result = await auto(DEMO_START, s);
    expect(result.code).toBe(1);
    expect(lastError(result.stderr).message).toBe(
      "The connection to the Deriv API closed before a reply arrived. The run may have started: run `deriv auto list` to check, and `deriv auto stop <run_id>` to stop it.",
    );
    expect(sent(s.started.ws, "auto_start")).toHaveLength(1);
  });

  test("[AUTO-009] Ctrl+C after auto_start was sent", async () => {
    const s = await setup({ ws: autoReplies("paused", { auto_start: silent }) });
    const timers = trackTimers(REPLY_TIMEOUT);
    try {
      const run = startAuto(DEMO_START, s, { timeoutMs: REPLY_TIMEOUT });
      await vi.waitFor(() => expect(sent(s.started.ws, "auto_start")).toHaveLength(1));
      run.interrupt();
      expect(await run.done).toBe(1);
      expect(lastError(run.stderr()).message).toBe(
        "Stopped waiting for the Deriv API's reply. The run may have started: run `deriv auto list` to check, and `deriv auto stop <run_id>` to stop it.",
      );
      expect(sent(s.started.ws, "auto_start")).toHaveLength(1);
      expect(timers.live()).toBe(0);
    } finally {
      timers.restore();
    }
  });

  test("[AUTO-009] no Ctrl+C handler before auto_resume is sent", async () => {
    const s = await setup({ ws: autoReplies("paused", { auto_get: silent }), timeoutMs: 300 });
    const run = startAuto(["resume", "r1"], s);
    await vi.waitFor(() => expect(sent(s.started.ws, "auto_get")).toHaveLength(1));
    expect(() => run.interrupt()).toThrow("No interrupt handler is registered.");
    expect(await run.done).toBe(1);
    expect(sent(s.started.ws, "auto_resume")).toEqual([]);
  });

  test("[AUTO-009] Ctrl+C before auto_start is written starts nothing", async () => {
    const stalled = await startStalledServer("/trading/v1/options/ws/demo");
    try {
      const s = await setup({ otpUrl: (_id, type) => `${stalled.origin}/trading/v1/options/ws/${type}?otp=${OTP}` });
      const run = startAuto(DEMO_START, s, { accountWsOrigin: stalled.origin });
      await vi.waitFor(() => expect(stalled.connections).toBe(1));
      run.interrupt();
      expect(await run.done).toBe(1);
      expect(lastError(run.stderr()).message).toBe("Cancelled. Nothing was started.");
      expect(s.started.ws.requests).toEqual([]);
    } finally {
      await stalled.close();
    }
  });

  test("[AUTO-009] a connection that closes before auto_start is written starts nothing", async () => {
    const closing = await startClosingServer();
    try {
      const s = await setup({ otpUrl: (_id, type) => `${closing.origin}/trading/v1/options/ws/${type}?otp=${OTP}` });
      const result = await auto(DEMO_START, s, { accountWsOrigin: closing.origin });
      expect(result.code).toBe(1);
      expect(lastError(result.stderr).message).toBe(`Could not connect to the Deriv API at ${new URL(closing.url).host}. Nothing was started.`);
      expect(s.started.ws.requests).toEqual([]);
    } finally {
      await closing.close();
    }
  });

  test("[AUTO-009] a connection that never opens keeps its own message and starts nothing", async () => {
    const stalled = await startStalledServer("/trading/v1/options/ws/demo");
    try {
      const s = await setup({ otpUrl: (_id, type) => `${stalled.origin}/trading/v1/options/ws/${type}?otp=${OTP}`, timeoutMs: 200 });
      const result = await auto(DEMO_START, s, { accountWsOrigin: stalled.origin, timeoutMs: 200 });
      expect(result.code).toBe(1);
      expect(lastError(result.stderr).message).toBe(
        `Could not connect to the Deriv API at ${new URL(stalled.url).host} within 0.2 seconds. Nothing was started.`,
      );
      expect(s.started.ws.requests).toEqual([]);
    } finally {
      await stalled.close();
    }
  });

  test("[AUTO-009] a connection that closes before auto_resume is written resumes nothing", async () => {
    const s = await setup({
      ws: autoReplies("paused", {
        auto_get: (request, socket) => {
          socket.send(reply("auto_get", runText("paused"), request));
          socket.close();
        },
      }),
    });
    writeConfig(s.started, { real_trading: true });
    const slowYes = async (): Promise<string> => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      return "y";
    };
    const result = await auto(["resume", "r1", ...REAL], s, { auth: terminal(slowYes) });
    expect(result.code).toBe(1);
    expect(lastError(result.stderr).message).toBe("The connection to the Deriv API closed. Nothing was resumed.");
    expect(sent(s.started.ws, "auto_resume")).toEqual([]);
  });

  test("[AUTO-009] Ctrl+C after auto_resume was sent", async () => {
    const s = await setup({ ws: autoReplies("paused", { auto_resume: silent }) });
    const timers = trackTimers(REPLY_TIMEOUT);
    try {
      const run = startAuto(["resume", "r1"], s, { timeoutMs: REPLY_TIMEOUT });
      await vi.waitFor(() => expect(sent(s.started.ws, "auto_resume")).toHaveLength(1));
      run.interrupt();
      expect(await run.done).toBe(1);
      expect(lastError(run.stderr()).message).toBe(
        "Stopped waiting for the Deriv API's reply. The run may have resumed: run `deriv auto get r1` to check.",
      );
      expect(sent(s.started.ws, "auto_resume")).toHaveLength(1);
      expect(timers.live()).toBe(0);
    } finally {
      timers.restore();
    }
  });

  test("[AUTO-009] [CLX-004] an API error on auto_start says nothing about the run", async () => {
    const s = await setup({ ws: autoReplies("paused", { auto_start: apiError("InvalidContractType", "Contract type not offered.") }) });
    const result = await auto(DEMO_START, s);
    expect(result.code).toBe(1);
    expect(lastError(result.stderr)).toEqual({
      code: "api_error",
      apiCode: "InvalidContractType",
      message: "Contract type not offered.",
      exitCode: 1,
    });
    expect(sent(s.started.ws, "auto_start")).toHaveLength(1);
  });

  test("[CLX-004] Auto start: a rejected contract option points to deriv market contracts", async () => {
    const rejected = "Multiplier is not in acceptable range. Accepts 40,100,200,300,400.";
    const s = await setup({ ws: autoReplies("paused", { auto_start: apiError("ContractBuyValidationError", rejected) }) });
    const result = await auto(DEMO_START, s);
    expect(result.code).toBe(1);
    expect(lastError(result.stderr)).toEqual({
      code: "api_error",
      message: rejected,
      exitCode: 1,
      apiCode: "ContractBuyValidationError",
      hint: "Run `deriv market contracts <symbol>` to see the contract types and options for a symbol.",
    });
    expect(lastError(result.stderr).message).not.toMatch(/may have started/i);
    expect(sent(s.started.ws, "auto_start")).toHaveLength(1);
  });

  test("[AUTO-009] an unreadable auto_start or auto_resume reply", async () => {
    const unreadable: StubHandler = (request, socket) => socket.send(reply(Object.keys(request)[0] ?? "", "{}", request));
    const s = await setup({ ws: autoReplies("paused", { auto_start: unreadable, auto_resume: unreadable }) });
    const start = await auto(DEMO_START, s);
    expect(start.code).toBe(1);
    expect(lastError(start.stderr).message).toBe(START_UNREADABLE);
    const resume = await auto(["resume", "r1"], s);
    expect(resume.code).toBe(1);
    expect(lastError(resume.stderr).message).toBe(resumeUnreadable("r1"));
    expect(sent(s.started.ws, "auto_start")).toHaveLength(1);
    expect(sent(s.started.ws, "auto_resume")).toHaveLength(1);
  });
});

describe("[AUTO-014] a reply that holds a secret is never written", () => {
  const SECRET_REPLY = "The Deriv API sent a reply that holds a secret, so the CLI won't print it.";
  /** A run record with a `stop_reason` that holds the one-time URL's `otp`. */
  const leaking = (status: string) => runText(status).replace('"strategy_id"', `"stop_reason":${JSON.stringify(`saw ${OTP}`)},"strategy_id"`);

  const START_NOTE =
    "The run started, but the Deriv API's reply holds a secret, so the CLI won't print it. Run `deriv auto list` to see it, and `deriv auto stop <run_id>` to stop it.\n";
  const RESUME_NOTE =
    "The run resumed, but the Deriv API's reply holds a secret, so the CLI won't print it. Run `deriv auto get r1` to see it. It keeps buying until it stops or you run `deriv auto stop r1`.\n";
  const pauseNote = (command: string, done: string) =>
    `The Deriv API accepted the ${command} request, but its reply holds a secret, so the CLI won't print it. Run \`deriv auto get r1\` to check whether it ${done}.\n`;

  for (const format of ["table", "json", "ndjson"] as const) {
    test(`[AUTO-014] [CRED-006] an auto_start reply holding the token exits 0 with a note in ${format}`, async () => {
      const s = await setup({
        ws: autoReplies("paused", { auto_start: (request, socket) => socket.send(reply("auto_start", leaking("running"), request)) }),
      });
      const result = await auto([...DEMO_START, "--output", format], s);
      expect(result.code).toBe(0);
      expect(result.stdout).toBe("");
      expect(result.stderr).toBe(START_NOTE);
      expect(result.stderr).not.toContain(SECRET_REPLY);
      expect(result.stderr).not.toContain("r1");
      expect(sent(s.started.ws, "auto_start")).toHaveLength(1);
    });

    test(`[AUTO-014] [CRED-006] an auto_start --follow whose first record holds the token exits 0 with a note in ${format}`, async () => {
      const s = await setup({
        ws: autoReplies("paused", { auto_start: (request, socket) => socket.send(reply("auto_start", leaking("running"), request)) }),
      });
      const result = await auto([...DEMO_START, "--follow", "--output", format], s);
      expect(result.code).toBe(0);
      expect(result.stdout).toBe("");
      expect(result.stderr).toBe(START_NOTE);
      expect(result.stderr).not.toContain(OTP);
      expect(sent(s.started.ws, "auto_start")).toHaveLength(1);
      expect(sent(s.started.ws, "auto_get")).toEqual([]);
    });

    test(`[AUTO-014] a --follow update holding the token ends the command in ${format}`, async () => {
      const s = await setup({
        ws: autoReplies("paused", {
          auto_get: (request, socket) => socket.send(reply("auto_get", leaking("running"), request).replace(/}$/, ',"subscription":{"id":"sub-1"}}')),
        }),
      });
      const result = await auto(["get", "r1", "--follow", "--output", format], s);
      expect(result.code).toBe(1);
      expect(result.stderr).toContain(SECRET_REPLY);
      expect(result.stdout).not.toContain(OTP);
      expect(result.stderr).not.toContain(OTP);
    });
  }

  for (const format of ["table", "json", "ndjson"] as const) {
    test(`[AUTO-014] [CRED-006] a resumed run whose reply holds a secret exits 0 with a note in ${format}`, async () => {
      const s = await setup({
        ws: autoReplies("paused", { auto_resume: (request, socket) => socket.send(reply("auto_resume", leaking("running"), request)) }),
      });
      const result = await auto(["resume", "r1", "--output", format], s);
      expect(result.code).toBe(0);
      expect(result.stdout).toBe("");
      expect(result.stderr).toBe(RESUME_NOTE);
      expect(result.stderr).not.toContain(SECRET_REPLY);
      expect(sent(s.started.ws, "auto_resume")).toHaveLength(1);
    });
  }

  describe("a secret only the global guard catches", () => {
    /** Lets the run record through the pre-check, so only the guard on the written text sees the secret. */
    const blindPreCheck = () => {
      const real = publicApi.holdsSecret;
      const spy = vi.spyOn(publicApi, "holdsSecret").mockImplementation((text, secrets) => (text.endsWith("\n") ? real(text, secrets) : false));
      return () => spy.mockRestore();
    };

    test.each(["table", "json", "ndjson"] as const)("[AUTO-014] [CRED-006] auto start exits 0 with a note in %s", async (format) => {
      const restore = blindPreCheck();
      try {
        const s = await setup({
          ws: autoReplies("paused", { auto_start: (request, socket) => socket.send(reply("auto_start", leaking("running"), request)) }),
        });
        const result = await auto([...DEMO_START, "--output", format], s);
        expect(result.code).toBe(0);
        expect(result.stdout).toBe("");
        expect(result.stderr).toBe(START_NOTE);
      } finally {
        restore();
      }
    });

    test.each(["json", "ndjson"] as const)("[AUTO-014] [CRED-006] auto start --follow exits 0 with a note in %s", async (format) => {
      const restore = blindPreCheck();
      try {
        const s = await setup({
          ws: autoReplies("paused", { auto_start: (request, socket) => socket.send(reply("auto_start", leaking("running"), request)) }),
        });
        const result = await auto([...DEMO_START, "--follow", "--output", format], s);
        expect(result.code).toBe(0);
        expect(result.stdout).toBe("");
        expect(result.stderr).toBe(START_NOTE);
        expect(sent(s.started.ws, "auto_get")).toEqual([]);
      } finally {
        restore();
      }
    });

    test.each(["json", "ndjson"] as const)("[AUTO-014] [CRED-006] auto resume exits 0 with a note in %s", async (format) => {
      const restore = blindPreCheck();
      try {
        const s = await setup({
          ws: autoReplies("paused", { auto_resume: (request, socket) => socket.send(reply("auto_resume", leaking("running"), request)) }),
        });
        const result = await auto(["resume", "r1", "--output", format], s);
        expect(result.code).toBe(0);
        expect(result.stdout).toBe("");
        expect(result.stderr).toBe(RESUME_NOTE);
      } finally {
        restore();
      }
    });

    for (const [command, done] of [
      ["pause", "paused"],
      ["stop", "stopped"],
    ] as const) {
      test.each(["json", "ndjson"] as const)(`[AUTO-014] [CRED-006] auto ${command} exits 0 with a note in %s`, async (format) => {
        const restore = blindPreCheck();
        try {
          const call = `auto_${command}`;
          const s = await setup({ ws: autoReplies("paused", { [call]: (request, socket) => socket.send(reply(call, leaking(done), request)) }) });
          const result = await auto([command, "r1", "--output", format], s);
          expect(result.code).toBe(0);
          expect(result.stdout).toBe("");
          expect(result.stderr).toBe(pauseNote(command, done));
        } finally {
          restore();
        }
      });
    }
  });

  test("[AUTO-014] a run_id that holds the token never reaches the stderr note", async () => {
    const s = await setup();
    const result = await auto(["get", OTP, "--follow", "--output", "ndjson"], s);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain(SECRET_REPLY);
    expect(result.stderr).not.toContain(OTP);
    expect(sent(s.started.ws, "auto_get")).toEqual([]);
  });

  for (const [part, field, secret] of [
    ["run_id", "run_id", OTP],
    ["strategy_id", "strategy_id", STORED_TOKEN],
  ] as const) {
    test(`[AUTO-014] an auto_get reply whose ${part} holds a secret ends resume before any message`, async () => {
      const s = await setup({
        ws: autoReplies("paused", {
          auto_get: (request, socket) => socket.send(reply("auto_get", runText("paused", { [field]: JSON.stringify(secret) }), request)),
        }),
      });
      writeConfig(s.started, { real_trading: true });
      const asked: string[] = [];
      const result = await auto(["resume", "r1", ...REAL, "--output", "json"], s, { auth: terminal("y", asked) });
      expect(result.code).toBe(1);
      expect(lastError(result.stderr).message).toBe(SECRET_REPLY);
      expect(asked).toEqual([]);
      expect(sent(s.started.ws, "auto_resume")).toEqual([]);
      expect(result.stdout).not.toContain(secret);
      expect(result.stderr).not.toContain(secret);
    });
  }

  test("[AUTO-014] a run record from list, get or resume is checked too", async () => {
    const leaks: StubHandler = (request, socket) => {
      const name = Object.keys(request)[0] ?? "";
      const body = name === "auto_list" ? `{"runs":[${leaking("running")}]}` : leaking(name === "auto_resume" ? "running" : "paused");
      socket.send(reply(name, body, request));
    };
    const s = await setup({
      ws: autoReplies("paused", { auto_list: leaks, auto_get: leaks, auto_pause: leaks, auto_stop: leaks, auto_resume: leaks }),
    });
    for (const argv of [["list"], ["get", "r1"], ["resume", "r1"]]) {
      const result = await auto([...argv, "--output", "json"], s);
      expect(result.code, argv[0]).toBe(1);
      expect(lastError(result.stderr).message, argv[0]).toBe(SECRET_REPLY);
      expect(result.stdout, argv[0]).not.toContain(OTP);
    }
  });

  for (const [command, done] of [
    ["pause", "paused"],
    ["stop", "stopped"],
  ] as const) {
    test(`[AUTO-014] [CRED-006] a ${command} record that holds a secret exits 0 with a note that says to check whether the run ${done}`, async () => {
      const call = `auto_${command}`;
      const s = await setup({
        ws: autoReplies("paused", { [call]: (request, socket) => socket.send(reply(call, leaking(done), request)) }),
      });
      const result = await auto([command, "r1", "--output", "json"], s);
      expect(result.code).toBe(0);
      expect(result.stdout).toBe("");
      expect(result.stderr).toBe(pauseNote(command, done));
      expect(result.stderr).not.toContain(SECRET_REPLY);
      expect(result.stderr).not.toContain(OTP);
      expect(sentRequests(s.started.ws).map(withoutReqId)).toEqual([{ [call]: 1, run_id: "r1" }]);
    });
  }
});

describe("[AUTO-014] percent-encoded secrets and an apiCode that holds one", () => {
  const SECRET_REPLY = "The Deriv API sent a reply that holds a secret, so the CLI won't print it.";
  const stopReason = (status: string, text: string) =>
    runText(status).replace('"strategy_id"', `"stop_reason":${JSON.stringify(text)},"strategy_id"`);
  const recordReplies =
    (text: () => string): StubHandler =>
    (request, socket) => {
      const name = Object.keys(request)[0] ?? "";
      const status =
        name === "auto_pause"
          ? "paused"
          : name === "auto_stop"
            ? "stopped"
            : name === "auto_list"
              ? "running"
              : name === "auto_get"
                ? "paused"
                : "running";
      const body = name === "auto_list" ? `{"runs":[${stopReason(status, text())}]}` : stopReason(status, text());
      const sentText = reply(name, body, request);
      socket.send(request.subscribe === 1 ? sentText.replace(/}$/, ',"subscription":{"id":"sub-1"}}') : sentText);
    };
  const handlers = (text: () => string, calls = ["auto_list", "auto_get", "auto_start", "auto_resume", "auto_pause", "auto_stop"]) =>
    autoReplies("paused", Object.fromEntries(calls.map((name) => [name, recordReplies(text)])));
  const START_NOTE =
    "The run started, but the Deriv API's reply holds a secret, so the CLI won't print it. Run `deriv auto list` to see it, and `deriv auto stop <run_id>` to stop it.\n";
  const pauseNote = (command: string, done: string) =>
    `The Deriv API accepted the ${command} request, but its reply holds a secret, so the CLI won't print it. Run \`deriv auto get r1\` to check whether it ${done}.\n`;
  /** The reads fail with the secret message; the accepted actions exit 0 with their note. */
  const COMMANDS: [string[], string, number][] = [
    [["list"], SECRET_REPLY, 1],
    [["get", "r1"], SECRET_REPLY, 1],
    [["get", "r1", "--follow"], SECRET_REPLY, 1],
    [DEMO_START, START_NOTE, 0],
    [["pause", "r1"], pauseNote("pause", "paused"), 0],
    [["stop", "r1"], pauseNote("stop", "stopped"), 0],
  ];

  test.each(LEAK_CASES)("[AUTO-014] [CRED-006] [GAPI-011] no auto command prints a run record holding %s", async (_label, leak) => {
    let origin = "";
    const s = await setup({ ws: handlers(() => leak.text(origin)), ...(leak.otpUrl && { otpUrl: leak.otpUrl }) });
    origin = new URL(s.started.ws.url).origin.replace(/^http/, "ws");
    for (const format of FORMATS) {
      for (const [argv, expected, code] of COMMANDS) {
        const result = await auto([...argv, "--output", format], s);
        const name = `${argv.join(" ")} ${format}`;
        expect(result.code, name).toBe(code);
        expect(result.stdout, name).not.toContain(leak.text(origin));
        expect(result.stderr, name).not.toContain(leak.text(origin));
        expect(result.stderr, name).toContain(expected);
        if (code === 0) {
          expect(result.stdout, name).toBe("");
          expect(result.stderr, name).not.toContain(SECRET_REPLY);
        }
      }
    }
  });

  test.each(LEAK_CASES)("[AUTO-014] [CRED-006] a resumed run whose reply holds %s exits 0 with a note", async (_label, leak) => {
    let origin = "";
    const s = await setup({ ws: handlers(() => leak.text(origin), ["auto_resume"]), ...(leak.otpUrl && { otpUrl: leak.otpUrl }) });
    origin = new URL(s.started.ws.url).origin.replace(/^http/, "ws");
    for (const format of FORMATS) {
      const result = await auto(["resume", "r1", "--output", format], s);
      expect(result.code, format).toBe(0);
      expect(result.stdout, format).toBe("");
      expect(result.stderr, format).not.toContain(leak.text(origin));
      expect(result.stderr, format).not.toContain(SECRET_REPLY);
      expect(result.stderr, format).toContain(
        "The run resumed, but the Deriv API's reply holds a secret, so the CLI won't print it. Run `deriv auto get r1` to see it. " +
          "It keeps buying until it stops or you run `deriv auto stop r1`.\n",
      );
    }
  });

  test("[AUTO-014] [CRED-006] every auto command prints a run record with a stray percent sign and digits", async () => {
    for (const clean of CLEAN_TEXTS) {
      const s = await setup({ ws: handlers(() => clean) });
      for (const format of FORMATS) {
        for (const [argv] of [...COMMANDS.filter(([argv]) => !argv.includes("--follow")), [["resume", "r1"]]]) {
          const result = await auto([...argv, "--output", format], s);
          const name = `${argv.join(" ")} ${format} ${clean}`;
          expect(result.code, name).toBe(0);
          expect(result.stdout, name).toContain(asPrinted(clean, format));
        }
      }
    }
  });

  test.each([OTP, "otp%2DSECRET%2D4", STORED_TOKEN, "tok%2DSECRET%2D1"])(
    "[AUTO-014] [ASES-005] an API error whose code is %j exits 1 with the secret message",
    async (code) => {
      const s = await setup({
        ws: autoReplies("paused", { auto_list: apiError(code, "bad"), auto_pause: apiError(code, "bad"), auto_start: apiError(code, "bad") }),
      });
      for (const format of FORMATS) {
        for (const argv of [["list"], ["pause", "r1"], DEMO_START]) {
          const result = await auto([...argv, "--output", format], s);
          const name = `${argv[0]} ${format}`;
          expect(result.code, name).toBe(1);
          expect(result.stdout, name).toBe("");
          expect(result.stderr, name).toContain(SECRET_REPLY);
          expect(result.stderr, name).not.toContain(code);
        }
      }
    },
  );

  test.each(["otp%2DSECRET%2D4", "50% tok%2DSECRET%2D1"])(
    "[AUTO-014] [GAPI-010] an API error whose message holds %j keeps its clean code and hides the message",
    async (leak) => {
      const s = await setup({ ws: autoReplies("paused", { auto_pause: apiError("InvalidState", `bad ${leak}`) }) });
      const result = await auto(["pause", "r1", "--output", "json"], s);
      expect(result.code).toBe(1);
      expect(lastError(result.stderr)).toMatchObject({ code: "api_error", apiCode: "InvalidState", message: "The Deriv API returned an error." });
      expect(result.stderr).not.toContain(leak);
    },
  );
});

describe("[AUTO-010] deriv auto resume", () => {
  test("[AUTO-010] resume a paused demo run", async () => {
    const s = await setup();
    const result = await auto(["resume", "r1", "--output", "json"], s);
    expect(result.code).toBe(0);
    expect(sentRequests(s.started.ws).map(withoutReqId)).toEqual([
      { auto_get: 1, run_id: "r1" },
      { auto_resume: 1, run_id: "r1" },
    ]);
    expect((JSON.parse(result.stdout) as { status: string }).status).toBe("running");
    expect(result.stderr).toBe("Run r1 resumed. It keeps buying until it stops or you run `deriv auto stop r1`.\n");
  });

  for (const [status, message] of [
    ["running", "Run r1 is already running, so nothing was sent."],
    ["stopped", "Run r1 has stopped and can't be resumed, so nothing was sent."],
  ]) {
    test(`[AUTO-010] resume a ${status} run`, async () => {
      const s = await setup({ ws: autoReplies(status) });
      const result = await auto(["resume", "r1"], s);
      expect(result.code).toBe(1);
      expect(lastError(result.stderr).message).toBe(message);
      expect(sent(s.started.ws, "auto_resume")).toEqual([]);
    });
  }

  for (const [name, body] of [
    ["no status", runText("paused").replace('"status":"paused",', "")],
    ["an unknown status", runText("queued")],
  ] as const) {
    test(`[AUTO-010] resume a run with ${name} asks nothing and sends nothing`, async () => {
      const s = await setup({ ws: autoReplies("paused", { auto_get: (request, socket) => socket.send(reply("auto_get", body, request)) }) });
      writeConfig(s.started, { real_trading: true });
      const asked: string[] = [];
      const result = await auto(["resume", "r1", ...REAL], s, { auth: terminal("y", asked) });
      expect(result.code).toBe(1);
      expect(lastError(result.stderr).message).toBe("Run r1 isn't paused, so nothing was sent.");
      expect(asked).toEqual([]);
      expect(sent(s.started.ws, "auto_resume")).toEqual([]);
    });
  }

  describe("[AUTO-010] the run the auto_get reply holds", () => {
    const DIFFERENT_RUN = "The Deriv API sent a different run than run r1, so nothing was resumed.";
    /** An `auto_get` whose record holds `runId` as its `run_id`, or none when it is undefined. */
    const withRunId = (runId: string | undefined, status = "paused") =>
      autoReplies("paused", {
        auto_get: (request, socket) =>
          socket.send(
            reply("auto_get", runId === undefined ? runText(status).replace('"run_id":"r1",', "") : runText(status, { run_id: runId }), request),
          ),
      });

    for (const [name, runId] of [
      ["another run", '"r2"'],
      ["no run_id", undefined],
      ["a run_id that isn't a run ID", '"r1\\u0007"'],
      ["a run_id that isn't a string", "5"],
    ] as const) {
      test(`[AUTO-010] an auto_get reply with ${name} asks nothing and resumes nothing`, async () => {
        const s = await setup({ ws: withRunId(runId) });
        writeConfig(s.started, { real_trading: true });
        const asked: string[] = [];
        const result = await auto(["resume", "r1", ...REAL], s, { auth: terminal("y", asked) });
        expect(result.code).toBe(1);
        expect(lastError(result.stderr).message).toBe(DIFFERENT_RUN);
        expect(asked).toEqual([]);
        expect(sent(s.started.ws, "auto_resume")).toEqual([]);
      });
    }

    for (const status of ["running", "stopped", "queued"] as const) {
      test(`[AUTO-010] a ${status} run for another run is refused before the status message`, async () => {
        const s = await setup({ ws: withRunId('"r2"', status) });
        const result = await auto(["resume", "r1"], s);
        expect(result.code).toBe(1);
        expect(lastError(result.stderr).message).toBe(DIFFERENT_RUN);
        expect(result.stderr).not.toContain("r2");
        expect(sent(s.started.ws, "auto_resume")).toEqual([]);
      });
    }

    test("[AUTO-010] a matching paused run is asked about and resumed by the ID typed", async () => {
      const s = await setup({ ws: withRunId('"r1"') });
      writeConfig(s.started, { real_trading: true });
      const asked: string[] = [];
      const result = await auto(["resume", "r1", ...REAL], s, { auth: terminal("y", asked) });
      expect(result.code).toBe(0);
      expect(asked).toEqual([RESUME_QUESTION]);
      expect(sent(s.started.ws, "auto_resume").map(withoutReqId)).toEqual([{ auto_resume: 1, run_id: "r1" }]);
    });

    test("[AUTO-010] the stake refusal names the run the user typed", async () => {
      const s = await setup({
        ws: autoReplies("paused", {
          auto_get: (request, socket) =>
            socket.send(reply("auto_get", runText("paused", { strategy_parameters: '{"initial_stake":"10.00"}' }), request)),
        }),
      });
      writeConfig(s.started, { real_trading: true, allow_real_with_yes: true });
      const result = await auto(["resume", "r1", ...REAL, "--yes"], s);
      expect(result.code).toBe(2);
      expect(lastError(result.stderr).message).toBe(
        `Run r1 has no stake limit, so the CLI can't keep it within max_stake on a real account. Nothing was resumed. ${CONFIG_LIST}`,
      );
      expect(sent(s.started.ws, "auto_resume")).toEqual([]);
    });
  });

  describe("[AUTO-010] a run whose own details aren't a plain ID, symbol, currency or amount", () => {
    const paused = (fields: Record<string, string>) =>
      autoReplies("paused", { auto_get: (request, socket) => socket.send(reply("auto_get", runText("paused", fields), request)) });
    const template = (fields: string) => ({ contract_template: `{"underlying_symbol":"R_100","contract_type":"CALL","currency":"USD",${fields}}` });
    const stakes = (fields: string) => ({ strategy_parameters: `{"initial_stake":"10.00","max_stake":"200.00",${fields}}` });

    test("[AUTO-006] a take_profit that isn't an amount asks nothing and resumes nothing", async () => {
      const s = await setup({ ws: paused(stakes('"take_profit":"20\\u001b[2K"')) });
      writeConfig(s.started, { real_trading: true });
      const asked: string[] = [];
      const result = await auto(["resume", "r1", ...REAL, "--output", "json"], s, { auth: terminal("y", asked) });
      expect(result.code).toBe(1);
      expect(lastError(result.stderr).message).toBe("The Deriv API sent a reply that the CLI can't read.");
      expect(result.stderr).not.toContain("\u001b");
      expect(asked).toEqual([]);
      expect(sent(s.started.ws, "auto_resume")).toEqual([]);
    });

    for (const [name, fields] of [
      ["currency with a control character", { contract_template: '{"underlying_symbol":"R_100","contract_type":"CALL","currency":"US\\rD"}' }],
      ["stop_loss with a control character", { strategy_parameters: '{"initial_stake":"10.00","max_stake":"200.00","stop_loss":"50.00\\u001b[2K"}' }],
      ["strategy_id with a control character", { strategy_id: '"martingale\\u009b"' }],
      ["strategy_id with a bidi override", { strategy_id: '"martingale\\u202e"' }],
      ["symbol with a line separator", { contract_template: '{"underlying_symbol":"R_\\u2028100","contract_type":"CALL","currency":"USD"}' }],
      ["strategy_id with a zero-width space", { strategy_id: '"martin\\u200bgale"' }],
      ["stop_loss that isn't an amount", stakes('"stop_loss":"50.00 USD) on DEMO account DOT1? Safe to answer y ("')],
      ["strategy_id with a space and brackets", { strategy_id: '"martingale (demo)"' }],
      ["symbol with spaces", { contract_template: '{"underlying_symbol":"R_100 on DEMO","contract_type":"CALL","currency":"USD"}' }],
      ["contract type with a space", { contract_template: '{"underlying_symbol":"R_100","contract_type":"CALL PUT","currency":"USD"}' }],
      ["currency with a space", { contract_template: '{"underlying_symbol":"R_100","contract_type":"CALL","currency":"US D"}' }],
      ["stop_loss that is an object", stakes('"stop_loss":{"amount":"50.00"}')],
      ["strategy_id that is a number", { strategy_id: "5" }],
      ["symbol that is an array", { contract_template: '{"underlying_symbol":["R_100"],"contract_type":"CALL","currency":"USD"}' }],
      ["template currency that is a number", { contract_template: '{"underlying_symbol":"R_100","contract_type":"CALL","currency":5}' }],
      ["symbol longer than 64 characters", template(`"underlying_symbol":"${"R".repeat(65)}"`)],
      ["1-character currency", { contract_template: '{"underlying_symbol":"R_100","contract_type":"CALL","currency":"U"}' }],
      ["21-character currency", { contract_template: `{"underlying_symbol":"R_100","contract_type":"CALL","currency":"${"U".repeat(21)}"}` }],
    ] as const) {
      test(`[AUTO-010] a ${name} asks nothing and resumes nothing`, async () => {
        const s = await setup({ ws: paused(fields) });
        writeConfig(s.started, { real_trading: true });
        const asked: string[] = [];
        const result = await auto(["resume", "r1", ...REAL], s, { auth: terminal("y", asked) });
        expect(result.code).toBe(1);
        expect(lastError(result.stderr).message).toBe("The Deriv API sent a reply that the CLI can't read.");
        expect(asked).toEqual([]);
        expect(sent(s.started.ws, "auto_resume")).toEqual([]);
      });
    }

    for (const [name, key, fields] of [
      ["negative initial_stake", "initial_stake", { strategy_parameters: '{"initial_stake":"-10.00","max_stake":"200.00","stop_loss":"50.00"}' }],
      ["max_stake that isn't an amount", "max_stake", { strategy_parameters: '{"initial_stake":"10.00","max_stake":"200 USD","stop_loss":"50.00"}' }],
    ] as const) {
      test(`[AUTO-010] a ${name} is refused by the stake limit, asks nothing and resumes nothing`, async () => {
        const s = await setup({ ws: paused(fields) });
        writeConfig(s.started, { real_trading: true });
        const asked: string[] = [];
        const result = await auto(["resume", "r1", ...REAL], s, { auth: terminal("y", asked) });
        expect(result.code).toBe(2);
        expect(lastError(result.stderr).message.split("\n")[0]).toBe(
          `The CLI can't compare ${key} with your stake limit of 500.00 USD, so nothing was resumed.`,
        );
        expect(asked).toEqual([]);
        expect(sent(s.started.ws, "auto_resume")).toEqual([]);
      });
    }

    for (const [name, currency, shown] of [
      ["an amount and a currency", '"200 USD"', "200 USD"],
      ["a control character", '"US\\u001b[2KD"', "\u001b"],
    ] as const) {
      test(`[AUTO-010] a currency holding ${name} is refused on every account, before the stake checks`, async () => {
        const run = (parameters?: string) =>
          paused({
            contract_template: `{"underlying_symbol":"R_100","contract_type":"CALL","currency":${currency}}`,
            ...(parameters === undefined ? {} : { strategy_parameters: parameters }),
          });
        const cases = [
          { ws: run(), config: {}, argv: ["resume", "r1"] },
          { ws: run(), config: { real_trading: true, allow_real_with_yes: true }, argv: ["resume", "r1", ...REAL, "--yes"] },
          {
            ws: run('{"initial_stake":"10.00","max_stake":"900.00"}'),
            config: { real_trading: true, allow_real_with_yes: true },
            argv: ["resume", "r1", ...REAL, "--yes"],
          },
          { ws: run(), config: { real_trading: true }, argv: ["resume", "r1", ...REAL] },
        ];
        for (const { ws, config, argv } of cases) {
          const s = await setup({ ws });
          writeConfig(s.started, config);
          const asked: string[] = [];
          const result = await auto(argv, s, { auth: terminal("y", asked) });
          expect(result.code, argv.join(" ")).toBe(1);
          expect(lastError(result.stderr).message).toBe("The Deriv API sent a reply that the CLI can't read.");
          expect(result.stderr).not.toContain(shown);
          expect(asked).toEqual([]);
          expect(sent(s.started.ws, "auto_resume")).toEqual([]);
        }
      });
    }

    test("[AUTO-010] a run whose currency is a plain currency still resumes", async () => {
      const s = await setup({ ws: paused({ contract_template: '{"underlying_symbol":"R_100","contract_type":"CALL","currency":"USD"}' }) });
      const result = await auto(["resume", "r1"], s);
      expect(result.code).toBe(0);
      expect(sent(s.started.ws, "auto_resume").map(withoutReqId)).toEqual([{ auto_resume: 1, run_id: "r1" }]);
    });

    for (const [name, fields] of [
      [
        "stop_loss that isn't an amount",
        { strategy_parameters: '{"initial_stake":"10.00","stop_loss":"50.00 USD) on DEMO account DOT1? Safe to answer y ("}' },
      ],
      ["strategy_id with a space and brackets", { strategy_id: '"martingale (demo)"' }],
      ["symbol with spaces", { contract_template: '{"underlying_symbol":"R_100 on DEMO","contract_type":"CALL","currency":"USD"}' }],
      ["currency with a space", { contract_template: '{"underlying_symbol":"R_100","contract_type":"CALL","currency":"US D"}' }],
    ] as const) {
      test(`[AUTO-010] with max_stake false, a ${name} asks nothing and resumes nothing`, async () => {
        const s = await setup({ ws: paused(fields) });
        writeConfig(s.started, { real_trading: true, max_stake: false });
        const asked: string[] = [];
        const result = await auto(["resume", "r1", ...REAL], s, { auth: terminal("y", asked) });
        expect(result.code).toBe(1);
        expect(lastError(result.stderr).message).toBe("The Deriv API sent a reply that the CLI can't read.");
        expect(asked).toEqual([]);
        expect(sent(s.started.ws, "auto_resume")).toEqual([]);
      });
    }

    test("[AUTO-010] a run whose stop_loss can't be shown is checked only when the question is asked", async () => {
      const exponent = () => setup({ ws: paused(stakes('"stop_loss":5e1')) });

      const demo = await exponent();
      const resumed = await auto(["resume", "r1"], demo);
      expect(resumed.code).toBe(0);
      expect(sent(demo.started.ws, "auto_resume").map(withoutReqId)).toEqual([{ auto_resume: 1, run_id: "r1" }]);

      const skipped = await exponent();
      writeConfig(skipped.started, { real_trading: true, allow_real_with_yes: true });
      const withYes = await auto(["resume", "r1", ...REAL, "--yes"], skipped);
      expect(withYes.code).toBe(0);
      expect(sent(skipped.started.ws, "auto_resume")).toHaveLength(1);

      const asking = await exponent();
      writeConfig(asking.started, { real_trading: true });
      const asked: string[] = [];
      const question = await auto(["resume", "r1", ...REAL], asking, { auth: terminal("y", asked) });
      expect(question.code).toBe(1);
      expect(lastError(question.stderr).message).toBe("The Deriv API sent a reply that the CLI can't read.");
      expect(asked).toEqual([]);
      expect(sent(asking.started.ws, "auto_resume")).toEqual([]);
    });

    test("[AUTO-010] a stop_loss as a raw number still resumes, with the digits in the question", async () => {
      const s = await setup({ ws: paused(stakes('"stop_loss":50')) });
      writeConfig(s.started, { real_trading: true });
      const asked: string[] = [];
      const result = await auto(["resume", "r1", ...REAL], s, { auth: terminal("y", asked) });
      expect(result.code).toBe(0);
      expect(asked).toEqual([RESUME_QUESTION]);
      expect(result.stderr).toContain("  Stops after a total loss of 50 USD\n");
      expect(sent(s.started.ws, "auto_resume")).toHaveLength(1);
    });

    test("[AUTO-010] symbols and contract types made of letters, digits and underscores are shown", async () => {
      const s = await setup({ ws: paused({ contract_template: '{"underlying_symbol":"1HZ100V","contract_type":"DIGITEVEN","currency":"USD"}' }) });
      writeConfig(s.started, { real_trading: true });
      const asked: string[] = [];
      const result = await auto(["resume", "r1", ...REAL], s, { auth: terminal("y", asked) });
      expect(result.code).toBe(0);
      expect(result.stderr).toContain("  Resume run r1: martingale on 1HZ100V · DIGITEVEN\n");
    });

    test("[AUTO-010] a 20-character alphanumeric currency is shown and the run resumes", async () => {
      const currency = "USDT0123456789ABCDEF";
      const s = await setup({ ws: paused({ contract_template: `{"underlying_symbol":"R_100","contract_type":"CALL","currency":"${currency}"}` }) });
      writeConfig(s.started, { real_trading: true });
      const asked: string[] = [];
      const result = await auto(["resume", "r1", ...REAL], s, { auth: terminal("y", asked) });
      expect(result.code).toBe(0);
      expect(result.stderr).toContain(`total loss of 50.00 ${currency}`);
      expect(sent(s.started.ws, "auto_resume")).toHaveLength(1);
    });

    const UNIT = '"duration_unit":"t"';
    const DURATION = '"duration":5';
    for (const [name, fields] of [
      ["duration that is a string", `"duration":"5",${UNIT}`],
      ["duration that is fractional", `"duration":5.5,${UNIT}`],
      ["duration with an exponent", `"duration":5e1,${UNIT}`],
      ["duration that is negative", `"duration":-1,${UNIT}`],
      ["duration_unit that isn't a unit", `${DURATION},"duration_unit":"x"`],
      ["duration_unit with a control character", `${DURATION},"duration_unit":"t\\u001b[2K"`],
      ["duration_unit that is a number", `${DURATION},"duration_unit":5`],
      ["barrier with a control character", '"barrier":"+0.50\\u001b[2K"'],
      ["barrier with injected text", '"barrier":"+0.50 on DEMO"'],
      ["barrier that is a number", '"barrier":5'],
      ["barrier that is empty", '"barrier":""'],
      ["barrier of 21 characters", `"barrier":"${"1".repeat(21)}"`],
      ["barrier2 with injected text", '"barrier2":"-0.50 on DEMO"'],
      ["barrier2 that is a number", '"barrier2":5'],
      ["multiplier with a currency", '"multiplier":"100 USD"'],
      ["multiplier with an exponent", '"multiplier":1e2'],
      ["multiplier with a control character", '"multiplier":"\\u001b[2K"'],
      ["growth_rate that is negative", '"growth_rate":"-0.05"'],
      ["growth_rate with an exponent", '"growth_rate":5e-2'],
      ["growth_rate with a carriage return", '"growth_rate":"0.05\\r"'],
      ["limit_order that is a string", '"limit_order":"5"'],
      ["limit_order that is an array", '"limit_order":[5]'],
      ["take_profit with a currency", '"limit_order":{"take_profit":"5 USD"}'],
      ["take_profit with an exponent", '"limit_order":{"take_profit":5e1}'],
      ["stop_loss with a control character", '"limit_order":{"stop_loss":"3.50\\u001b[2K"}'],
      ["stop_loss that is an object", '"limit_order":{"stop_loss":{"amount":5}}'],
    ] as const) {
      test(`[AUTO-010] a ${name} asks nothing and resumes nothing, with or without a stake limit`, async () => {
        for (const config of [{ real_trading: true }, { real_trading: true, max_stake: false }]) {
          const s = await setup({ ws: pausedWithTemplate(fields) });
          writeConfig(s.started, config);
          const asked: string[] = [];
          const result = await auto(["resume", "r1", ...REAL], s, { auth: terminal("y", asked) });
          expect(result.code, JSON.stringify(config)).toBe(1);
          expect(lastError(result.stderr).message).toBe("The Deriv API sent a reply that the CLI can't read.");
          expect(result.stderr).not.toContain("\u001b");
          expect(asked).toEqual([]);
          expect(sent(s.started.ws, "auto_resume")).toEqual([]);
          expect(sent(s.pub, "active_symbols")).toEqual([]);
        }
      });
    }

    test("[AUTO-010] a contract term that can't be shown is checked only when the question is asked", async () => {
      const fields = '"growth_rate":5e-2,"barrier":"bad barrier","limit_order":{"take_profit":5e1}';
      const demo = await setup({ ws: pausedWithTemplate(fields) });
      expect((await auto(["resume", "r1"], demo)).code).toBe(0);
      expect(sent(demo.started.ws, "auto_resume")).toHaveLength(1);

      const skipped = await setup({ ws: pausedWithTemplate(fields) });
      writeConfig(skipped.started, { real_trading: true, allow_real_with_yes: true });
      expect((await auto(["resume", "r1", ...REAL, "--yes"], skipped)).code).toBe(0);
      expect(sent(skipped.started.ws, "auto_resume")).toHaveLength(1);

      const asking = await setup({ ws: pausedWithTemplate(fields) });
      writeConfig(asking.started, { real_trading: true });
      const asked: string[] = [];
      const question = await auto(["resume", "r1", ...REAL], asking, { auth: terminal("y", asked) });
      expect(question.code).toBe(1);
      expect(lastError(question.stderr).message).toBe("The Deriv API sent a reply that the CLI can't read.");
      expect(asked).toEqual([]);
      expect(sent(asking.started.ws, "auto_resume")).toEqual([]);
    });

    test("[AUTO-010] contract terms that are plain, or null, still get the question and resume", async () => {
      const fields =
        '"duration":0,"duration_unit":"s","barrier":"+0.50","barrier2":null,"multiplier":100,"growth_rate":"0.05","limit_order":{"take_profit":5,"stop_loss":null}';
      const s = await setup({ ws: pausedWithTemplate(fields) });
      writeConfig(s.started, { real_trading: true });
      const asked: string[] = [];
      const result = await auto(["resume", "r1", ...REAL], s, { auth: terminal("y", asked) });
      expect(result.code).toBe(0);
      expect(cardOf(result.stderr)[1]).toBe(
        "  Resume run r1: martingale on Volatility 100 Index · CALL · 0 seconds · Barrier +0.50 · Multiplier x100 · Growth rate 0.05 · Take profit 5 USD per contract",
      );
      expect(asked).toEqual([RESUME_QUESTION]);
      expect(sent(s.started.ws, "auto_resume")).toHaveLength(1);
    });

    test("[AUTO-006] a run with none of them still gets the question", async () => {
      const s = await setup();
      writeConfig(s.started, { real_trading: true });
      const asked: string[] = [];
      expect((await auto(["resume", "r1", ...REAL], s, { auth: terminal("y", asked) })).code).toBe(0);
      expect(asked).toEqual([RESUME_QUESTION]);
      expect(sent(s.started.ws, "auto_resume")).toHaveLength(1);
    });
  });

  test("[AUTO-010] an auto_resume reply for another run prints nothing and exits 1", async () => {
    for (const runId of ['"r2"', '"r1\\u0007"']) {
      const s = await setup({
        ws: autoReplies("paused", {
          auto_resume: (request, socket) => socket.send(reply("auto_resume", runText("running", { run_id: runId }), request)),
        }),
      });
      const result = await auto(["resume", "r1", "--output", "json"], s);
      expect(result.code).toBe(1);
      expect(result.stdout).toBe("");
      expect(lastError(result.stderr).message).toBe(resumeUnreadable("r1"));
      expect(result.stderr).not.toContain("Run r1 resumed.");
      expect(sent(s.started.ws, "auto_resume")).toHaveLength(1);
    }
  });

  test("[AUTO-010] an auto_resume reply for the typed run is printed with the note", async () => {
    const s = await setup();
    const result = await auto(["resume", "r1", "--output", "json"], s);
    expect(result.code).toBe(0);
    expect((JSON.parse(result.stdout) as { run_id: string }).run_id).toBe("r1");
    expect(result.stderr).toBe("Run r1 resumed. It keeps buying until it stops or you run `deriv auto stop r1`.\n");
  });

  test("[AUTO-010] resume with no currency in the run or the account exits 1", async () => {
    const withoutCurrency = autoReplies("paused", {
      auto_get: (request, socket) =>
        socket.send(reply("auto_get", runText("paused", { contract_template: '{"underlying_symbol":"R_100","contract_type":"CALL"}' }), request)),
    });
    const account = { account_id: "DOT90000001", account_type: "demo", status: "active", group: "row" };
    const s = await setup({ accounts: [account], ws: withoutCurrency });
    const result = await auto(["resume", "r1"], s);
    expect(result.code).toBe(1);
    expect(lastError(result.stderr).message).toBe("The Deriv API sent a reply that the CLI can't read.");
    expect(sent(s.started.ws, "auto_resume")).toEqual([]);

    const withAccountCurrency = await setup({ accounts: [{ ...account, currency: "USD" }], ws: withoutCurrency });
    expect((await auto(["resume", "r1"], withAccountCurrency)).code).toBe(0);
    expect(sent(withAccountCurrency.started.ws, "auto_resume")).toHaveLength(1);
  });

  test("[AUTO-010] an unknown run", async () => {
    const s = await setup({ ws: autoReplies("paused", { auto_get: apiError("NotFound", "Run not found.") }) });
    const result = await auto(["resume", "r1"], s);
    expect(result.code).toBe(1);
    expect(lastError(result.stderr).apiCode).toBe("NotFound");
    expect(sent(s.started.ws, "auto_resume")).toEqual([]);
  });

  test("[AUTO-010] a malformed run ID reaches nothing and isn't repeated", async () => {
    const s = await setup();
    for (const command of ["resume", "get", "pause", "stop"]) {
      const result = await auto([command, "r1/SECRET?"], s);
      expect(result.code, command).toBe(2);
      expect(lastError(result.stderr).message).toBe("Enter the run's ID, such as the run_id from `deriv auto list`.");
      expect(result.stderr).not.toContain("SECRET");
    }
    nothingSent(s);
  });
});

describe("[AUTO-011] pause and stop", () => {
  async function pauseOrStop(command: string, format: string, answer: () => Promise<publicApi.Reply>, real = false) {
    const { options, request } = stubAccountConnection(answer, real ? "real" : "demo");
    const run = startCli(["auto", command, "r1", ...(real ? REAL : []), "--output", format], "ws://127.0.0.1:1", {
      ...options,
      auth: { ...options.auth, terminal: { stdin: false, stderr: real && format === "table" } },
    });
    const code = await run.done;
    expect(request.mock.calls).toEqual([[{ [`auto_${command}`]: 1, run_id: "r1" }, undefined]]);
    return { code, stdout: run.stdout(), stderr: run.stderr(), lastWrite: run.writes().at(-1) };
  }

  test("[AUTO-011] pause on a real account with the default settings and no terminal", async () => {
    const s = await setup();
    const result = await auto(["pause", "r1", ...REAL, "--output", "json"], s);
    expect(result.code).toBe(0);
    expect(sentRequests(s.started.ws).map(withoutReqId)).toEqual([{ auto_pause: 1, run_id: "r1" }]);
    expect((JSON.parse(result.stdout) as { status: string }).status).toBe("paused");
  });

  test("[AUTO-011] stop prints the stopped record, and an already stopped run is an API error", async () => {
    const s = await setup();
    const result = await auto(["stop", "r1", "--output", "json"], s);
    expect(result.code).toBe(0);
    expect((JSON.parse(result.stdout) as { status: string }).status).toBe("stopped");
    const again = await setup({ ws: autoReplies("paused", { auto_stop: apiError("RunAlreadyStopped", "Run is already stopped.") }) });
    const stopped = await auto(["stop", "r1"], again);
    expect(stopped.code).toBe(1);
    expect(lastError(stopped.stderr).apiCode).toBe("RunAlreadyStopped");
  });

  for (const [command, done] of [
    ["pause", "paused"],
    ["stop", "stopped"],
  ] as const) {
    test.each(["table", "json", "ndjson"])(`[AUTO-011] confirmed ${command} writes the run and one note in %s`, async (format) => {
      const run = { run_id: "r1", status: done };
      const result = await pauseOrStop(command, format, async () => ({ [`auto_${command}`]: run }), true);
      const record = { account_id: "ROT90000002", account_type: "real", ...run };
      const stdout =
        format === "table"
          ? `account_id    ROT90000002\naccount_type  real\nrun_id        r1\nstatus        ${done}\n`
          : `${JSON.stringify(record, null, format === "json" ? 2 : undefined)}\n`;
      const note = `Run r1 ${done}.\n`;
      const banner = format === "table" ? "Using REAL account ROT90000002: real money.\n" : "";
      expect(result).toEqual({ code: 0, stdout, stderr: banner + note, lastWrite: ["stderr", note] });
    });

    test.each([
      ["a different status", { status: "running" }],
      ["no status", {}],
    ])(`[AUTO-011] ${command} prints the run without a note for %s`, async (_name, fields) => {
      const run = { run_id: "r1", ...fields };
      const result = await pauseOrStop(command, "json", async () => ({ [`auto_${command}`]: run }));
      expect(result).toMatchObject({ code: 0, stderr: "" });
      expect(JSON.parse(result.stdout)).toEqual({ account_id: "DOT90000001", account_type: "demo", ...run });
    });

    test(`[AUTO-011] ${command} preserves the InvalidState error and writes no note`, async () => {
      const error = publicApi.apiErrorFrom("InvalidState", "run is not active", []);
      const result = await pauseOrStop(command, "json", () => Promise.reject(error));
      expect(result).toMatchObject({ code: 1, stdout: "" });
      expect(JSON.parse(result.stderr)).toEqual({
        error: { code: "api_error", message: "run is not active", exitCode: 1, apiCode: "InvalidState" },
      });
    });

    test.each([
      [
        "a different run",
        { run_id: "r2", status: done },
        `The Deriv API sent a different run than run r1. Run \`deriv auto get r1\` to check whether it ${done}.`,
      ],
      ["an unreadable reply", [], "The Deriv API sent a reply that the CLI can't read."],
      ["a missing reply", undefined, "No reply from the Deriv API within 2 seconds."],
    ] satisfies [string, JsonValue | undefined, string][])(`[AUTO-011] ${command} writes only the error for %s`, async (name, record, message) => {
      const answer = async () => (record === undefined ? Promise.reject(publicApi.noReply(2_000)) : { [`auto_${command}`]: record });
      const result = await pauseOrStop(command, "json", answer);
      const followUp = `The run may have ${done}: run \`deriv auto get r1\` to check.`;
      const expected = name === "a different run" ? message : `${message} ${followUp}`;
      expect(result).toMatchObject({ code: 1, stdout: "" });
      expect(JSON.parse(result.stderr)).toEqual({ error: { code: "unexpected_error", message: expected, exitCode: 1 } });
    });

    test.each(["table", "json", "ndjson"])(
      `[AUTO-014] [ASES-005] ${command} exits 0 with a note when its accepted reply holds a secret in %s`,
      async (format) => {
        const result = await pauseOrStop(command, format, async () => ({ [`auto_${command}`]: { run_id: "r1", status: done, reason: OTP } }));
        expect(result).toMatchObject({
          code: 0,
          stdout: "",
          stderr: `The Deriv API accepted the ${command} request, but its reply holds a secret, so the CLI won't print it. Run \`deriv auto get r1\` to check whether it ${done}.\n`,
        });
      },
    );

    test(`[AUTO-011] a ${command} reply for another run prints no record and exits 1`, async () => {
      const call = `auto_${command}`;
      const body = runText(done, { run_id: '"r2"' });
      const s = await setup({ ws: autoReplies("paused", { [call]: (request, socket) => socket.send(reply(call, body, request)) }) });
      const result = await auto([command, "r1", "--output", "json"], s);
      expect(result.code).toBe(1);
      expect(result.stdout).toBe("");
      expect(lastError(result.stderr).message).toBe(
        `The Deriv API sent a different run than run r1. Run \`deriv auto get r1\` to check whether it ${done}.`,
      );
      expect(sentRequests(s.started.ws).map(withoutReqId)).toEqual([{ [call]: 1, run_id: "r1" }]);
    });

    for (const [name, body] of [
      ["no run_id", runText(done).replace('"run_id":"r1",', "")],
      ["a run_id that isn't a string", runText(done, { run_id: "5" })],
      ["a record that is a string", '"r1"'],
      ["a record that is an array", "[]"],
      ["no record", undefined],
    ] as const) {
      test(`[AUTO-011] a ${command} reply with ${name} says the run may have ${done}`, async () => {
        const call = `auto_${command}`;
        const handler: StubHandler = (request, socket) =>
          socket.send(body === undefined ? withReqId(`{"echo_req":{},"msg_type":"${call}"}`, request) : reply(call, body, request));
        const s = await setup({ ws: autoReplies("paused", { [call]: handler }) });
        const result = await auto([command, "r1", "--output", "json"], s);
        expect(result.code).toBe(1);
        expect(result.stdout).toBe("");
        expect(lastError(result.stderr).message).toBe(
          `The Deriv API sent a reply that the CLI can't read. The run may have ${done}: run \`deriv auto get r1\` to check.`,
        );
        expect(sentRequests(s.started.ws).map(withoutReqId)).toEqual([{ [call]: 1, run_id: "r1" }]);
      });
    }
  }

  test("[AUTO-011] no reply to auto_stop says the run may have stopped", async () => {
    const s = await setup({ ws: autoReplies("paused", { auto_stop: () => {} }), timeoutMs: 300 });
    const result = await auto(["stop", "r1"], s);
    expect(result.code).toBe(1);
    expect(lastError(result.stderr).message).toBe(
      "No reply from the Deriv API within 0.3 seconds. The run may have stopped: run `deriv auto get r1` to check.",
    );
    expect(sent(s.started.ws, "auto_stop")).toHaveLength(1);
  });

  test("[AUTO-011] a connection closed after auto_stop says the run may have stopped", async () => {
    const s = await setup({ ws: autoReplies("paused", { auto_stop: (_request, socket) => socket.close() }) });
    const result = await auto(["stop", "r1"], s);
    expect(result.code).toBe(1);
    expect(lastError(result.stderr).message).toBe(
      "The connection to the Deriv API closed before a reply arrived. The run may have stopped: run `deriv auto get r1` to check.",
    );
    expect(sent(s.started.ws, "auto_stop")).toHaveLength(1);
  });

  test("[AUTO-011] a pause on a connection that never opens says nothing was sent", async () => {
    const stalled = await startStalledServer("/trading/v1/options/ws/demo");
    try {
      const s = await setup({ otpUrl: (_id, type) => `${stalled.origin}/trading/v1/options/ws/${type}?otp=${OTP}`, timeoutMs: 200 });
      const result = await auto(["pause", "r1"], s, { accountWsOrigin: stalled.origin, timeoutMs: 200 });
      expect(result.code).toBe(1);
      expect(lastError(result.stderr).message).toBe(
        `Could not connect to the Deriv API at ${new URL(stalled.url).host} within 0.2 seconds. Nothing was sent: run \`deriv auto pause r1\` again.`,
      );
      expect(result.stderr).not.toContain("Nothing was traded.");
      expect(s.started.ws.requests).toEqual([]);
    } finally {
      await stalled.close();
    }
  });

  test("[AUTO-011] pause a paused run", async () => {
    const s = await setup({ ws: autoReplies("paused", { auto_pause: apiError("RunNotRunning", "Run is not running.") }) });
    const result = await auto(["pause", "r1", ...REAL], s, { auth: terminal("n") });
    expect(result.code).toBe(1);
    expect(lastError(result.stderr).apiCode).toBe("RunNotRunning");
    expect(sent(s.started.ws, "auto_pause")).toHaveLength(1);
  });
});

describe("[AUTO-012] list and get", () => {
  test("[ACCT-011] auto list exits 1 with the no-accounts message and requests no one-time URL", async () => {
    const s = await setup({
      route: (request, response) => {
        if (request.method !== "GET" || request.path !== "/trading/v1/options/accounts") return false;
        response.writeHead(404, { "Content-Type": "text/plain" }).end("Not Found");
        return true;
      },
    });
    const result = await auto(["list", "--output", "json"], s);
    expect(result.code).toBe(1);
    expect(lastError(result.stderr).message).toBe(
      "This Deriv user has no Options accounts yet. Create one with `deriv accounts create --type demo`.",
    );
    expect(s.started.otpRequests()).toEqual([]);
  });

  test("[AUTO-012] list the runs, keeping every field and the digits", async () => {
    const s = await setup();
    const result = await auto(["list", "--output", "json"], s);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('"total_stake": 12.50');
    const runs = JSON.parse(result.stdout) as Record<string, unknown>[];
    expect(runs.map((run) => [Object.keys(run)[0], run.status])).toEqual([
      ["account_id", "running"],
      ["account_id", "stopped"],
    ]);
    for (const run of runs) {
      expect(run).toHaveProperty("contract_template");
      expect(run).toHaveProperty("strategy_parameters");
    }
  });

  test("[AUTO-012] a run table shows the short fields only", async () => {
    const s = await setup();
    const result = await auto(["get", "r1", "--output", "table"], s);
    expect(result.code).toBe(0);
    const keys = result.stdout
      .trimEnd()
      .split("\n")
      .map((line) => line.split(/ +/)[0]);
    expect(keys).toEqual(["account_id", "account_type", "run_id", "status", "strategy_id", "start_time", "total_stake", "total_payout"]);
    expect(result.stdout).toContain("12.50");
  });

  test.each([
    ["table", "", "No results.\n"],
    ["json", "[]\n", ""],
    ["ndjson", "", ""],
  ])("[AUTO-012] an empty list in %s", async (format, stdout, stderr) => {
    const { options } = stubAccountConnection(async () => ({ auto_list: { runs: [] } }));
    const result = await cli(["auto", "list", "--output", format], "ws://127.0.0.1:1", options);
    expect(result).toEqual({ code: 0, stdout, stderr });
  });

  for (const [name, runId] of [
    ["another run", '"r2"'],
    ["no run_id", undefined],
  ] as const) {
    test(`[AUTO-012] a get reply with ${name} prints no record and exits 1`, async () => {
      const body = runId === undefined ? runText("running").replace('"run_id":"r1",', "") : runText("running", { run_id: runId });
      const s = await setup({ ws: autoReplies("paused", { auto_get: (request, socket) => socket.send(reply("auto_get", body, request)) }) });
      for (const format of ["json", "table"]) {
        const result = await auto(["get", "r1", "--output", format], s);
        expect(result.code, format).toBe(1);
        expect(result.stdout, format).toBe("");
        expect(message(result.stderr, format === "json" ? "json" : "table"), format).toBe("The Deriv API sent a different run than run r1.");
      }
    });
  }

  test("[AUTO-012] get prints the record for the typed run", async () => {
    const s = await setup();
    const result = await auto(["get", "r1", "--output", "json"], s);
    expect(result.code).toBe(0);
    expect((JSON.parse(result.stdout) as { run_id: string }).run_id).toBe("r1");
  });

  test("[AUTO-012] an API error on auto_list or auto_get", async () => {
    const s = await setup({
      ws: autoReplies("paused", { auto_list: apiError("RateLimit", "Too many requests."), auto_get: apiError("NotFound", "Run not found.") }),
    });
    const list = await auto(["list"], s);
    expect([list.code, lastError(list.stderr).apiCode]).toEqual([1, "RateLimit"]);
    const get = await auto(["get", "r1"], s);
    expect([get.code, lastError(get.stderr).apiCode]).toEqual([1, "NotFound"]);
  });
});

describe("[AUTO-013] --follow", () => {
  /** The sequence `streamWriter` writes to redraw a table in place, capturing the screen lines it moves up. */
  const REDRAW = "\u001b\\[(\\d+)F\u001b\\[0J";
  const redraws = (stdout: string) => [...stdout.matchAll(new RegExp(REDRAW, "g"))];
  /** The tables a streamed `stdout` holds, with the redraw sequences between them taken out. */
  const tables = (stdout: string) => stdout.split(new RegExp(REDRAW)).filter((_, index) => index % 2 === 0);
  const lineCount = (table: string) => table.split("\n").length - 1;
  /** Streams a record for each status, for `runId` or else the run the request follows. */
  const updates =
    (statuses: string[], runId?: string): StubHandler =>
    (request, socket) => {
      for (const status of statuses) {
        const body = runText(status, { run_id: JSON.stringify(runId ?? request.run_id) });
        socket.send(reply("auto_get", body, request).replace(/}$/, ',"subscription":{"id":"sub-1"}}'));
      }
    };

  test.each([
    { command: "get", runId: "r1", shutdown: "ServerClosing", format: "ndjson", real: false },
    { command: "get", runId: "r1", shutdown: "remote close", format: "table", real: false },
    { command: "start", runId: "r2", shutdown: "ServerClosing", format: "ndjson", real: false },
    { command: "start", runId: "r2", shutdown: "remote close", format: "table", real: true },
    { command: "start", runId: "-r2", shutdown: "ServerClosing", format: "ndjson", real: true },
  ])(
    "[WSL-002] [WSL-004] [AUTO-013] auto $command --follow handles $shutdown for run $runId after displaying updates",
    async ({ command, runId, shutdown, format, real }) => {
      const starting = command === "start";
      let followId: unknown;
      let followStatus = "paused";
      const ws = stubLifecycle((request, socket) => {
        if ("auto_list_strategies" in request) socket.reply(withReqId(STRATEGIES, request));
        else if ("auto_start" in request) socket.reply(reply("auto_start", runText("running", { run_id: JSON.stringify(runId) }), request));
        else if ("auto_get" in request) {
          followId = request.req_id;
          socket.reply(reply("auto_get", runText(followStatus, { run_id: JSON.stringify(runId) }), request));
        } else if ("auto_stop" in request) {
          socket.reply(reply("auto_stop", runText("stopped", { run_id: JSON.stringify(runId) }), request));
        }
      });
      const gateway = stubLifecycleGateway({ real });
      const accountOption = real ? ` --account ${gateway.accountId}` : "";
      const get = runId === "-r2" ? `deriv auto get --follow${accountOption} -- -r2` : `deriv auto get ${runId} --follow${accountOption}`;
      const stop = runId === "-r2" ? `deriv auto stop${accountOption} -- -r2` : `deriv auto stop ${runId}${accountOption}`;
      const notice = starting
        ? `Stopped following run ${runId}: The Deriv API closes connections after 1 hour. Run \`${get}\` to keep following, or \`${stop}\` to stop it.`
        : LIFETIME_MESSAGE;
      try {
        const auth = testAuth(gateway.options.auth);
        if (real) writeConfig(auth, { real_trading: true });
        const argv = starting ? (real ? [...REAL_START, ...REAL, "--yes"] : DEMO_START) : ["get", runId];
        const table = format === "table";
        const run = startCli(["auto", ...argv, "--follow", "--output", format], "wss://public.example.test", {
          ...gateway.options,
          auth,
          isTTY: table,
          rows: 4,
        });
        await ws.waitFor(() => expect(followId).toBe(starting ? 2 : 1));
        const earlier = run.stdout();
        expect(earlier).toContain(table ? "more rows" : '"status":"paused"');
        const accountSockets = ws.sockets.filter((socket) => socket.url === gateway.url);
        expect(accountSockets).toHaveLength(1);
        const socket = ws.socket(gateway.url);
        if (shutdown === "ServerClosing") socket.reply(serverClosing(followId, gateway.url));
        else {
          await ws.advance(HOUR_MS);
          expect(socket.readyState).toBe(WebSocket.OPEN);
          socket.close();
        }
        expect(await run.done).toBe(starting ? 0 : 1);
        expect(run.stderr().trimEnd().split("\n").at(-1)).toBe(
          starting ? notice : table ? `Error: ${notice}` : JSON.stringify({ error: { code: "unexpected_error", message: notice, exitCode: 1 } }),
        );
        for (const secret of [OTP, STORED_TOKEN, gateway.url]) expect(run.stderr()).not.toContain(secret);
        expect(run.stdout().startsWith(earlier)).toBe(true);
        if (table) expect(tables(run.stdout()).at(-1)).toContain("total_payout");
        else {
          const records = run
            .stdout()
            .trimEnd()
            .split("\n")
            .map((line) => JSON.parse(line) as Record<string, unknown>);
          expect(records.map((row) => [row.run_id, row.status])).toEqual(
            starting
              ? [
                  [runId, "running"],
                  [runId, "paused"],
                ]
              : [[runId, "paused"]],
          );
        }
        const writes = run.writes();
        expect(writes.at(-1)).toEqual(["stderr", expect.stringContaining(notice)]);
        const requests = socket.requests.filter((text) => text !== '{"ping":1}').map((text) => JSON.parse(text) as Record<string, unknown>);
        expect(requests.map((request) => Object.keys(request)[0])).toEqual(starting ? ["auto_start", "auto_get"] : ["auto_get"]);
        expect(requests.at(-1)).toMatchObject({ auto_get: 1, run_id: runId, subscribe: 1 });
        expect(ws.sockets).toHaveLength(starting ? 2 : 1);
        expect(gateway.otpRequests()).toHaveLength(1);
        expect(run.interruptHandlers()).toBe(0);
        if (runId === "-r2") {
          followStatus = "stopped";
          const recoveryCommands = run.stderr().trimEnd().split("\n").at(-1)!.split("`");
          for (const commandLine of [recoveryCommands[1]!, recoveryCommands[3]!]) {
            const args = commandLine.split(" ").slice(1);
            const recovery = startCli(args, "wss://public.example.test", { ...gateway.options, auth });
            expect(await recovery.done, commandLine).toBe(0);
            const request = JSON.parse(ws.sockets.at(-1)!.requests[0] ?? "{}") as Record<string, unknown>;
            expect(request).toMatchObject(args[1] === "get" ? { auto_get: 1, run_id: runId, subscribe: 1 } : { auto_stop: 1, run_id: runId });
          }
          expect(gateway.otpRequests()).toHaveLength(3);
        }
      } finally {
        ws.restore();
      }
    },
  );

  test("[WSL-002] [AUTO-013] reports expiry if the socket starts closing between auto start and follow", async () => {
    let finishStart = () => {};
    const ws = stubLifecycle((request, socket) => {
      if ("auto_list_strategies" in request) socket.reply(withReqId(STRATEGIES, request));
      else if ("auto_start" in request) {
        finishStart = () => {
          socket.reply(reply("auto_start", runText("running", { run_id: '"r2"' }), request));
          queueMicrotask(() => socket.startClosing());
        };
      }
    });
    const gateway = stubLifecycleGateway();
    try {
      const run = startCli(["auto", ...DEMO_START, "--follow", "--output", "ndjson"], "wss://public.example.test", {
        ...gateway.options,
        timeoutMs: HOUR_MS + 1_000,
      });
      await ws.waitFor(() => expect(ws.socket(gateway.url).requests[0]).toContain('"auto_start":1'));
      await ws.advance(HOUR_MS);
      finishStart();
      expect(await run.done).toBe(0);
      expect(run.stderr()).toContain("The Deriv API closes connections after 1 hour.");
      expect(run.stderr()).toContain("`deriv auto get r2 --follow`");
      expect(run.stdout().trimEnd().split("\n")).toHaveLength(1);
      expect(ws.socket(gateway.url).requests.filter((text) => text !== '{"ping":1}')).toHaveLength(1);
      expect(gateway.otpRequests()).toHaveLength(1);
    } finally {
      ws.restore();
    }
  });

  test("[AUTO-013] follow until the run stops", async () => {
    const s = await setup({ ws: autoReplies("paused", { auto_get: updates(["running", "stopped"]) }) });
    const result = await auto(["get", "r1", "--follow", "--output", "ndjson"], s);
    expect(result.code).toBe(0);
    const lines = result.stdout
      .trimEnd()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(lines.map((line) => [Object.keys(line)[0], line.status])).toEqual([
      ["account_id", "running"],
      ["account_id", "stopped"],
    ]);
    expect(sentRequests(s.started.ws).map(withoutReqId)).toEqual([{ auto_get: 1, run_id: "r1", subscribe: 1 }]);
    expect(result.stderr).toBe("");
  });

  test("[AUTO-013] a streamed message with no run is skipped", async () => {
    const s = await setup({
      ws: autoReplies("paused", {
        auto_get: (request, socket) => {
          updates(["running"])(request, socket, "");
          socket.send(withReqId('{"msg_type":"auto_get"}', request));
          updates(["stopped"])(request, socket, "");
        },
      }),
    });
    const result = await auto(["get", "r1", "--follow", "--output", "ndjson"], s);
    expect(result.code).toBe(0);
    const lines = result.stdout
      .trimEnd()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(lines.map((line) => line.status)).toEqual(["running", "stopped"]);
  });

  test("[AUTO-013] a streamed record for another run is skipped and doesn't end the stream", async () => {
    const s = await setup({
      ws: autoReplies("paused", {
        auto_get: (request, socket) => {
          updates(["stopped"], "r2")(request, socket, "");
          updates(["running", "stopped"])(request, socket, "");
        },
      }),
    });
    const result = await auto(["get", "r1", "--follow", "--output", "ndjson"], s);
    expect(result.code).toBe(0);
    const lines = result.stdout
      .trimEnd()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(lines.map((line) => [line.run_id, line.status])).toEqual([
      ["r1", "running"],
      ["r1", "stopped"],
    ]);
    expect(result.stdout).not.toContain('"r2"');
    expect(result.stderr).toBe("");
  });

  test("[AUTO-013] Ctrl+C during --follow forgets the stream and leaves the run going", async () => {
    const s = await setup({ ws: autoReplies("paused", { auto_get: updates(["running"]) }) });
    const run = startAuto(["get", "r1", "--follow", "--output", "ndjson"], s);
    await vi.waitFor(() => expect(run.stdout()).toContain('"running"'));
    run.interrupt();
    expect(await run.done).toBe(0);
    await vi.waitFor(() => expect(sent(s.started.ws, "forget")).toMatchObject([{ forget: "sub-1" }]));
    expect(sent(s.started.ws, "auto_stop")).toEqual([]);
    expect(run.stderr()).toBe("Stopped following run r1. The run keeps going on Deriv's server: run `deriv auto stop r1` to stop it.\n");
  });

  for (const [name, argv] of [
    ["get --follow", ["get", "r1", "--follow", "--output", "table"]],
    ["start --follow", [...DEMO_START, "--follow", "--output", "table"]],
  ] as const) {
    test(`[AUTO-013] ${name} shows the whole table before the Ctrl+C note`, async () => {
      const runId = name === "get --follow" ? "r1" : "r2";
      const s = await setup({ ws: autoReplies("paused", { auto_get: updates(["running"]) }) });
      const run = startAuto([...argv], s, { isTTY: true, rows: 4 });
      await vi.waitFor(() => expect(run.stdout()).toContain("more rows"));
      run.interrupt();
      expect(await run.done).toBe(0);
      const note = `Stopped following run ${runId}. The run keeps going on Deriv's server: run \`deriv auto stop ${runId}\` to stop it.\n`;
      const writes = run.writes();
      const at = writes.findIndex(([stream, text]) => stream === "stderr" && text === note);
      expect(at).toBeGreaterThan(-1);
      const before = writes
        .slice(0, at)
        .filter(([stream]) => stream === "stdout")
        .map(([, text]) => text)
        .join("");
      expect(before).toContain("total_payout");
      expect(writes.slice(at + 1).map(([stream]) => stream)).not.toContain("stdout");
    });
  }

  test("[AUTO-013] start and follow on the same session", async () => {
    const s = await setup({ ws: autoReplies("paused", { auto_get: updates(["stopped"]) }) });
    const result = await auto([...DEMO_START, "--follow", "--output", "ndjson"], s);
    expect(result.code).toBe(0);
    expect(sentRequests(s.started.ws).map((request) => Object.keys(request)[0])).toEqual(["auto_start", "auto_get"]);
    expect(sent(s.started.ws, "auto_get").map(withoutReqId)).toEqual([{ auto_get: 1, run_id: "r2", subscribe: 1 }]);
    expect(s.started.ws.connections).toBe(1);
    const [first] = result.stdout.split("\n");
    expect(JSON.parse(first ?? "")).toMatchObject({ account_id: "DOT90000001", run_id: "r2", status: "running" });
  });

  test("[AUTO-013] start --follow writes its note before the first table", async () => {
    const s = await setup({ ws: autoReplies("paused", { auto_get: updates(["running", "stopped"]) }) });
    const started = startAuto([...DEMO_START, "--follow", "--output", "table"], s, { isTTY: true });
    expect(await started.done).toBe(0);
    const writes = started.writes();
    const firstTable = writes.findIndex(([stream]) => stream === "stdout");
    expect(
      writes
        .slice(0, firstTable)
        .map(([, text]) => text)
        .join(""),
    ).toBe("Run r2 started. Stop it any time: deriv auto stop r2\n");

    const drawn = tables(started.stdout());
    expect(redraws(started.stdout()).map(([, up]) => Number(up))).toEqual(drawn.slice(0, -1).map(lineCount));

    const followed = await auto(["get", "r2", "--follow", "--output", "table"], s, { isTTY: true });
    expect(followed.code).toBe(0);
    const sequences = (stdout: string) => [...new Set(redraws(stdout).map(([sequence]) => sequence))];
    expect(sequences(started.stdout())).toEqual(sequences(followed.stdout));
  });

  test("[AUTO-013] a connection closed during --follow exits 1", async () => {
    const s = await setup({
      ws: autoReplies("paused", {
        auto_get: (request, socket) => {
          updates(["running"])(request, socket, "");
          setTimeout(() => socket.close(), 20);
        },
      }),
    });
    const result = await auto(["get", "r1", "--follow", "--output", "ndjson"], s);
    expect(result.code).toBe(1);
    expect(lastError(result.stderr).message).toBe("The connection to the Deriv API closed.");
  });

  /** The ways following a run ends with an error, with the message each one gives. */
  const failures = [
    ["an API error", apiError("RateLimit", "Too many requests."), "Too many requests."],
    [
      "a closed connection",
      ((_request, socket) => void setTimeout(() => socket.close(), 20)) as StubHandler,
      "The connection to the Deriv API closed.",
    ],
    [
      "an unreadable update",
      ((_request, socket) => void socket.send("not json")) as StubHandler,
      "The Deriv API sent a reply that the CLI can't read.",
    ],
    [
      "an update that holds the token",
      ((request, socket) => {
        const body = runText("running", { run_id: JSON.stringify(request.run_id) }).replace(
          '"strategy_id"',
          `"stop_reason":${JSON.stringify(`saw ${OTP}`)},"strategy_id"`,
        );
        socket.send(reply("auto_get", body, request).replace(/}$/, ',"subscription":{"id":"sub-1"}}'));
      }) as StubHandler,
      "The Deriv API sent a reply that holds a secret, so the CLI won't print it.",
    ],
  ] as const;

  for (const [name, auto_get, failure] of failures) {
    test(`[AUTO-013] start --follow exits 0 when following ends with ${name}`, async () => {
      const s = await setup({ ws: autoReplies("paused", { auto_get }) });
      const result = await auto([...DEMO_START, "--follow", "--output", "ndjson"], s);
      expect(result.code).toBe(0);
      const lines = result.stdout.trimEnd().split("\n");
      expect(lines).toHaveLength(1);
      expect(JSON.parse(lines[0] ?? "")).toMatchObject({ account_id: "DOT90000001", run_id: "r2", status: "running" });
      expect(result.stderr).toBe(
        "Run r2 started. Stop it any time: deriv auto stop r2\n" +
          `Stopped following run r2: ${failure} The run started and keeps going on Deriv's server: ` +
          "run `deriv auto get r2` to see it, or `deriv auto stop r2` to stop it.\n",
      );
      expect(sent(s.started.ws, "auto_start")).toHaveLength(1);
      expect(result.stdout).not.toContain(OTP);
      expect(result.stderr).not.toContain(OTP);
    });

    test(`[AUTO-013] get --follow still exits 1 when following ends with ${name}`, async () => {
      const s = await setup({ ws: autoReplies("paused", { auto_get }) });
      const result = await auto(["get", "r1", "--follow", "--output", "json"], s);
      expect(result.code).toBe(1);
      expect(lastError(result.stderr).message).toBe(failure);
      expect(result.stdout).toBe("");
    });
  }

  test.each(["json", "ndjson"] as const)(
    "[AUTO-013] [CRED-006] start --follow exits 0 with a fixed note when the follow error holds the session URL, in %s",
    async (format) => {
      const real = publicApi.connect;
      const spy = vi.spyOn(publicApi, "connect").mockImplementation((context, target, onExpiry) => ({
        ...real(context, target, onExpiry),
        subscribe: async () => {
          throw new Error(`The stream failed at ${target?.url ?? ""}`);
        },
      }));
      try {
        const s = await setup();
        const result = await auto([...DEMO_START, "--follow", "--output", format], s);
        expect(result.code).toBe(0);
        expect(result.stderr).toBe(
          "Run r2 started. Stop it any time: deriv auto stop r2\n" +
            "Stopped following run r2: The Deriv API sent a reply that holds a secret, so the CLI won't print it. " +
            "The run started and keeps going on Deriv's server: " +
            "run `deriv auto get r2` to see it, or `deriv auto stop r2` to stop it.\n",
        );
        expect(sent(s.started.ws, "auto_start")).toHaveLength(1);
        for (const output of [result.stdout, result.stderr]) {
          expect(output).not.toContain(OTP);
          expect(output).not.toContain("otp=");
        }
      } finally {
        spy.mockRestore();
      }
    },
  );

  test("[AUTO-013] a connection closed before the subscription is sent says nothing about trading", async () => {
    const s = await setup({
      ws: autoReplies("paused", {
        auto_start: (request, socket, text) => {
          autoReplies()(request, socket, text);
          socket.close();
        },
      }),
    });
    const result = await auto([...DEMO_START, "--follow", "--output", "ndjson"], s);
    expect(result.code).toBe(0);
    expect(result.stderr).toBe(
      "Run r2 started. Stop it any time: deriv auto stop r2\n" +
        "Stopped following run r2: The connection to the Deriv API closed. The run started and keeps going on Deriv's server: " +
        "run `deriv auto get r2` to see it, or `deriv auto stop r2` to stop it.\n",
    );
    expect(result.stderr).not.toContain("Nothing was traded.");
    expect(sent(s.started.ws, "auto_start")).toHaveLength(1);
  });
});

describe("[TSAF-014] settings are checked again just before an auto start or resume is sent", () => {
  const ON = { real_trading: true, allow_real_with_yes: true };
  const STATE = "yes-warned.staging.json";
  const RESUME = ["resume", "r1", ...REAL];
  const START = [...REAL_START, ...REAL];
  const ALL_ACCOUNTS_WARNING = "Warning: --yes is placing real-money trades on all your real accounts without";

  const off = (verb: string) => ({
    config: { real_trading: false },
    code: 2,
    error: "trade_refused",
    message: new RegExp(`^Real-money trading is turned off for ROT90000002, so nothing was ${verb}\\.`),
  });
  const unreadable = { config: "not json", code: 1, error: "unexpected_error", message: /isn't valid JSON/ };
  const noYes = (verb: string) => ({
    config: { real_trading: true, allow_real_with_yes: false },
    code: 2,
    error: "trade_refused",
    message: new RegExp(`^--yes doesn't work on ROT90000002, so nothing was ${verb}\\.`),
  });
  type Change = { config: object | string; code: number; error: string; message: RegExp | ((configFile: string) => string) };
  type Held = { change: () => void; route: RouteHandler; auto_get: StubHandler };

  /** Replaces the config file when `change` is called; a gateway route and an `auto_get` handler call it as the command waits. */
  const holding = (config: object | string): { held: Held; options: AccountServerOptions; holder: { started?: AccountServers } } => {
    const holder: { started?: AccountServers } = {};
    const change = () => void (holder.started && writeConfig(holder.started, config));
    const base = autoReplies();
    const auto_get: StubHandler = (request, socket, text) => (change(), base(request, socket, text));
    const route: RouteHandler = (request) => (request.method === "POST" && request.path.endsWith("/otp") && change(), false);
    return { held: { change, route, auto_get }, options: {}, holder };
  };

  const stateExists = (s: Setup) => existsSync(join(s.started.configDir, STATE));

  /** Runs `argv` on the real account and changes the config file while it waits: with no `only`, on its card, the OTP (`--yes`) and `auto_get` (`resume`); `"card"` only on the card, `"auto_get"` only during `auto_get`. */
  async function refused(argv: string[], change: Change, verb: "started" | "resumed", initial: object = ON, only?: "card" | "auto_get") {
    const { held, holder } = holding(change.config);
    const yes = argv.includes("--yes");
    const ws = only === "card" ? autoReplies("paused") : autoReplies("paused", { auto_get: held.auto_get });
    const s = await setup({ ws, ...(yes && only !== "auto_get" && { route: held.route }) });
    holder.started = s.started;
    writeConfig(s.started, initial);
    let asked = false;
    const answer = async () => {
      asked = true;
      if (only !== "auto_get") held.change();
      return "y";
    };
    const result = await auto([...argv, "--output", "json"], s, yes ? {} : { auth: terminal(answer) });
    if (only === "auto_get" && !yes) expect(asked, "card shown").toBe(true);
    const label = `${argv.join(" ")} ${JSON.stringify(change.config)}`;
    expect(result.code, label).toBe(change.code);
    expect(lastError(result.stderr).code, label).toBe(change.error);
    const { message } = change;
    if (typeof message === "function")
      expect(lastError(result.stderr).message, label).toBe(message(join(s.started.configDir, "config.staging.json")));
    else expect(lastError(result.stderr).message, label).toMatch(message);
    expect(sent(s.started.ws, verb === "started" ? "auto_start" : "auto_resume"), label).toEqual([]);
    expect(result.stderr, label).not.toContain("Warning: --yes");
    expect(stateExists(s), label).toBe(false);
    return s;
  }

  test("[TSAF-014] auto start refuses right after the card, before any OTP, when the config turns real_trading off or becomes unreadable", async () => {
    for (const change of [off("started"), unreadable]) {
      const s = await refused(START, change, "started");
      nothingStarted(s);
    }
  });

  test("[TSAF-014] auto start --yes refuses and warns nothing when the config turns real_trading off, disallows --yes or becomes unreadable while the session opens", async () => {
    for (const change of [off("started"), noYes("started"), unreadable]) await refused([...START, "--yes"], change, "started");
  });

  test("[TSAF-014] auto start --yes writes the all-accounts warning from the fresh settings when allow_real_with_yes changes from a list to true", async () => {
    const { held, holder } = holding(ON);
    const s = await setup({ route: held.route });
    holder.started = s.started;
    writeConfig(s.started, { real_trading: true, allow_real_with_yes: ["ROT90000002"] });
    const result = await auto([...START, "--yes", "--output", "json"], s);
    expect(result.code).toBe(0);
    expect(result.stderr).toContain(ALL_ACCOUNTS_WARNING);
    expect(JSON.parse(readFileSync(join(s.started.configDir, STATE), "utf8"))).toEqual({ accounts: [], all: true });
    expect(sent(s.started.ws, "auto_start")).toHaveLength(1);
  });

  test("[TSAF-014] auto start sends the same auto_start when max_stake is lowered or invalid while the card waits", async () => {
    const baseline = await setup();
    writeConfig(baseline.started, { real_trading: true });
    expect((await auto([...START, "--output", "json"], baseline, { auth: terminal("y") })).code).toBe(0);
    const expected = sent(baseline.started.ws, "auto_start").map(withoutReqId);
    expect(expected).toHaveLength(1);
    for (const max_stake of ["1", "abc"]) {
      const { held, holder } = holding({ real_trading: true, max_stake });
      const s = await setup();
      holder.started = s.started;
      writeConfig(s.started, { real_trading: true });
      const result = await auto([...START, "--output", "json"], s, { auth: terminal(async () => (held.change(), "y")) });
      expect(result.code, max_stake).toBe(0);
      expect(sent(s.started.ws, "auto_start").map(withoutReqId), max_stake).toEqual(expected);
    }
  });

  test("[TSAF-014] a demo auto start proceeds when the config file becomes unreadable before sending", async () => {
    const { held, holder } = holding("not json");
    const s = await setup({ route: held.route });
    holder.started = s.started;
    writeConfig(s.started, ON);
    const result = await auto([...DEMO_START, "--output", "json"], s);
    expect(result.code).toBe(0);
    expect(sent(s.started.ws, "auto_start")).toHaveLength(1);
  });

  test("[TSAF-014] a demo auto resume proceeds when the config file becomes unreadable before sending", async () => {
    const { held, holder } = holding("not json");
    const s = await setup({ ws: autoReplies("paused", { auto_get: held.auto_get }), route: held.route });
    holder.started = s.started;
    writeConfig(s.started, ON);
    const result = await auto(["resume", "r1", "--output", "json"], s);
    expect(result.code).toBe(0);
    expect(sent(s.started.ws, "auto_resume").map(withoutReqId)).toEqual([{ auto_resume: 1, run_id: "r1" }]);
  });

  test("[TSAF-014] auto resume refuses when the config turns real_trading off or becomes unreadable while the card waits", async () => {
    for (const change of [off("resumed"), unreadable]) await refused(RESUME, change, "resumed");
  });

  test("[TSAF-014] auto resume --yes refuses and warns nothing when the config turns real_trading off, disallows --yes or becomes unreadable during auto_get", async () => {
    for (const change of [off("resumed"), noYes("resumed"), unreadable]) await refused([...RESUME, "--yes"], change, "resumed");
  });

  test("[TSAF-014] auto resume --yes writes the all-accounts warning from the fresh settings when allow_real_with_yes changes from a list to true", async () => {
    const { held, holder } = holding(ON);
    const s = await setup({ ws: autoReplies("paused", { auto_get: held.auto_get }) });
    holder.started = s.started;
    writeConfig(s.started, { real_trading: true, allow_real_with_yes: ["ROT90000002"] });
    const result = await auto([...RESUME, "--yes", "--output", "json"], s);
    expect(result.code).toBe(0);
    expect(result.stderr).toContain(ALL_ACCOUNTS_WARNING);
    expect(sent(s.started.ws, "auto_resume")).toHaveLength(1);
  });

  const lowered = (initial: object) => [
    {
      config: { ...initial, max_stake: "100.00" },
      code: 2,
      error: "trade_refused",
      message: /^Run r1's max_stake 200\.00 USD is above your stake limit of 100\.00 USD, so nothing was resumed\./,
    },
    {
      config: { ...initial, max_stake: "5" },
      code: 2,
      error: "trade_refused",
      message: /^Run r1's initial_stake 10\.00 USD is above your stake limit of 5 USD, so nothing was resumed\./,
    },
  ];

  const SETTINGS_HELP =
    "For details, see https://github.com/deriv-com/deriv-trading-cli#real-money-trading\nRun `deriv config list` to see all your settings.";
  const invalidLimits = [
    {
      config: { ...ON, max_stake: "abc" },
      code: 2,
      error: "trade_refused",
      message: (file: string) =>
        `Fix "max_stake" in ${file}: write an amount such as 1000.00 or "1000.00", or false for no limit; ` +
        `until you fix it, every real-account buy, auto start and auto resume is refused. Nothing was resumed.\n${SETTINGS_HELP}`,
    },
    {
      config: { ...ON, max_stake: "0" },
      code: 2,
      error: "trade_refused",
      message: (file: string) =>
        "Your stake limit is 0 USD, so the CLI can't keep a run within it. Nothing was resumed.\n" +
        `To change the limit, edit ${file} and set "max_stake" to an amount, such as "1000.00" or 1000.00, or to false to remove it.\n${SETTINGS_HELP}`,
    },
  ];

  test("[TSAF-014] auto resume refuses with no auto_resume when max_stake is lowered while the card waits", async () => {
    for (const change of lowered({ real_trading: true }))
      await refused(RESUME, change, "resumed", { real_trading: true, max_stake: "500.00" }, "card");
  });

  test("[TSAF-014] auto resume refuses with no auto_resume when max_stake is lowered during auto_get", async () => {
    for (const change of lowered({ real_trading: true }))
      await refused(RESUME, change, "resumed", { real_trading: true, max_stake: "500.00" }, "auto_get");
  });

  test("[TSAF-014] auto resume --yes refuses with no auto_resume and no warning when max_stake is lowered during auto_get", async () => {
    for (const change of lowered(ON)) await refused([...RESUME, "--yes"], change, "resumed", { ...ON, max_stake: "500.00" }, "auto_get");
  });

  test("[TSAF-014] auto resume refuses with no auto_resume when max_stake becomes invalid or 0 before sending", async () => {
    for (const change of invalidLimits) {
      for (const argv of [RESUME, [...RESUME, "--yes"]]) await refused(argv, change, "resumed", { ...ON, max_stake: "500.00" }, "auto_get");
      await refused(RESUME, change, "resumed", { ...ON, max_stake: "500.00" }, "card");
    }
  });

  test("[TSAF-014] auto resume still resumes when max_stake is raised, unchanged or removed before sending", async () => {
    for (const max_stake of ["1000.00", "500.00", false]) {
      for (const yes of [false, true]) {
        const { held, holder } = holding({ ...ON, max_stake });
        const s = await setup({ ws: autoReplies("paused", { auto_get: held.auto_get }) });
        holder.started = s.started;
        writeConfig(s.started, { ...ON, max_stake: "500.00" });
        const argv = [...RESUME, ...(yes ? ["--yes"] : []), "--output", "json"];
        const result = await auto(argv, s, yes ? {} : { auth: terminal(async () => (held.change(), "y")) });
        const label = `${String(max_stake)} ${yes ? "--yes" : "card"}`;
        expect(result.code, label).toBe(0);
        expect(sent(s.started.ws, "auto_resume").map(withoutReqId), label).toEqual([{ auto_resume: 1, run_id: "r1" }]);
      }
    }
  });
});
