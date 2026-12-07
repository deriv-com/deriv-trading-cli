import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, test, vi } from "vitest";
import { cli, startCli, type CliOptions } from "./support/cli.js";
import {
  ACCOUNTS_PATH,
  OTP,
  STORED_TOKEN,
  closeAccountServers,
  fixtureReplies,
  sentRequests,
  startAccountServers,
  stubAccountConnection,
  writeConfig,
  type AccountServerOptions,
  type AccountServers,
  type RouteHandler,
} from "./support/accounts.js";
import { json } from "./support/http-stub.js";
import { asPrinted, CLEAN_TEXTS, FORMATS, injecting, LEAK_CASES, LEAKS, TOKEN_LEAKS } from "./support/leaks.js";
import { memoryKeychain } from "./support/keychain.js";
import { stubLifecycle, stubLifecycleGateway } from "./support/ws-lifecycle.js";
import { fixture, replyWith, startStub, withReqId, type StubHandler, type WsStub } from "./support/ws-stub.js";

const NO_WS = "ws://127.0.0.1:1";
const NO_SCHEMAS = "This CLI was built without its API schemas, so it can't check or show calls. Reinstall it.";
const NO_CALL = "The payload names no call on the CLI's confirmed list.";
const REST_NOT_LISTED = "That request isn't on the CLI's confirmed list.";
const CALLS_HINT = "Run `deriv schema` to see the calls.";
const SECRET_REPLY = "The Deriv API sent a reply that holds a secret, so the CLI won't print it.";
const HIDDEN = "The Deriv API returned an error.";
const CREATE_REFUSED = "`deriv api` doesn't send this request: use `deriv accounts create` instead.";
const FIXTURE_SCHEMAS = new URL("./fixtures/schemas/", import.meta.url);

const wsStubs: WsStub[] = [];
afterEach(async () => {
  for (const stub of wsStubs.splice(0)) await stub.close();
  await closeAccountServers();
});

async function publicStub(handler: StubHandler): Promise<WsStub> {
  const stub = await startStub(handler);
  wsStubs.push(stub);
  return stub;
}

function options(started: AccountServers, extra: CliOptions = {}): CliOptions {
  return { ...started.options, ...extra, auth: { ...started.options.auth, ...extra.auth } };
}

function error(stderr: string): { code: string; message: string; exitCode: number; apiCode?: string } {
  return (JSON.parse(stderr) as { error: { code: string; message: string; exitCode: number; apiCode?: string } }).error;
}

const lines = (text: string) => text.split("\n").filter((line) => line !== "");

/** Account servers whose session answers `ping` and `auto_stop` too. */
async function servers(serverOptions: AccountServerOptions = {}): Promise<AccountServers> {
  return startAccountServers({
    ws: (request, socket, text) => {
      if ("ping" in request) return void socket.send(withReqId(fixture("ping.json"), request));
      if ("auto_stop" in request) return void socket.send(withReqId('{"auto_stop":1,"msg_type":"auto_stop"}', request));
      fixtureReplies(request, socket, text);
    },
    ...serverOptions,
  });
}

/** Runs `deriv api ...` with the account servers as the gateway and session, and `publicUrl` as the public socket. */
function api(argv: string[], started: AccountServers, publicUrl = NO_WS, extra: CliOptions = {}) {
  return cli(["api", ...argv], publicUrl, options(started, extra));
}

/** A keychain holding a browser sign-in with `token`. */
function storedKeychain(token: string) {
  return memoryKeychain({
    staging: JSON.stringify({ accessToken: token, expiresAt: null, scopes: ["trade", "account_manage"], environment: "staging" }),
  });
}

/** Nothing reached any stub. */
function expectNothingSent(started: AccountServers, ...publics: WsStub[]): void {
  expect(started.gateway.requests).toEqual([]);
  expect(started.ws.requests).toEqual([]);
  for (const stub of publics) expect(stub.requests).toEqual([]);
}

/** A temp copy of the fixture schemas, changed by `change`. */
function tempSchemas(change: (dir: string) => void = () => {}): URL {
  const dir = mkdtempSync(join(tmpdir(), "deriv-schemas-"));
  cpSync(fileURLToPath(FIXTURE_SCHEMAS), dir, { recursive: true });
  change(dir);
  return pathToFileURL(`${dir}/`);
}

describe("deriv api", () => {
  test("[WSL-001] [WSL-004] prints the matched pong for an explicit ping on the account connection", async () => {
    let answer = () => {};
    const ws = stubLifecycle((request, socket) => {
      if (request.req_id === undefined) socket.reply(fixture("ping.json"));
      else answer = () => socket.reply(withReqId(fixture("ping.json"), request));
    });
    const gateway = stubLifecycleGateway();
    try {
      const run = startCli(["api", "ws", '{"ping":1}', "--output", "json"], NO_WS, { ...gateway.options, timeoutMs: 30_000 });
      await ws.waitFor(() => expect(ws.socket().requests).toEqual(['{"ping":1,"req_id":1}']));
      await ws.advance(20_000);
      expect(ws.socket().requests).toEqual(['{"ping":1,"req_id":1}', '{"ping":1}']);
      expect(run.stdout()).toBe("");
      answer();
      expect(await run.done).toBe(0);
      expect(JSON.parse(run.stdout())).toEqual({ account_id: gateway.accountId, account_type: "demo", ping: "pong" });
      expect(run.stderr()).toBe("");
      expect(gateway.otpRequests()).toHaveLength(1);
      expect(ws.sockets).toHaveLength(1);
      expect(ws.socket().url).toBe(gateway.url);
    } finally {
      ws.restore();
    }
  });

  test("[GAPI-001] help lists ws then rest", async () => {
    const result = await cli(["api", "--help", "--output", "json"], NO_WS);
    expect(result.code).toBe(0);
    const help = JSON.parse(result.stdout) as { commands: { name: string }[] };
    expect(help.commands.map((command) => command.name.split(" ")[0])).toEqual(["ws", "rest", "help"]);
  });

  test.each([
    ["a missing payload", ["ws"]],
    ["an extra argument", ["ws", '{"time":1}', "extra-SECRET"]],
    ["another method", ["rest", "DELETE", "/trading/v1/options/accounts"]],
    ["a missing path", ["rest", "GET"]],
  ])("[GAPI-001] %s exits 2 and sends nothing", async (_name, argv) => {
    const started = await servers();
    const stub = await publicStub(replyWith("time.json"));
    const result = await api([...argv, "--output", "json"], started, stub.url);
    expect(result.code).toBe(2);
    expect(result.stdout).toBe("");
    expect(error(result.stderr).code).toBe("usage_error");
    expect(result.stderr).not.toContain("SECRET");
    expect(result.stderr).not.toContain("DELETE");
    expectNothingSent(started, stub);
  });

  test("[GAPI-001] an extra argument says Too many arguments.", async () => {
    const result = await cli(["api", "ws", '{"time":1}', "extra", "--output", "json"], NO_WS);
    expect(error(result.stderr).message).toBe("Too many arguments.");
  });

  test("[GAPI-001] another method names GET and POST", async () => {
    const result = await cli(["api", "rest", "DELETE", ACCOUNTS_PATH, "--output", "json"], NO_WS);
    expect(result.code).toBe(2);
    expect(error(result.stderr).message).toContain("GET, POST");
  });
});

describe("deriv api ws on the public socket", () => {
  test("[GAPI-005] trading_times with no sign-in uses the public socket with the CLI's req_id", async () => {
    const stub = await publicStub(replyWith("trading-times.json"));
    const result = await cli(["api", "ws", '{"trading_times":"today"}', "--output", "json"], stub.url);
    expect(result.stderr).toBe("");
    expect(result.code).toBe(0);
    expect(stub.requests).toEqual(['{"trading_times":"today","req_id":1}']);
    const rows = JSON.parse(result.stdout) as Record<string, unknown>[];
    expect(rows[0]).toMatchObject({ name: "Forex" });
    expect(rows[0]).toHaveProperty("submarkets");
  });

  test("[GAPI-005] signed in, a public call ignores --account and makes no gateway request or banner", async () => {
    const started = await servers();
    const stub = await publicStub(replyWith("time.json"));
    const result = await api(["ws", '{"time":1}', "--account", "ROT90000002", "--output", "json"], started, stub.url, {
      auth: { terminal: { stdin: true, stderr: true } },
    });
    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
    expect(started.gateway.requests).toEqual([]);
    expect(stub.requests).toEqual(['{"time":1,"req_id":1}']);
  });

  test("[GAPI-015] the issue's payload names every missing required field, then the schema hint, and sends nothing", async () => {
    const started = await servers();
    const stub = await publicStub(replyWith("proposal.json"));
    const result = await api(["ws", '{"proposal":1,"amount":"ten"}', "--output", "json"], started, stub.url);
    expect(result.code).toBe(2);
    expect(error(result.stderr).message).toBe("The payload is missing the fields `contract_type`, `currency` and `underlying_symbol`.");
    expect(result.stderr).not.toContain("ten");
    const table = await api(["ws", '{"proposal":1,"amount":"ten"}'], started, stub.url, { isTTY: true });
    expect(table.stderr).toBe(
      "Error: The payload is missing the fields `contract_type`, `currency` and `underlying_symbol`.\nRun `deriv schema proposal` to see its fields.\n",
    );
    expectNothingSent(started, stub);
  });

  test("[GAPI-004] a top-level key the schema doesn't declare exits 2 when the schema allows extra fields", async () => {
    const started = await servers();
    const stub = await publicStub(replyWith("time.json"));
    const schemasDir = tempSchemas((dir) => {
      const file = join(dir, "deriv-api-v2", "time_request.schema.json");
      const schema = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
      delete schema.additionalProperties;
      writeFileSync(file, JSON.stringify(schema));
    });
    for (const [payload, message] of [
      ['{"time":1,"subscribe":1}', "The payload has a field time doesn't take: `subscribe`."],
      ['{"time":1,"tok-SECRET-1":1}', "The payload has a field this call doesn't take."],
    ] as const) {
      const result = await api(["ws", payload, "--output", "json"], started, stub.url, { schemasDir });
      expect(result.code).toBe(2);
      expect(error(result.stderr).message).toBe(message);
      expect(result.stderr).not.toContain("tok-SECRET-1");
    }
    expectNothingSent(started, stub);
  });

  test("[GAPI-004] the payload's digits are sent unchanged", async () => {
    const stub = await publicStub(replyWith("proposal.json"));
    const payload =
      '{"proposal":1,"amount":10.50,"basis":"stake","contract_type":"CALL","currency":"USD","duration":5,"duration_unit":"t","underlying_symbol":"R_100"}';
    const result = await cli(["api", "ws", payload, "--output", "json"], stub.url);
    expect(result.code).toBe(0);
    expect(stub.requests[0]).toContain('"amount":10.50');
  });

  test("[CLX-004] Other commands get no hint: a rejected proposal through deriv api ws", async () => {
    const stub = await publicStub(replyWith("error-contract-validation.json"));
    const result = await cli(["api", "ws", PROPOSAL, "--output", "json"], stub.url);
    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    const { error: reported } = JSON.parse(result.stderr) as { error: Record<string, unknown> };
    expect(reported).toMatchObject({ code: "api_error", apiCode: "ContractBuyValidationError" });
    expect(reported).not.toHaveProperty("hint");
  });

  test("[GAPI-007] a scalar reply prints as one record", async () => {
    const stub = await publicStub(replyWith("time.json"));
    const result = await cli(["api", "ws", '{"time":1}', "--output", "ndjson"], stub.url);
    expect(result.code).toBe(0);
    expect(result.stdout).toBe('{"time":1793700000}\n');
  });

  test("[GAPI-007] a record reply prints that record and a list prints its rows", async () => {
    const stub = await publicStub((request, socket) => {
      if ("ticks" in request) socket.send(withReqId(fixture("tick.json"), request));
      else
        socket.send(
          withReqId('{"msg_type":"active_symbols","active_symbols":[{"symbol":"R_100","pip":0.01},{"symbol":"R_50","pip":0.01}]}', request),
        );
    });
    const tick = await cli(["api", "ws", '{"ticks":"R_100"}', "--output", "json"], stub.url);
    expect(tick.code).toBe(0);
    expect(tick.stdout).toContain('"quote": 1234.50');
    expect(Object.keys(JSON.parse(tick.stdout) as object)).toContain("symbol");
    const list = await cli(["api", "ws", '{"active_symbols":"brief"}', "--output", "ndjson"], stub.url);
    expect(list.code).toBe(0);
    expect(lines(list.stdout)).toEqual(['{"symbol":"R_100","pip":0.01}', '{"symbol":"R_50","pip":0.01}']);
  });

  test("[GAPI-007] a reply with no msg_type naming a field exits 1", async () => {
    const stub = await publicStub((request, socket) => socket.send(withReqId('{"time":1793700000}', request)));
    const result = await cli(["api", "ws", '{"time":1}', "--output", "json"], stub.url);
    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    expect(error(result.stderr).message).toBe("The Deriv API sent a reply that the CLI can't read.");
  });
});

const PROPOSAL =
  '{"proposal":1,"amount":10.50,"basis":"stake","contract_type":"CALL","currency":"USD","duration":5,"duration_unit":"t","underlying_symbol":"R_100"}';

/** A temp file holding `text`; its path holds `SECRET` so a test can check it is never shown. */
function payloadFile(text: string | Buffer): string {
  const file = join(mkdtempSync(join(tmpdir(), "deriv-payload-")), "pat_SECRET-payload.json");
  writeFileSync(file, text);
  return file;
}

describe("deriv api payload from stdin or a file", () => {
  const piped = (text: string): CliOptions => ({ auth: { readStdin: async () => text } });

  test("[GAPI-014] inline, - and @file send the same call on the public socket", async () => {
    const stub = await publicStub(replyWith("time.json"));
    const file = payloadFile('{"time":1}');
    for (const [argv, extra] of [
      [['{"time":1}'], {}],
      [["-"], piped('{"time":1}')],
      [[`@${file}`], {}],
    ] as const) {
      const result = await cli(["api", "ws", ...argv, "--output", "json"], stub.url, extra);
      expect(result.stderr).toBe("");
      expect(result.code).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual({ time: 1793700000 });
    }
    expect(stub.requests).toEqual(['{"time":1,"req_id":1}', '{"time":1,"req_id":1}', '{"time":1,"req_id":1}']);
  });

  test("[GAPI-014] inline, - and @file send the same call on the account socket", async () => {
    const started = await servers();
    const file = payloadFile('{"balance":1}');
    for (const [argv, extra] of [
      [['{"balance":1}'], {}],
      [["-"], piped('{"balance":1}')],
      [[`@${file}`], {}],
    ] as const) {
      const result = await api(["ws", ...argv, "--output", "json"], started, NO_WS, extra);
      expect(result.stderr).toBe("");
      expect(result.code).toBe(0);
      expect(result.stdout).toContain('"balance": 10000.00');
    }
    expect(sentRequests(started.ws)).toEqual([
      { balance: 1, req_id: 1 },
      { balance: 1, req_id: 1 },
      { balance: 1, req_id: 1 },
    ]);
  });

  test("[GAPI-014] a file payload keeps its digits", async () => {
    const stub = await publicStub(replyWith("proposal.json"));
    const result = await cli(["api", "ws", `@${payloadFile(PROPOSAL)}`, "--output", "json"], stub.url);
    expect(result.code).toBe(0);
    expect(stub.requests[0]).toContain('"amount":10.50');
  });

  const utf16be = (text: string): Buffer => Buffer.from(text, "utf16le").swap16();
  const ENCODINGS = [
    ["UTF-8 with a byte-order mark", (text: string) => Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(text)])],
    ["UTF-16LE with a byte-order mark", (text: string) => Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, "utf16le")])],
    ["UTF-16BE with a byte-order mark", (text: string) => Buffer.concat([Buffer.from([0xfe, 0xff]), utf16be(text)])],
    ["UTF-8 with no byte-order mark", (text: string) => Buffer.from(text)],
  ] as const;

  test.each(ENCODINGS)("[GAPI-014] a payload file in %s sends the same call", async (_name, encode) => {
    const stub = await publicStub(replyWith("time.json"));
    const result = await cli(["api", "ws", `@${payloadFile(encode('{"time":1}'))}`, "--output", "json"], stub.url);
    expect(result.stderr).toBe("");
    expect(result.code).toBe(0);
    expect(stub.requests).toEqual(['{"time":1,"req_id":1}']);
  });

  test("[GAPI-014] stdin with a leading byte-order mark sends the call", async () => {
    const stub = await publicStub(replyWith("time.json"));
    const result = await cli(["api", "ws", "-", "--output", "json"], stub.url, piped('\uFEFF{"time":1}'));
    expect(result.stderr).toBe("");
    expect(result.code).toBe(0);
    expect(stub.requests).toEqual(['{"time":1,"req_id":1}']);
  });

  test("[GAPI-014] a UTF-16LE payload file keeps its digits", async () => {
    const stub = await publicStub(replyWith("proposal.json"));
    const result = await cli(["api", "ws", `@${payloadFile(ENCODINGS[1][1](PROPOSAL))}`, "--output", "json"], stub.url);
    expect(result.code).toBe(0);
    expect(stub.requests[0]).toContain('"amount":10.50');
  });

  test("[GAPI-014] a --body file with a UTF-8 byte-order mark sends the body", async () => {
    const started = await servers({
      route: (request, response) => (request.path === "/test/v1/echo" ? (json(response, 200, `{"data":${request.body}}`), true) : false),
    });
    const file = payloadFile(ENCODINGS[0][1]('{"name":"Ada"}'));
    const result = await api(["rest", "POST", "/test/v1/echo", "--body", `@${file}`, "--output", "json"], started, NO_WS, {
      schemasDir: FIXTURE_SCHEMAS,
    });
    expect(result.stderr).toBe("");
    expect(result.code).toBe(0);
    expect(started.gateway.requests.map((request) => request.body)).toEqual(['{"name":"Ada"}']);
  });

  test("[GAPI-014] --body @file and --body - send the body", async () => {
    const started = await servers({
      route: (request, response) => (request.path === "/test/v1/echo" ? (json(response, 200, `{"data":${request.body}}`), true) : false),
    });
    const file = payloadFile('{"name":"Ada"}');
    for (const [body, extra] of [
      [`@${file}`, {}],
      ["-", piped('{"name":"Ada"}')],
    ] as const) {
      const result = await api(["rest", "POST", "/test/v1/echo", "--body", body, "--output", "json"], started, NO_WS, {
        ...extra,
        schemasDir: FIXTURE_SCHEMAS,
      });
      expect(result.stderr).toBe("");
      expect(result.code).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual({ name: "Ada" });
    }
    expect(started.gateway.requests.map((request) => request.body)).toEqual(['{"name":"Ada"}', '{"name":"Ada"}']);
  });

  test.each([
    ["an unreadable payload file", ["ws", "@/nonexistent/pat_SECRET-payload.json"], {}, "Can't read the payload file."],
    ["a folder as the payload file", ["ws", `@${tmpdir()}`], {}, "Can't read the payload file."],
    ["an empty @", ["ws", "@"], {}, "Can't read the payload file."],
    [
      "an unreadable --body file",
      ["rest", "POST", "/test/v1/echo", "--body", "@/nonexistent/pat_SECRET-payload.json"],
      {},
      "Can't read the --body file.",
    ],
    [
      "- with a terminal on stdin",
      ["ws", "-"],
      { auth: { terminal: { stdin: true, stderr: true } } },
      "Pipe the payload into the command when you use -.",
    ],
    [
      "--body - with a terminal on stdin",
      ["rest", "POST", "/test/v1/echo", "--body", "-"],
      { auth: { terminal: { stdin: true, stderr: true } } },
      "Pipe the body into the command when you use --body -.",
    ],
    ["empty stdin", ["ws", "-"], { auth: { readStdin: async () => "" } }, "The payload isn't valid JSON."],
    ["an empty file", ["ws", `@${payloadFile("")}`], {}, "The payload isn't valid JSON."],
    ["an empty --body file", ["rest", "POST", "/test/v1/echo", "--body", `@${payloadFile("")}`], {}, "--body isn't valid JSON."],
    ["a file that isn't JSON", ["ws", `@${payloadFile("pat_SECRET{")}`], {}, "The payload isn't valid JSON."],
  ] as const)("[GAPI-014] %s exits 2 with a fixed message and sends nothing", async (_name, argv, extra: CliOptions, message) => {
    const started = await servers();
    const stub = await publicStub(replyWith("time.json"));
    const result = await api([...argv, "--output", "json"], started, stub.url, { ...extra, schemasDir: FIXTURE_SCHEMAS });
    expect(result.code).toBe(2);
    expect(result.stdout).toBe("");
    expect(error(result.stderr).message).toBe(message);
    expect(result.stderr).not.toContain("SECRET");
    expect(result.stderr).not.toContain("deriv-payload-");
    expectNothingSent(started, stub);
  });

  test.each([
    ["a refused POST with --body - and a terminal on stdin", ["POST", ACCOUNTS_PATH, "--body", "-"], { stdin: true, stderr: true }, CREATE_REFUSED],
    ["a refused POST with --body - and piped stdin", ["POST", ACCOUNTS_PATH, "--body", "-"], undefined, CREATE_REFUSED],
    ["a refused POST with --body @missing.json", ["POST", ACCOUNTS_PATH, "--body", "@/nonexistent/missing.json"], undefined, CREATE_REFUSED],
    ["a GET with --body @missing.json", ["GET", ACCOUNTS_PATH, "--body", "@/nonexistent/missing.json"], undefined, "GET requests take no --body."],
  ] as const)("[GAPI-014] %s is checked against the list before --body is read", async (_name, argv, terminal, message) => {
    const started = await servers();
    let reads = 0;
    const readStdin = async () => {
      reads += 1;
      return "{}";
    };
    const result = await api(["rest", ...argv, "--output", "json"], started, NO_WS, {
      auth: { readStdin, ...(terminal !== undefined && { terminal }) },
    });
    expect(result.code).toBe(2);
    expect(error(result.stderr).message).toBe(message);
    expect(reads).toBe(0);
    expectNothingSent(started);
  });

  test("[GAPI-014] a refused call in a file is refused before anything is sent", async () => {
    const started = await servers();
    const result = await api(["ws", `@${payloadFile('{"buy":"x","price":10}')}`, "--output", "json"], started);
    expect(result.code).toBe(2);
    expect(error(result.stderr).message).toBe("`deriv api` doesn't send buy: use `deriv trade buy` instead.");
    expectNothingSent(started);
  });
});

describe("deriv api errors that point to deriv schema", () => {
  test("[GAPI-016] a ws schema error names deriv schema <call> instead of deriv --help", async () => {
    const started = await servers({ auth: { keychain: memoryKeychain() } });
    const table = await api(["ws", '{"portfolio":"yes"}'], started, NO_WS, { isTTY: true });
    expect(table.code).toBe(2);
    expect(table.stderr).toBe("Error: `/portfolio` must be an integer.\nRun `deriv schema portfolio` to see its fields.\n");
    const json = await api(["ws", '{"portfolio":"yes"}', "--output", "json"], started);
    expect(JSON.parse(json.stderr)).toEqual({
      error: {
        code: "usage_error",
        message: "`/portfolio` must be an integer.",
        exitCode: 2,
        hint: "Run `deriv schema portfolio` to see its fields.",
      },
    });
    const extra = await api(["ws", '{"time":1,"subscribe":1}'], started, NO_WS, { isTTY: true });
    expect(extra.stderr).toBe("Error: The payload has a field time doesn't take: `subscribe`.\nRun `deriv schema time` to see its fields.\n");
    expectNothingSent(started);
  });

  test("[CLX-003] a usage error with a hint prints it in place of the deriv --help line, and as the last JSON key", async () => {
    const payload = '{"ticks_history":"R_100"}';
    const table = await cli(["api", "ws", payload], NO_WS, { isTTY: true });
    expect(table).toEqual({
      code: 2,
      stdout: "",
      stderr: "Error: The payload is missing the field `end`.\nRun `deriv schema ticks_history` to see its fields.\n",
    });
    const json = await cli(["api", "ws", payload, "--output", "json"], NO_WS);
    expect(json.code).toBe(2);
    expect(json.stdout).toBe("");
    expect(json.stderr.trimEnd()).toBe(
      '{"error":{"code":"usage_error","message":"The payload is missing the field `end`.","exitCode":2,"hint":"Run `deriv schema ticks_history` to see its fields."}}',
    );
  });

  test("[GAPI-016] a rest schema error names the confirmed method and template", async () => {
    const started = await servers();
    const result = await api(["rest", "POST", "/test/v1/echo", "--body", '{"name":5}'], started, NO_WS, { isTTY: true, schemasDir: FIXTURE_SCHEMAS });
    expect(result.code).toBe(2);
    expect(result.stderr).toBe("Error: `/name` must be a string.\nRun `deriv schema POST /test/v1/echo` to see its fields.\n");
    expect(started.gateway.requests).toEqual([]);
  });

  test("[GAPI-016] other usage errors keep the deriv --help line", async () => {
    const started = await servers();
    for (const argv of [
      ["ws", "{"],
      ["ws", '{"buy":"x"}'],
      ["rest", "GET", ACCOUNTS_PATH, "--body", "{}"],
    ]) {
      const result = await api(argv, started, NO_WS, { isTTY: true });
      expect(result.code).toBe(2);
      expect(result.stderr.endsWith("\nRun `deriv --help` to see the commands and options.\n"), argv.join(" ")).toBe(true);
      expect(result.stderr).not.toContain("deriv schema` to see its fields");
    }
    const json = await api(["ws", "{", "--output", "json"], started);
    expect(JSON.parse(json.stderr)).toEqual({ error: { code: "usage_error", message: "The payload isn't valid JSON.", exitCode: 2 } });
  });

  test("[GAPI-002] a call or request that isn't listed points to deriv schema instead of deriv --help", async () => {
    const started = await servers();
    const ws = await api(["ws", '{"tick":"R_100"}'], started, NO_WS, { isTTY: true });
    expect(ws.code).toBe(2);
    expect(ws.stderr).toBe(`Error: ${NO_CALL} Did you mean \`ticks\`?\n${CALLS_HINT}\n`);
    const rest = await api(["rest", "GET", "/payment-agents/v1/agents"], started, NO_WS, { isTTY: true });
    expect(rest.code).toBe(2);
    expect(rest.stderr).toBe(`Error: ${REST_NOT_LISTED}\n${CALLS_HINT}\n`);
    const json = await api(["ws", '{"nosuchcall":1}', "--output", "json"], started);
    expect(JSON.parse(json.stderr)).toEqual({ error: { code: "usage_error", message: NO_CALL, exitCode: 2, hint: CALLS_HINT } });
    const restJson = await api(["rest", "GET", "/payment-agents/v1/agents", "--output", "json"], started);
    expect(JSON.parse(restJson.stderr)).toEqual({ error: { code: "usage_error", message: REST_NOT_LISTED, exitCode: 2, hint: CALLS_HINT } });
    for (const result of [ws, rest, json, restJson]) expect(result.stderr).not.toContain("deriv --help");
    expectNothingSent(started);
  });
});

describe("deriv api did you mean", () => {
  test("[GAPI-017] a payload close to one confirmed call suggests it and sends nothing", async () => {
    const started = await servers();
    const stub = await publicStub(replyWith("tick.json"));
    const result = await api(["ws", '{"tick":"R_100"}', "--output", "json"], started, stub.url);
    expect(result.code).toBe(2);
    expect(error(result.stderr).message).toBe(`${NO_CALL} Did you mean \`ticks\`?`);
    expectNothingSent(started, stub);
  });

  test("[GAPI-017] no close name, a tie or an unsafe key gets no suggestion", async () => {
    for (const payload of ['{"nosuchcall":1}', '{"tick":1,"tims":1}', '{"tick-":1}']) {
      const result = await cli(["api", "ws", payload, "--output", "json"], NO_WS);
      expect(result.code).toBe(2);
      expect(error(result.stderr).message, payload).toBe(NO_CALL);
    }
  });
});

describe("deriv api never names a key the schemas don't declare", () => {
  test("[GAPI-018] a pasted token used as a key is never shown, a declared name on the wrong call is", async () => {
    const started = await servers();
    for (const format of ["table", "json", "ndjson"]) {
      const result = await api(["ws", '{"time":1,"pat_AbC123xyz":1}', "--output", format], started);
      expect(result.code).toBe(2);
      expect(result.stderr).toContain("The payload has a field this call doesn't take.");
      expect(result.stderr).not.toContain("pat_AbC123xyz");
      const nested = await api(["ws", '{"portfolio":1,"contract_type":{"pat_AbC123xyz":1}}', "--output", format], started);
      expect(nested.code).toBe(2);
      expect(nested.stderr).not.toContain("pat_AbC123xyz");
    }
    const known = await api(["ws", '{"time":1,"subscribe":1}', "--output", "json"], started);
    expect(error(known.stderr).message).toBe("The payload has a field time doesn't take: `subscribe`.");
    expectNothingSent(started);
  });
});

describe("deriv api help", () => {
  test("[GAPI-019] ws and rest help show examples and the payload forms", async () => {
    const ws = await cli(["api", "ws", "--help"], NO_WS, { isTTY: true });
    expect(ws.code).toBe(0);
    for (const text of [
      "deriv api ws '{\"time\":1}'",
      'deriv api ws \'{"ticks":"R_100","subscribe":1}\'',
      "deriv api ws @proposal.json",
      "echo '{\"time\":1}' | deriv api ws -",
      "- to read it",
      "@<file> to read it from a file",
    ]) {
      expect(ws.stdout.replace(/\s+/g, " ")).toContain(text);
    }
    const rest = await cli(["api", "rest", "--help"], NO_WS, { isTTY: true });
    expect(rest.code).toBe(0);
    for (const text of [
      "deriv api rest GET /trading/v1/options/accounts",
      "Run `deriv schema` to see the allowed requests.",
      "@<file> to read it from a file",
    ]) {
      expect(rest.stdout.replace(/\s+/g, " ")).toContain(text);
    }
    expect(rest.stdout).not.toContain("deriv api rest POST");
  });

  test("[GAPI-019] JSON help for ws and rest still parses and has no examples", async () => {
    for (const command of ["ws", "rest"]) {
      const result = await cli(["api", command, "--help", "--output", "json"], NO_WS);
      expect(result.code).toBe(0);
      expect(JSON.parse(result.stdout)).toHaveProperty("usage");
      expect(result.stdout).not.toContain("Examples:");
    }
  });
});

describe("deriv api ws on the account socket", () => {
  test("[GAPI-006] portfolio on the demo account prints the contracts, each starting with the account", async () => {
    const started = await servers();
    const result = await api(["ws", '{"portfolio":1}', "--output", "json"], started);
    expect(result.stderr).toBe("");
    expect(result.code).toBe(0);
    expect(started.otpRequests()).toHaveLength(1);
    expect(started.otpRequests()[0]?.path).toBe(`${ACCOUNTS_PATH}/DOT90000001/otp`);
    expect(started.ws.requests).toEqual(['{"portfolio":1,"req_id":1}']);
    const rows = JSON.parse(result.stdout) as Record<string, unknown>[];
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(Object.keys(row).slice(0, 2)).toEqual(["account_id", "account_type"]);
      expect(row).toMatchObject({ account_id: "DOT90000001", account_type: "demo" });
    }
    expect(result.stdout).toContain('"contract_id": 281003281608');
  });

  test("[GAPI-007] portfolio in a terminal is a table with the account columns first", async () => {
    const started = await servers();
    const result = await api(["ws", '{"portfolio":1}'], started, NO_WS, { isTTY: true });
    expect(result.code).toBe(0);
    const [header, ...rows] = lines(result.stdout);
    expect(header?.split(/\s+/).slice(0, 3)).toEqual(["account_id", "account_type", "contract_id"]);
    expect(rows).toHaveLength(2);
  });

  test("[CLO-003] generic portfolio table shows an empty contracts list", async () => {
    const { options, request } = stubAccountConnection(async () => ({ msg_type: "portfolio", portfolio: { contracts: [] } }));
    const result = await cli(["api", "ws", '{"portfolio":1}', "--output", "table"], NO_WS, options);
    expect(request.mock.calls.map(([payload]) => JSON.stringify(payload))).toEqual(['{"portfolio":1}']);
    expect(result).toEqual({ code: 0, stdout: "", stderr: "No results.\n" });
  });

  test("[GAPI-007] a balance record keeps its digits and starts with the account", async () => {
    const started = await servers();
    const result = await api(["ws", '{"balance":1}', "--output", "json"], started);
    expect(result.code).toBe(0);
    expect(Object.keys(JSON.parse(result.stdout) as object).slice(0, 2)).toEqual(["account_id", "account_type"]);
    expect(result.stdout).toContain('"balance": 10000.00');
  });

  test("[GAPI-007] a reply with its own account_id keeps it and adds only account_type first", async () => {
    const reply = '{"msg_type":"proposal_open_contract","proposal_open_contract":{"account_id":12345,"contract_id":250331908408,"buy_price":10.00}}';
    const started = await servers({ ws: (request, socket) => socket.send(withReqId(reply, request)) });
    const result = await api(["ws", '{"proposal_open_contract":1,"contract_id":250331908408}', "--output", "json"], started);
    expect(result.stderr).toBe("");
    expect(result.code).toBe(0);
    expect(Object.keys(JSON.parse(result.stdout) as object)).toEqual(["account_type", "account_id", "contract_id", "buy_price"]);
    expect(result.stdout).toContain('"account_type": "demo"');
    expect(result.stdout).toContain('"account_id": 12345');
    expect(result.stdout).not.toContain("DOT90000001");
  });

  test("[GAPI-006] signed out exits 3 and sends nothing", async () => {
    const started = await servers({ auth: { keychain: memoryKeychain() } });
    const result = await api(["ws", '{"balance":1}', "--output", "json"], started);
    expect(result.code).toBe(3);
    expect(error(result.stderr).message).toBe("Not signed in. Run `deriv auth login`.");
    expectNothingSent(started);
  });

  test("[GAPI-006] the REAL banner is written once for a real account", async () => {
    const started = await servers();
    const result = await api(["ws", '{"balance":1}', "--account", "ROT90000002", "--output", "json"], started, NO_WS, {
      auth: { terminal: { stdin: false, stderr: true } },
    });
    expect(result.code).toBe(0);
    expect(result.stderr).toBe("Using REAL account ROT90000002: real money.\n");
    expect(JSON.parse(result.stdout)).toMatchObject({ account_id: "ROT90000002", account_type: "real" });
  });

  test("[GAPI-006] an account that can't be chosen exits 2 with no OTP request", async () => {
    const started = await servers();
    const result = await api(["ws", '{"balance":1}', "--account", "DOT90000008", "--output", "json"], started);
    expect(result.code).toBe(2);
    expect(error(result.stderr).message).toBe("No active account has the ID given with --account. Run `deriv accounts list` to see your accounts.");
    expect(started.otpRequests()).toEqual([]);
    expect(started.ws.requests).toEqual([]);
  });

  test("[GAPI-003] auto_stop stays open and is sent on the session", async () => {
    const started = await servers();
    const result = await api(["ws", '{"auto_stop":1,"run_id":"r1"}', "--output", "json"], started);
    expect(result.stderr).toBe("");
    expect(result.code).toBe(0);
    expect(sentRequests(started.ws)).toEqual([{ auto_stop: 1, run_id: "r1", req_id: 1 }]);
  });

  test("[GAPI-004] an invalid payload signed out exits 2, not 3", async () => {
    const started = await servers({ auth: { keychain: memoryKeychain() } });
    const result = await api(["ws", '{"portfolio":"yes"}', "--output", "json"], started);
    expect(result.code).toBe(2);
    expect(error(result.stderr).message).toBe("`/portfolio` must be an integer.");
    expectNothingSent(started);
  });
});

describe("deriv api ws streams", () => {
  const ticks: StubHandler = (request, socket) => {
    if ("forget" in request) return void socket.send(JSON.stringify({ forget: 1, msg_type: "forget", req_id: request.req_id }));
    for (const quote of ["1234.50", "1234.75"]) {
      socket.send(
        `{"msg_type":"tick","tick":{"epoch":1793619442,"quote":${quote},"symbol":"R_100","id":"sub-9"},"subscription":{"id":"sub-9"},"req_id":${String(request.req_id)}}`,
      );
    }
  };

  test("[GAPI-008] a public stream prints one line per tick and sends forget on Ctrl+C", async () => {
    const stub = await publicStub(ticks);
    const run = startCli(["api", "ws", '{"ticks":"R_100","subscribe":1}', "--output", "ndjson"], stub.url);
    await vi.waitFor(() => expect(lines(run.stdout())).toHaveLength(2));
    run.interrupt();
    expect(await run.done).toBe(0);
    expect(JSON.parse(stub.requests[0] ?? "")).toEqual({ ticks: "R_100", subscribe: 1, req_id: 1 });
    expect(lines(run.stdout())[0]).toBe('{"epoch":1793619442,"quote":1234.50,"symbol":"R_100","id":"sub-9"}');
    expect(lines(run.stdout())[1]).toContain('"quote":1234.75');
    await vi.waitFor(() => expect(stub.requests).toHaveLength(2));
    expect(JSON.parse(stub.requests[1] ?? "")).toEqual({ forget: "sub-9", req_id: 2 });
  });

  test("[GAPI-008] an account stream starts each line with the account and sends forget on Ctrl+C", async () => {
    const started = await servers();
    const run = startCli(
      ["api", "ws", '{"proposal_open_contract":1,"contract_id":250331908408,"subscribe":1}', "--output", "ndjson"],
      NO_WS,
      options(started),
    );
    await vi.waitFor(() => expect(lines(run.stdout())).toHaveLength(1));
    run.interrupt();
    expect(await run.done).toBe(0);
    const [line] = lines(run.stdout());
    expect(line).toMatch(/^\{"account_id":"DOT90000001","account_type":"demo",/);
    expect(line).toContain('"contract_id":250331908408');
    expect(sentRequests(started.ws)[0]).toEqual({ proposal_open_contract: 1, contract_id: 250331908408, subscribe: 1, req_id: 1 });
    await vi.waitFor(() => expect(started.ws.requests).toHaveLength(2));
    expect(sentRequests(started.ws)[1]).toEqual({ forget: "sub-1", req_id: 2 });
  });

  test.each(["1.0", "1e0"])("[GAPI-008] subscribe %s streams on the public socket and sends subscribe: 1", async (one) => {
    const stub = await publicStub(ticks);
    const run = startCli(["api", "ws", `{"ticks":"R_100","subscribe":${one}}`, "--output", "ndjson"], stub.url);
    await vi.waitFor(() => expect(lines(run.stdout())).toHaveLength(2));
    run.interrupt();
    expect(await run.done).toBe(0);
    expect(stub.requests[0]).toBe('{"ticks":"R_100","subscribe":1,"req_id":1}');
    await vi.waitFor(() => expect(stub.requests).toHaveLength(2));
    expect(JSON.parse(stub.requests[1] ?? "")).toEqual({ forget: "sub-9", req_id: 2 });
  });

  test.each(["1.0", "1e0"])("[GAPI-008] subscribe %s streams on the account socket and sends subscribe: 1", async (one) => {
    const started = await servers();
    const run = startCli(
      ["api", "ws", `{"proposal_open_contract":1,"contract_id":250331908408,"subscribe":${one}}`, "--output", "ndjson"],
      NO_WS,
      options(started),
    );
    await vi.waitFor(() => expect(lines(run.stdout())).toHaveLength(1));
    run.interrupt();
    expect(await run.done).toBe(0);
    expect(started.ws.requests[0]).toBe('{"proposal_open_contract":1,"contract_id":250331908408,"subscribe":1,"req_id":1}');
    await vi.waitFor(() => expect(started.ws.requests).toHaveLength(2));
    expect(sentRequests(started.ws)[1]).toEqual({ forget: "sub-1", req_id: 2 });
  });

  test("[GAPI-008] subscribe: 0 on balance is a one-shot request", async () => {
    const started = await servers();
    const result = await api(["ws", '{"balance":1,"subscribe":0}', "--output", "json"], started);
    expect(result.stderr).toBe("");
    expect(result.code).toBe(0);
    expect(started.ws.requests).toEqual(['{"balance":1,"subscribe":0,"req_id":1}']);
    expect(result.stdout).toContain('"balance": 10000.00');
  });

  test("[GAPI-008] a reply with no subscription ends the stream with exit 0 and no forget", async () => {
    const stub = await publicStub((request, socket) => {
      socket.send(`{"msg_type":"tick","tick":{"quote":1.10},"subscription":{"id":"sub-9"},"req_id":${String(request.req_id)}}`);
      socket.send(`{"msg_type":"tick","tick":{"quote":1.20},"req_id":${String(request.req_id)}}`);
    });
    const result = await cli(["api", "ws", '{"ticks":"R_100","subscribe":1}', "--output", "ndjson"], stub.url);
    expect(result.code).toBe(0);
    expect(lines(result.stdout)).toEqual(['{"quote":1.10}', '{"quote":1.20}']);
    expect(stub.requests).toHaveLength(1);
  });

  test("[GAPI-008] the connection closing mid-stream exits 1 after the first record", async () => {
    const stub = await publicStub((request, socket) => {
      socket.send(`{"msg_type":"tick","tick":{"quote":1.10},"subscription":{"id":"sub-9"},"req_id":${String(request.req_id)}}`);
      setTimeout(() => socket.close(), 20);
    });
    const result = await cli(["api", "ws", '{"ticks":"R_100","subscribe":1}', "--output", "ndjson"], stub.url);
    expect(result.code).toBe(1);
    expect(result.stdout).toBe('{"quote":1.10}\n');
    expect(error(result.stderr).message).toBe("The connection to the Deriv API closed.");
  });
});

describe("deriv api rest", () => {
  test("[GAPI-009] the account list is sent with the token and client ID and keeps its digits", async () => {
    const started = await servers();
    const result = await api(["rest", "GET", ACCOUNTS_PATH, "--output", "json"], started);
    expect(result.code).toBe(0);
    const [request] = started.gateway.requests;
    expect(request?.headers.authorization).toBe(`Bearer ${STORED_TOKEN}`);
    expect(request?.headers["deriv-app-id"]).toBe("test-client-id");
    expect(started.gateway.requests).toHaveLength(1);
    const rows = JSON.parse(result.stdout) as Record<string, unknown>[];
    expect(rows.map((row) => row.account_id)).toEqual(["DOT90000001", "ROT90000002"]);
    expect(result.stdout).toContain('"balance": 10000.00');
  });

  test("[GAPI-009] signed out exits 3 and sends nothing", async () => {
    const started = await servers({ auth: { keychain: memoryKeychain() } });
    const result = await api(["rest", "GET", ACCOUNTS_PATH, "--output", "json"], started);
    expect(result.code).toBe(3);
    expect(error(result.stderr).message).toBe("Not signed in. Run `deriv auth login`.");
    expect(started.gateway.requests).toEqual([]);
  });

  test("[GAPI-009] 403 exits 4 and names the trade scope", async () => {
    const started = await servers({
      route: (request, response) =>
        request.method === "GET" && request.path === ACCOUNTS_PATH
          ? (json(response, 403, {}, { "WWW-Authenticate": 'Bearer error="insufficient_scope", scope="trade"' }), true)
          : false,
    });
    const result = await api(["rest", "GET", ACCOUNTS_PATH, "--output", "json"], started);
    expect(result.code).toBe(4);
    expect(error(result.stderr).message).toContain("trade");
  });

  test("[GAPI-009] a rejected stored token says to run deriv auth login", async () => {
    const started = await servers({
      route: (request, response) => (request.path === ACCOUNTS_PATH ? (json(response, 401, {}), true) : false),
    });
    const result = await api(["rest", "GET", ACCOUNTS_PATH, "--output", "json"], started);
    expect(result.code).toBe(3);
    expect(error(result.stderr).message).toContain("deriv auth login");
    expect(result.stderr).not.toMatch(/DERIV_TOKEN|tok-SECRET/);
  });

  test.each(["/payment-agents/v1/agents", `${ACCOUNTS_PATH}/../accounts`])("[GAPI-002] %s exits 2 and names no path", async (path) => {
    const started = await servers();
    const result = await api(["rest", "GET", path, "--output", "json"], started);
    expect(result.code).toBe(2);
    expect(error(result.stderr).message).toBe(REST_NOT_LISTED);
    expect(result.stderr).not.toContain("/payment-agents");
    expect(result.stderr).not.toContain("..");
    expect(started.gateway.requests).toEqual([]);
  });

  test("[GAPI-009] a literal {accountId} segment matches no template and sends nothing", async () => {
    const started = await servers();
    const result = await api(["rest", "POST", `${ACCOUNTS_PATH}/{accountId}/otp`, "--output", "json"], started);
    expect(result.code).toBe(2);
    expect(error(result.stderr).message).toBe(REST_NOT_LISTED);
    expectNothingSent(started);
  });

  test("[GAPI-004] a body on a GET exits 2 and sends nothing", async () => {
    const started = await servers();
    const result = await api(["rest", "GET", ACCOUNTS_PATH, "--body", "{}", "--output", "json"], started);
    expect(result.code).toBe(2);
    expect(error(result.stderr).message).toBe("GET requests take no --body.");
    expect(started.gateway.requests).toEqual([]);
  });

  test("[GAPI-004] an open POST sends a valid body and refuses an invalid one", async () => {
    const started = await servers({
      route: (request, response) => (request.path === "/test/v1/echo" ? (json(response, 200, `{"data":${request.body}}`), true) : false),
    });
    const invalid = await api(["rest", "POST", "/test/v1/echo", "--body", '{"name":5}', "--output", "json"], started, NO_WS, {
      schemasDir: FIXTURE_SCHEMAS,
    });
    expect(invalid.code).toBe(2);
    expect(error(invalid.stderr).message).toBe("`/name` must be a string.");
    expect(started.gateway.requests).toEqual([]);
    const valid = await api(["rest", "POST", "/test/v1/echo", "--body", '{"name":"Ada"}', "--output", "json"], started, NO_WS, {
      schemasDir: FIXTURE_SCHEMAS,
    });
    expect(valid.code).toBe(0);
    expect(started.gateway.requests.map((request) => [request.method, request.path, request.body])).toEqual([
      ["POST", "/test/v1/echo", '{"name":"Ada"}'],
    ]);
    expect(JSON.parse(valid.stdout)).toEqual({ name: "Ada" });
  });
});

describe("deriv api rest GET /v1/health", () => {
  const health =
    (status: number, text: string): RouteHandler =>
    (request, response) => {
      if (request.path !== "/v1/health") return false;
      response.writeHead(status, { "Content-Type": "text/plain" }).end(text);
      return true;
    };

  test("[GAPI-009] signed out, prints the status and body with no Authorization or Deriv-App-ID", async () => {
    const started = await servers({ route: health(200, "OK"), auth: { keychain: memoryKeychain() } });
    const result = await api(["rest", "GET", "/v1/health", "--output", "ndjson"], started);
    expect(result.stderr).toBe("");
    expect(result.code).toBe(0);
    expect(result.stdout).toBe('{"status":200,"body":"OK"}\n');
    const [request] = started.gateway.requests;
    expect(request?.path).toBe("/v1/health");
    expect(request?.headers.authorization).toBeUndefined();
    expect(request?.headers["deriv-app-id"]).toBeUndefined();
  });

  test("[GAPI-009] signed in, sends no token and lists no accounts", async () => {
    const started = await servers({ route: health(200, "OK") });
    const result = await api(["rest", "GET", "/v1/health", "--output", "json"], started);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ status: 200, body: "OK" });
    expect(started.gateway.requests).toHaveLength(1);
    expect(started.gateway.requests[0]?.headers.authorization).toBeUndefined();
  });

  test("[GAPI-009] a build with no client ID still checks the service", async () => {
    const started = await servers({ route: health(200, "OK"), auth: { clientId: undefined } });
    const result = await api(["rest", "GET", "/v1/health", "--output", "json"], started);
    expect(result.code).toBe(0);
  });

  test("[GAPI-009] 503 exits 1 with the status", async () => {
    const started = await servers({ route: health(503, "down") });
    const result = await api(["rest", "GET", "/v1/health", "--output", "json"], started);
    expect(result.code).toBe(1);
    expect(error(result.stderr).message).toBe("The Deriv API returned HTTP 503.");
  });

  test.each([
    [401, 3],
    [403, 4],
  ])("[GAPI-009] %i exits %i with a fixed message and sends no token", async (status, exitCode) => {
    const started = await servers({ route: health(status, "no") });
    const result = await api(["rest", "GET", "/v1/health", "--output", "json"], started);
    expect(result.code).toBe(exitCode);
    expect(result.stdout).toBe("");
    expect(error(result.stderr).message).toBe(`The Deriv API refused the request (HTTP ${status}).`);
    expect(started.gateway.requests).toHaveLength(1);
    expect(started.gateway.requests[0]?.headers.authorization).toBeUndefined();
  });
});

describe("refused calls", () => {
  const REFUSED: [string, string, string][] = [
    ["buy", '{"buy":"x","price":10}', '{"buy":5}'],
    ["sell", '{"sell":250331908408,"price":0}', '{"sell":"x"}'],
    ["cancel", '{"cancel":250331908408}', '{"cancel":"x"}'],
    ["contract_update", '{"contract_update":1,"contract_id":250331908408,"limit_order":{}}', '{"contract_update":"x"}'],
    ["auto_start", '{"auto_start":1}', '{"auto_start":"x","colour":1}'],
    ["auto_resume", '{"auto_resume":1,"run_id":"r1"}', '{"auto_resume":"x"}'],
    ["logout", '{"logout":1}', '{"logout":"x"}'],
  ];
  const MESSAGES: Record<string, string> = {
    buy: "`deriv api` doesn't send buy: use `deriv trade buy` instead.",
    sell: "`deriv api` doesn't send sell: use `deriv trade sell` instead.",
    cancel: "`deriv api` doesn't send cancel: use `deriv trade cancel` instead.",
    contract_update: "`deriv api` doesn't send contract_update: use `deriv trade update` instead.",
    auto_start: "`deriv api` doesn't send auto_start: use `deriv auto start` instead.",
    auto_resume: "`deriv api` doesn't send auto_resume: use `deriv auto resume` instead.",
    logout: "`deriv api` doesn't send logout: use `deriv auth logout` instead.",
  };

  test.each(REFUSED.flatMap(([call, valid, invalid]) => [[call, valid] as const, [call, invalid] as const]))(
    "[GAPI-003] %s %s is refused and nothing is sent",
    async (call, payload) => {
      const started = await servers();
      const stub = await publicStub(replyWith("time.json"));
      const result = await api(["ws", payload, "--output", "json"], started, stub.url);
      expect(result.code).toBe(2);
      expect(error(result.stderr).message).toBe(MESSAGES[call]);
      expectNothingSent(started, stub);
    },
  );

  test("[GAPI-003] auto_start and auto_resume name the deriv auto commands", async () => {
    const started = await servers();
    const stub = await publicStub(replyWith("time.json"));
    for (const [payload, message] of [
      [
        '{"auto_start":1,"strategy_id":"martingale","contract_template":{"contract_type":"CALL","basis":"stake","currency":"USD","underlying_symbol":"R_100"},"strategy_parameters":{}}',
        "`deriv api` doesn't send auto_start: use `deriv auto start` instead.",
      ],
      ['{"auto_resume":1,"run_id":"r1"}', "`deriv api` doesn't send auto_resume: use `deriv auto resume` instead."],
    ]) {
      const result = await api(["ws", payload ?? "", "--output", "json"], started, stub.url);
      expect(result.code).toBe(2);
      expect(error(result.stderr).message).toBe(message);
    }
    expectNothingSent(started, stub);
  });

  test("[GAPI-003] a refused call next to an open one is refused", async () => {
    const started = await servers();
    const result = await api(["ws", '{"ping":1,"sell":1,"price":0}', "--output", "json"], started);
    expect(result.code).toBe(2);
    expect(error(result.stderr).message).toBe(MESSAGES.sell);
    expectNothingSent(started);
  });

  test.each([
    [ACCOUNTS_PATH, ["--body", '{"account_type":"demo","currency":"USD","group":"row"}'], "use `deriv accounts create` instead."],
    [`${ACCOUNTS_PATH}/DOT90000001/reset-demo-balance`, [], "use `deriv accounts reset-demo` instead."],
    [`${ACCOUNTS_PATH}/DOT1/otp`, [], "the one-time session URL is a secret the CLI never prints. Send account calls with `deriv api ws`."],
  ])("[GAPI-003] POST %s is refused and nothing is sent", async (path, extra, reason) => {
    const started = await servers();
    const result = await api(["rest", "POST", path, ...extra, "--output", "json"], started);
    expect(result.code).toBe(2);
    expect(error(result.stderr).message).toBe(`\`deriv api\` doesn't send this request: ${reason}`);
    expectNothingSent(started);
  });

  test("[GAPI-003] deriv api rest takes a hidden --yes and still refuses creating an account", async () => {
    const started = await servers();
    const result = await api(["rest", "POST", ACCOUNTS_PATH, "--yes", "--output", "json"], started);
    expect(result.code).toBe(2);
    expect(error(result.stderr).message).toBe("`deriv api` doesn't send this request: use `deriv accounts create` instead.");
    expectNothingSent(started);
    const help = await cli(["api", "rest", "--help"], NO_WS);
    expect(help.stdout).not.toContain("--yes");
  });

  test("[GAPI-003] buy on a real account with --yes and every setting on is refused", async () => {
    const started = await servers();
    writeConfig(started, { real_trading: true, allow_real_with_yes: true, max_stake: false });
    const result = await api(["ws", '{"buy":"x","price":10}', "--account", "ROT90000002", "--yes", "--output", "json"], started);
    expect(result.code).toBe(2);
    expect(error(result.stderr).message).toBe(MESSAGES.buy);
    expectNothingSent(started);
  });

  test.each(['{"payment_agent_list":1}', '{"nosuchcall":1}'])("[GAPI-002] %s names no confirmed call and sends nothing", async (payload) => {
    const started = await servers();
    const stub = await publicStub(replyWith("time.json"));
    const result = await api(["ws", payload, "--output", "json"], started, stub.url);
    expect(result.code).toBe(2);
    expect(error(result.stderr).message).toBe(NO_CALL);
    expect(result.stderr).not.toContain("nosuchcall");
    expect(result.stderr).not.toContain("payment_agent_list");
    expectNothingSent(started, stub);
  });

  test("[GAPI-002] two calls in one payload are refused", async () => {
    const started = await servers();
    const stub = await publicStub(replyWith("time.json"));
    const result = await api(["ws", '{"time":1,"ping":1}', "--output", "json"], started, stub.url);
    expect(result.code).toBe(2);
    expect(error(result.stderr).message).toBe("The payload names more than one call. Send one call at a time.");
    expectNothingSent(started, stub);
  });
});

describe("secrets and API errors", () => {
  test("[GAPI-011] a session reply holding the token isn't printed", async () => {
    const started = await servers({ ws: (request, socket) => socket.send(withReqId(`{"msg_type":"ping","ping":"${STORED_TOKEN}"}`, request)) });
    const result = await api(["ws", '{"ping":1}', "--output", "json"], started);
    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    expect(error(result.stderr).message).toBe(SECRET_REPLY);
    expect(result.stderr).not.toContain(STORED_TOKEN);
  });

  test("[GAPI-011] a gateway reply holding the token isn't printed", async () => {
    const started = await servers({
      route: (request, response) =>
        request.path === ACCOUNTS_PATH ? (json(response, 200, { data: [{ account_id: "DOT90000001", note: STORED_TOKEN }] }), true) : false,
    });
    const result = await api(["rest", "GET", ACCOUNTS_PATH, "--output", "json"], started);
    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    expect(error(result.stderr).message).toBe(SECRET_REPLY);
  });

  test.each(["table", "json", "ndjson"])(
    "[GAPI-011] a session reply echoing an otp with a quote, backslash or newline isn't printed (%s)",
    async (format) => {
      const started = await servers({
        otpUrl: (_id, type, origin) => `${origin}/trading/v1/options/ws/${type}?otp=a%22b%5Cc%0Ad`,
        ws: (request, socket) => socket.send(withReqId(JSON.stringify({ msg_type: "ping", ping: 'a"b\\c\nd' }), request)),
      });
      const result = await api(["ws", '{"ping":1}', "--output", format], started);
      expect(result.code).toBe(1);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain(SECRET_REPLY);
    },
  );

  test.each([
    ["table", 'tok"SECRET'],
    ["json", 'tok"SECRET'],
    ["ndjson", 'tok"SECRET'],
    ["table", "tok\\SECRET"],
    ["json", "tok\\SECRET"],
    ["ndjson", "tok\\SECRET"],
  ])("[GAPI-011] a gateway reply echoing a token with a quote or backslash isn't printed (%s, %j)", async (format, token) => {
    const started = await servers({
      route: (request, response) =>
        request.path === ACCOUNTS_PATH ? (json(response, 200, { data: [{ account_id: "DOT90000001", note: token }] }), true) : false,
    });
    const result = await api(["rest", "GET", ACCOUNTS_PATH, "--output", format], started, NO_WS, { auth: { keychain: storedKeychain(token) } });
    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain(SECRET_REPLY);
  });

  test("[GAPI-010] a public socket error exits 1 with the API's code", async () => {
    const stub = await publicStub((request, socket) =>
      socket.send(withReqId('{"error":{"code":"InvalidSymbol","message":"Symbol R_999 invalid."},"msg_type":"ticks"}', request)),
    );
    const result = await cli(["api", "ws", '{"ticks":"R_999"}', "--output", "json"], stub.url);
    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe('{"error":{"code":"api_error","message":"Symbol R_999 invalid.","exitCode":1,"apiCode":"InvalidSymbol"}}\n');
  });

  test("[GAPI-010] an account socket error echoing the otp value is hidden", async () => {
    const started = await servers({
      ws: (request, socket) => socket.send(withReqId(`{"error":{"code":"Bad","message":"otp ${OTP} expired"},"msg_type":"balance"}`, request)),
    });
    const result = await api(["ws", '{"balance":1}', "--output", "json"], started);
    expect(result.code).toBe(1);
    expect(error(result.stderr)).toMatchObject({ message: HIDDEN, apiCode: "Bad" });
    expect(result.stderr).not.toContain(OTP);
  });

  test("[GAPI-010] a gateway 500 echoing the token is hidden", async () => {
    const started = await servers({
      route: (request, response) =>
        request.path === ACCOUNTS_PATH ? (json(response, 500, { error: { code: "Oops", message: `bad ${STORED_TOKEN}` } }), true) : false,
    });
    const result = await api(["rest", "GET", ACCOUNTS_PATH, "--output", "json"], started);
    expect(result.code).toBe(1);
    expect(error(result.stderr).message).toBe(HIDDEN);
    expect(result.stderr).not.toContain(STORED_TOKEN);
  });

  test.each(["table", "json"])("[GAPI-010] an account socket error echoing the JSON-escaped otp is hidden (%s)", async (format) => {
    const otp = 'a"b\\c\nd';
    const escaped = JSON.stringify(otp).slice(1, -1);
    const started = await servers({
      otpUrl: (_id, type, origin) => `${origin}/trading/v1/options/ws/${type}?otp=a%22b%5Cc%0Ad`,
      ws: (request, socket) =>
        socket.send(
          withReqId(JSON.stringify({ error: { code: "Bad", message: `request {"otp":"${escaped}"} failed` }, msg_type: "balance" }), request),
        ),
    });
    const result = await api(["ws", '{"balance":1}', "--output", format], started);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain(HIDDEN);
    expect(result.stderr).not.toContain(otp);
    expect(result.stderr).not.toContain(escaped);
  });

  test.each(['tok"SECRET', "tok\\SECRET"])("[GAPI-010] a gateway 400 echoing the JSON-escaped token is hidden (%j)", async (token) => {
    const escaped = JSON.stringify(token).slice(1, -1);
    const started = await servers({
      route: (request, response) =>
        request.path === ACCOUNTS_PATH ? (json(response, 400, { error: { code: "Bad", message: `bad {"token":"${escaped}"}` } }), true) : false,
    });
    const result = await api(["rest", "GET", ACCOUNTS_PATH, "--output", "json"], started, NO_WS, { auth: { keychain: storedKeychain(token) } });
    expect(result.code).toBe(1);
    expect(error(result.stderr).message).toBe(HIDDEN);
    expect(result.stderr).not.toContain(token);
    expect(result.stderr).not.toContain(escaped);
  });
});

describe("secrets in any form", () => {
  const ping =
    (value: string): StubHandler =>
    (request, socket) =>
      socket.send(withReqId(JSON.stringify({ msg_type: "ping", ping: value }), request));
  const accountsReply =
    (value: string): RouteHandler =>
    (request, response) =>
      request.path === ACCOUNTS_PATH ? (json(response, 200, { data: [{ account_id: "DOT90000001", note: value }] }), true) : false;
  const apiError =
    (code: string, message: string): StubHandler =>
    (request, socket) =>
      socket.send(withReqId(JSON.stringify({ error: { code, message }, msg_type: "ping" }), request));

  test.each(LEAK_CASES)("[GAPI-011] [CRED-006] deriv api ws prints no reply holding %s", async (_label, leak) => {
    for (const format of FORMATS) {
      let origin = "";
      const started = await servers({
        ws: (request, socket, text) => ping(leak.text(origin))(request, socket, text),
        ...(leak.otpUrl && { otpUrl: leak.otpUrl }),
      });
      origin = new URL(started.ws.url).origin.replace(/^http/, "ws");
      const result = await api(["ws", '{"ping":1}', "--output", format], started);
      expect(result.code, format).toBe(1);
      expect(result.stdout, format).toBe("");
      expect(result.stderr, format).toContain(SECRET_REPLY);
      expect(result.stderr, format).not.toContain(leak.text(origin));
      await closeAccountServers();
    }
  });

  // A rest run opens no session, so no OTP or session URL is registered and only the token forms apply.
  test.each(TOKEN_LEAKS.map((leak) => [leak.label, leak] as const))(
    "[GAPI-011] [CRED-006] deriv api rest prints no reply holding %s",
    async (_label, leak) => {
      for (const format of FORMATS) {
        const started = await servers({ route: accountsReply(leak.text("")) });
        const result = await api(["rest", "GET", ACCOUNTS_PATH, "--output", format], started);
        expect(result.code, format).toBe(1);
        expect(result.stdout, format).toBe("");
        expect(result.stderr, format).toContain(SECRET_REPLY);
        expect(result.stderr, format).not.toContain(leak.text(""));
        await closeAccountServers();
      }
    },
  );

  test.each(LEAK_CASES)(
    "[GAPI-011] [CRED-006] a deriv api ws stream keeps the clean updates and drops the update holding %s",
    async (_label, leak) => {
      for (const format of ["table", "ndjson"]) {
        let origin = "";
        const dirty = injecting(fixtureReplies, { proposal_open_contract: "currency" }, () => leak.text(origin));
        const started = await servers({
          ws: (request, socket, text) => {
            fixtureReplies(request, socket, text);
            if ("proposal_open_contract" in request && request.subscribe === 1) dirty(request, socket, text);
          },
          ...(leak.otpUrl && { otpUrl: leak.otpUrl }),
        });
        origin = new URL(started.ws.url).origin.replace(/^http/, "ws");
        const result = await api(["ws", '{"proposal_open_contract":1,"contract_id":250331908408,"subscribe":1}', "--output", format], started);
        expect(result.code, format).toBe(1);
        expect(result.stdout, format).toContain("250331908408");
        expect(result.stdout, format).not.toContain(leak.text(origin));
        expect(result.stderr, format).toContain(SECRET_REPLY);
        await closeAccountServers();
      }
    },
  );

  test.each(FORMATS)("[GAPI-011] [CRED-006] deriv api ws and rest print a clean reply with a stray percent sign and digits (%s)", async (format) => {
    for (const clean of CLEAN_TEXTS) {
      const started = await servers({ ws: injecting(fixtureReplies, { balance: "currency" }, () => clean) });
      const ws = await api(["ws", '{"balance":1}', "--output", format], started);
      expect(ws.code, clean).toBe(0);
      expect(ws.stdout, clean).toContain(asPrinted(clean, format));
      const listing = await servers({ route: accountsReply(clean) });
      const rest = await api(["rest", "GET", ACCOUNTS_PATH, "--output", format], listing);
      expect(rest.code, clean).toBe(0);
      expect(rest.stdout, clean).toContain(asPrinted(clean, format));
    }
  });

  test.each(["otp%2DSECRET%2D4", "50% otp%2DSECRET%2D4", "tok%2DSECRET%2D1"])(
    "[GAPI-010] an account socket error whose message holds %j is hidden and keeps its clean code",
    async (leak) => {
      const started = await servers({ ws: apiError("InvalidOTP", `bad ${leak}`) });
      const result = await api(["ws", '{"ping":1}', "--output", "json"], started);
      expect(result.code).toBe(1);
      expect(error(result.stderr)).toMatchObject({ message: HIDDEN, apiCode: "InvalidOTP" });
      expect(result.stderr).not.toContain(leak);
    },
  );

  test("[GAPI-010] a gateway error whose message holds the percent-encoded token is hidden and keeps its clean code", async () => {
    const started = await servers({
      route: (request, response) =>
        request.path === ACCOUNTS_PATH ? (json(response, 400, { error: { code: "InvalidToken", message: "bad tok%2DSECRET%2D1" } }), true) : false,
    });
    const result = await api(["rest", "GET", ACCOUNTS_PATH, "--output", "json"], started);
    expect(result.code).toBe(1);
    expect(error(result.stderr)).toMatchObject({ message: HIDDEN, apiCode: "InvalidToken" });
  });

  test.each([OTP, "otp%2DSECRET%2D4", STORED_TOKEN, "tok%2DSECRET%2D1"])(
    "[GAPI-010] [GAPI-011] an account socket error whose code is %j exits 1 with the secret message",
    async (code) => {
      for (const format of FORMATS) {
        const started = await servers({ ws: apiError(code, "bad") });
        const result = await api(["ws", '{"ping":1}', "--output", format], started);
        expect(result.code, format).toBe(1);
        expect(result.stdout, format).toBe("");
        expect(result.stderr, format).toContain(SECRET_REPLY);
        expect(result.stderr, format).not.toContain(code);
        await closeAccountServers();
      }
    },
  );

  const ERROR_LEAKS = LEAKS;
  const errorServers = async (leak: (typeof ERROR_LEAKS)[number], error: (text: string) => StubHandler) => {
    let origin = "";
    const started = await servers({
      ws: (request, socket, text) => error(leak.text(origin))(request, socket, text),
      ...("otpUrl" in leak && leak.otpUrl && { otpUrl: leak.otpUrl }),
    });
    origin = new URL(started.ws.url).origin.replace(/^http/, "ws");
    return { started, origin };
  };

  test.each(ERROR_LEAKS.map((leak) => [leak.label, leak] as const))(
    "[GAPI-011] [CRED-006] deriv api ws exits 1 with the secret message when an error's code holds %s",
    async (_label, leak) => {
      for (const format of FORMATS) {
        const { started, origin } = await errorServers(leak, (text) => apiError(text, "bad"));
        const result = await api(["ws", '{"ping":1}', "--output", format], started);
        expect(result.code, format).toBe(1);
        expect(result.stdout, format).toBe("");
        expect(result.stderr, format).toContain(SECRET_REPLY);
        expect(result.stderr, format).not.toContain(leak.text(origin));
        expect(result.stderr, format).not.toContain(JSON.stringify(leak.text(origin)).slice(1, -1));
        await closeAccountServers();
      }
    },
  );

  test.each(ERROR_LEAKS.map((leak) => [leak.label, leak] as const))(
    "[GAPI-011] [CRED-006] deriv api ws hides an error's message holding %s and keeps its clean code",
    async (_label, leak) => {
      for (const format of FORMATS) {
        const { started, origin } = await errorServers(leak, (text) => apiError("InvalidOTP", `bad ${text}`));
        const result = await api(["ws", '{"ping":1}', "--output", format], started);
        expect(result.code, format).toBe(1);
        expect(result.stdout, format).toBe("");
        expect(result.stderr, format).toContain(format === "table" ? HIDDEN : `"message":"${HIDDEN}"`);
        expect(result.stderr, format).not.toContain(SECRET_REPLY);
        expect(result.stderr, format).not.toContain(leak.text(origin));
        expect(result.stderr, format).not.toContain(JSON.stringify(leak.text(origin)).slice(1, -1));
        await closeAccountServers();
      }
    },
  );

  // A gateway (REST) error code can hold only a token form: no session is opened, so no OTP or session URL is registered.
  test.each(TOKEN_LEAKS.map((leak) => [leak.label, leak.text("")] as const))(
    "[GAPI-010] [GAPI-011] a gateway error whose code is %s exits 1 with the secret message",
    async (_label, code) => {
      for (const format of FORMATS) {
        const started = await servers({
          route: (request, response) => (request.path === ACCOUNTS_PATH ? (json(response, 400, { error: { code, message: "bad" } }), true) : false),
        });
        const result = await api(["rest", "GET", ACCOUNTS_PATH, "--output", format], started);
        expect(result.code, format).toBe(1);
        expect(result.stdout, format).toBe("");
        expect(result.stderr, format).toContain(SECRET_REPLY);
        expect(result.stderr, format).not.toContain(code);
        await closeAccountServers();
      }
    },
  );
});

describe("a missing schema copy", () => {
  test("[SCH-005] an empty schema folder exits 1 for ws and rest and sends nothing", async () => {
    const started = await servers();
    const stub = await publicStub(replyWith("time.json"));
    const empty = pathToFileURL(`${mkdtempSync(join(tmpdir(), "deriv-schemas-"))}/`);
    for (const argv of [
      ["ws", '{"time":1}'],
      ["rest", "GET", ACCOUNTS_PATH],
    ]) {
      const result = await api([...argv, "--output", "json"], started, stub.url, { schemasDir: empty });
      expect(result.code).toBe(1);
      expect(error(result.stderr).message).toBe(NO_SCHEMAS);
    }
    expectNothingSent(started, stub);
  });

  test("[SCH-005] a confirmed call whose request schema is missing exits 1 and sends nothing", async () => {
    const stub = await publicStub(replyWith("time.json"));
    const schemasDir = tempSchemas((dir) => rmSync(join(dir, "deriv-api-v2", "time_request.schema.json")));
    const result = await cli(["api", "ws", '{"time":1}', "--output", "json"], stub.url, { schemasDir });
    expect(result.code).toBe(1);
    expect(error(result.stderr).message).toBe(NO_SCHEMAS);
    expect(stub.requests).toEqual([]);
  });

  test("[SCH-002] a copy whose buy entry has a mistyped refused key exits 1 and sends nothing", async () => {
    const started = await servers();
    const stub = await publicStub(replyWith("time.json"));
    const schemasDir = tempSchemas((dir) => {
      const file = join(dir, "confirmed.json");
      const confirmed = JSON.parse(readFileSync(file, "utf8")) as { ws: Record<string, Record<string, unknown>> };
      const { refused, ...buy } = confirmed.ws.buy ?? {};
      confirmed.ws.buy = { ...buy, refuse: refused };
      writeFileSync(file, JSON.stringify(confirmed));
    });
    const result = await api(["ws", '{"buy":"x","price":10}', "--output", "json"], started, stub.url, { schemasDir });
    expect(result.code).toBe(1);
    expect(error(result.stderr).message).toBe(NO_SCHEMAS);
    expectNothingSent(started, stub);
  });
});
