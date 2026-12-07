import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { cli, startCli, type CliOptions } from "./support/cli.js";
import {
  closeAccountServers,
  fixtureReplies,
  OTP,
  startAccountServers,
  STORED_TOKEN,
  stubAccountConnection,
  type AccountServerOptions,
  type AccountServers,
} from "./support/accounts.js";
import { LIFETIME_MESSAGE, serverClosing, stubLifecycle, stubLifecycleGateway } from "./support/ws-lifecycle.js";
import { asPrinted, CLEAN_TEXT, CLEAN_TEXTS, FORMATS, HOLDS_SECRET, injecting, LEAK_CASES } from "./support/leaks.js";
import { fixture, withReqId, type StubHandler } from "./support/ws-stub.js";

const UNREADABLE = "The Deriv API sent a reply that the CLI can't read.";

afterEach(closeAccountServers);

function options(started: AccountServers, extra: CliOptions = {}): CliOptions {
  return { ...started.options, ...extra, auth: { ...started.options.auth, ...extra.auth } };
}

function run(argv: string[], started: AccountServers, extra: CliOptions = {}) {
  return cli(argv, started.ws.url, options(started, extra));
}

function message(stderr: string): string {
  return (JSON.parse(stderr) as { error: { message: string } }).error.message;
}

const sent = (started: AccountServers, index = 0) => JSON.parse(started.ws.requests[index] ?? "{}") as Record<string, unknown>;
const startsWithDemoAccount = (record: Record<string, unknown>) =>
  Object.keys(record).slice(0, 2).join() === "account_id,account_type" && record.account_id === "DOT90000001" && record.account_type === "demo";
const lines = (text: string) => text.split("\n").filter((line) => line !== "");

/** Replies to the subscription with one balance update per amount, then answers `forget`. */
function balanceUpdates(amounts: string[]): StubHandler {
  return (request, socket) => {
    if ("forget" in request) return fixtureReplies(request, socket, "");
    for (const amount of amounts) {
      socket.send(
        `{"balance":{"balance":${amount},"currency":"USD","loginid":"DOT90000001"},"msg_type":"balance","subscription":{"id":"sub-1"},"req_id":1}`,
      );
    }
  };
}

async function servers(options: AccountServerOptions = {}): Promise<AccountServers> {
  return startAccountServers(options);
}

describe("deriv balance", () => {
  test("[ADAT-001] sends balance and prints one record that starts with the account", async () => {
    const started = await servers();
    const result = await run(["balance", "--output", "json"], started);
    expect(result.code).toBe(0);
    expect(started.ws.requests).toEqual(['{"balance":1,"req_id":1}']);
    const record = JSON.parse(result.stdout) as Record<string, unknown>;
    expect(Object.keys(record).slice(0, 2)).toEqual(["account_id", "account_type"]);
    expect(record).toMatchObject({ account_id: "DOT90000001", account_type: "demo", currency: "USD" });
    expect(result.stdout).toContain('"balance": 10000.00');
  });

  test("[ADAT-001] prints a label and value table", async () => {
    const started = await servers();
    const result = await run(["balance", "--output", "table"], started);
    expect(result.code).toBe(0);
    const rows = lines(result.stdout).map((line) => line.split(/\s{2,}/));
    expect(rows).toContainEqual(["account_id", "DOT90000001"]);
    expect(rows).toContainEqual(["account_type", "demo"]);
    expect(rows).toContainEqual(["balance", "10000.00"]);
    expect(rows).toContainEqual(["currency", "USD"]);
  });

  test("[ADAT-001] a reply with no balance record exits 1", async () => {
    const started = await servers({ ws: (request, socket) => socket.send(withReqId('{"msg_type":"balance"}', request)) });
    const result = await run(["balance", "--output", "json"], started);
    expect(result.code).toBe(1);
    expect(message(result.stderr)).toBe(UNREADABLE);
  });
});

describe("deriv balance --follow", () => {
  test("[WSL-001] [WSL-002] [WSL-004] [ASES-004] preserves a quiet balance stream until a keepalive reports expiry", async () => {
    let closing = false;
    const ws = stubLifecycle(
      (request, socket) => {
        if ("balance" in request) socket.reply(withReqId(fixture("balance.json"), request));
        else socket.reply(closing ? serverClosing(undefined, `${OTP} ${STORED_TOKEN}`) : '{"ping":"pong"}');
      },
      { idleTimeoutMs: 30_000 },
    );
    const gateway = stubLifecycleGateway();
    try {
      const run = startCli(["balance", "--follow", "--output", "ndjson"], gateway.url, gateway.options);
      await ws.waitFor(() => expect(run.stdout()).toContain('"balance":10000.00'));
      const earlier = run.stdout();
      await ws.advance(300_000);
      expect(ws.socket().readyState).toBe(WebSocket.OPEN);
      expect(ws.socket().requests.slice(1)).toEqual(Array.from({ length: 15 }, () => '{"ping":1}'));
      closing = true;
      await ws.advance(20_000);
      expect(run.stderr()).toContain(LIFETIME_MESSAGE);
      expect(await run.done).toBe(1);
      expect(message(run.stderr())).toBe(LIFETIME_MESSAGE);
      for (const secret of [OTP, STORED_TOKEN, gateway.url]) expect(run.stderr()).not.toContain(secret);
      expect(run.stdout()).toBe(earlier);
      expect(lines(run.stdout())).toHaveLength(1);
      expect(gateway.otpRequests()).toHaveLength(1);
      expect(ws.sockets).toHaveLength(1);
      expect(run.interruptHandlers()).toBe(0);
    } finally {
      ws.restore();
    }
  });

  test("[ADAT-002] streams one NDJSON line per update in order", async () => {
    const started = await servers({ ws: balanceUpdates(["10000.00", "9990.50"]) });
    const cliRun = startCli(["balance", "--follow", "--output", "ndjson"], started.ws.url, options(started));
    await vi.waitFor(() => expect(lines(cliRun.stdout())).toHaveLength(2));
    cliRun.interrupt();
    expect(await cliRun.done).toBe(0);
    expect(sent(started)).toEqual({ balance: 1, subscribe: 1, req_id: 1 });
    const out = lines(cliRun.stdout());
    expect(out[0]).toMatch(/^\{"account_id":"DOT90000001","account_type":"demo",/);
    expect(out[0]).toContain('"balance":10000.00');
    expect(out[1]).toContain('"balance":9990.50');
  });

  test("[ADAT-002] writes one compact JSON line per update with --output json", async () => {
    const started = await servers({ ws: balanceUpdates(["10000.00", "9990.50"]) });
    const cliRun = startCli(["balance", "--follow", "--output", "json"], started.ws.url, options(started));
    await vi.waitFor(() => expect(lines(cliRun.stdout())).toHaveLength(2));
    cliRun.interrupt();
    expect(await cliRun.done).toBe(0);
    for (const line of lines(cliRun.stdout())) {
      expect(line).not.toContain("  ");
      expect(JSON.parse(line)).toMatchObject({ account_id: "DOT90000001" });
    }
  });

  test("[CLO-005] Balance in a short terminal shows the rows that fit and erases them before the next update", async () => {
    const started = await servers({ ws: balanceUpdates(["10000.00", "9990.50"]) });
    const cliRun = startCli(["balance", "--follow", "--output", "table"], started.ws.url, options(started, { isTTY: true, columns: 80, rows: 3 }));
    await vi.waitFor(() => expect(cliRun.stdout().split("\x1b[2F\x1b[0J")).toHaveLength(2));
    cliRun.interrupt();
    expect(await cliRun.done).toBe(0);
    const [first, second, last] = cliRun.stdout().split("\x1b[2F\x1b[0J");
    const more = "... 3 more rows. Make the window taller, or use --output json.";
    for (const update of [first, second]) expect(update).toBe(`account_id    DOT90000001\naccount_type  demo\n${more}`);
    expect(last).toContain("9990.50");
    expect(cliRun.stdout().endsWith("\n")).toBe(true);
  });

  test("[ADAT-002] Ctrl+C sends forget with the subscription ID, closes, exits 0 and leaves no handler", async () => {
    const started = await servers({ ws: balanceUpdates(["10000.00"]) });
    const cliRun = startCli(["balance", "--follow", "--output", "ndjson"], started.ws.url, options(started));
    await vi.waitFor(() => expect(cliRun.stdout()).not.toBe(""));
    cliRun.interrupt();
    expect(await cliRun.done).toBe(0);
    await vi.waitFor(() => expect(started.ws.closed).toBe(1));
    expect(sent(started, 1)).toEqual({ forget: "sub-1", req_id: 2 });
    expect(() => cliRun.interrupt()).toThrow("No interrupt handler is registered.");
  });

  test("[ADAT-002] a stream reply with no balance record exits 1", async () => {
    const started = await servers({ ws: (_request, socket) => socket.send('{"msg_type":"balance","subscription":{"id":"sub-1"},"req_id":1}') });
    const result = await run(["balance", "--follow", "--output", "json"], started);
    expect(result.code).toBe(1);
    expect(message(result.stderr)).toBe(UNREADABLE);
  });
});

describe("deriv portfolio", () => {
  test("[ADAT-003] lists the open contracts in order with the account", async () => {
    const started = await servers();
    const result = await run(["portfolio", "--output", "json"], started);
    expect(result.code).toBe(0);
    expect(sent(started)).toEqual({ portfolio: 1, req_id: 1 });
    const records = JSON.parse(result.stdout) as Record<string, unknown>[];
    expect(records.map((record) => record.contract_type)).toEqual(["CALL", "PUT"]);
    for (const record of records) expect(Object.keys(record).slice(0, 2)).toEqual(["account_id", "account_type"]);
    expect(result.stdout).toContain('"buy_price": 10.50');
  });

  test("[ADAT-003] An open contract", async () => {
    const reply = '{"msg_type":"portfolio","portfolio":{"contracts":[{"contract_id":281003281608,"contract_type":"CALL","buy_price":1.00}]}}';
    const started = await servers({ ws: (request, socket) => socket.send(withReqId(reply, request)) });
    const result = await run(["portfolio", "--output", "json"], started);
    expect(result.code).toBe(0);
    const records = JSON.parse(result.stdout) as Record<string, unknown>[];
    expect(records).toHaveLength(1);
    expect(records.every(startsWithDemoAccount)).toBe(true);
    expect(records.map((record) => record.contract_id)).toContain(281003281608);
  });

  test.each([
    ["table", "", "No results.\n"],
    ["json", "[]\n", ""],
    ["ndjson", "", ""],
  ])("[ADAT-003] renders no open contracts in %s", async (format, stdout, stderr) => {
    const { options } = stubAccountConnection(async () => ({ portfolio: { contracts: [] } }));
    const result = await cli(["portfolio", "--output", format], "ws://127.0.0.1:1", options);
    expect(result).toEqual({ code: 0, stdout, stderr });
  });
});

test.each([
  ["statement", "statement"],
  ["profit-table", "profit_table"],
] as const)("[CLO-003] renders no rows from %s in each format", async (command, resultKey) => {
  const { options } = stubAccountConnection(async () => ({ [resultKey]: { transactions: [] } }));
  for (const [format, stdout, stderr] of [
    ["json", "[]\n", ""],
    ["ndjson", "", ""],
    ["table", "", "No results.\n"],
  ] as const) {
    expect(await cli([command, "--output", format], "ws://127.0.0.1:1", options), format).toEqual({ code: 0, stdout, stderr });
  }
});

describe("deriv statement", () => {
  test("[ADAT-004] sends the default request", async () => {
    const started = await servers();
    const result = await run(["statement", "--output", "json"], started);
    expect(result.code).toBe(0);
    expect(started.ws.requests).toEqual(['{"statement":1,"description":1,"limit":100,"req_id":1}']);
  });

  test("[ADAT-004] Transactions as JSON", async () => {
    const reply =
      '{"msg_type":"statement","statement":{"count":2,"transactions":[{"transaction_id":1,"action_type":"buy","amount":-1.00},{"transaction_id":2,"action_type":"sell","amount":1.50}]}}';
    const started = await servers({ ws: (request, socket) => socket.send(withReqId(reply, request)) });
    const result = await run(["statement", "--output", "json"], started);
    expect(result.code).toBe(0);
    const records = JSON.parse(result.stdout) as Record<string, unknown>[];
    expect(records.map((record) => record.transaction_id)).toEqual([1, 2]);
    expect(records.every(startsWithDemoAccount)).toBe(true);
  });

  test("[ADAT-004] sends every option, with the dates as UTC epoch seconds", async () => {
    const started = await servers();
    const argv = ["statement", "--limit", "10", "--offset", "20", "--from", "2026-11-01", "--to", "2026-11-05", "--action", "buy"];
    const result = await run([...argv, "--output", "json"], started);
    expect(result.code).toBe(0);
    expect(sent(started)).toEqual({
      statement: 1,
      description: 1,
      limit: 10,
      offset: 20,
      date_from: 1793491200,
      date_to: 1793923199,
      action_type: "buy",
      req_id: 1,
    });
  });

  test("[ADAT-004] amounts keep their digits in every format", async () => {
    const started = await servers();
    for (const format of ["table", "json", "ndjson"]) {
      const result = await run(["statement", "--output", format], started);
      expect(result.code, format).toBe(0);
      expect(result.stdout, format).toContain("-10.50");
      expect(result.stdout, format).toContain("9989.50");
    }
    const ndjson = await run(["statement", "--output", "ndjson"], started);
    expect(ndjson.stdout).toMatch(/^\{"account_id":"DOT90000001","account_type":"demo",/);
  });
});

describe("deriv profit-table", () => {
  test("[ADAT-005] sends the default request with sort DESC", async () => {
    const started = await servers();
    const result = await run(["profit-table", "--output", "json"], started);
    expect(result.code).toBe(0);
    expect(started.ws.requests).toEqual(['{"profit_table":1,"description":1,"limit":50,"sort":"DESC","req_id":1}']);
  });

  test("[ADAT-005] Closed contracts as JSON", async () => {
    const reply =
      '{"msg_type":"profit_table","profit_table":{"count":2,"transactions":[{"contract_id":11,"buy_price":1.00,"sell_price":1.50},{"contract_id":12,"buy_price":1.00,"sell_price":0}]}}';
    const started = await servers({ ws: (request, socket) => socket.send(withReqId(reply, request)) });
    const result = await run(["profit-table", "--output", "json"], started);
    expect(result.code).toBe(0);
    const records = JSON.parse(result.stdout) as Record<string, unknown>[];
    expect(records.map((record) => record.contract_id)).toEqual([11, 12]);
    expect(records.every(startsWithDemoAccount)).toBe(true);
  });

  test("[ADAT-005] sends ASC and the dates", async () => {
    const started = await servers();
    await run(["profit-table", "--sort", "asc", "--from", "2026-11-01", "--to", "2026-11-01", "--output", "json"], started);
    expect(sent(started)).toMatchObject({ sort: "ASC", date_from: 1793491200, date_to: 1793577599 });
  });

  test("[ADAT-005] the sell price keeps its digits", async () => {
    const started = await servers();
    const result = await run(["profit-table", "--output", "json"], started);
    expect(result.stdout).toContain('"sell_price": 19.50');
    expect(JSON.parse(result.stdout)).toEqual([expect.objectContaining({ account_id: "DOT90000001", account_type: "demo" })]);
  });
});

describe("option values", () => {
  test("[ADAT-006] an invalid value exits 2 without repeating it, reading no credential and contacting no server", async () => {
    const started = await servers();
    const cases: [string[], string][] = [
      [["statement", "--limit", "ten"], "Invalid value for --limit <n>."],
      [["profit-table", "--limit", "0"], "Invalid value for --limit <n>."],
      [["statement", "--offset", "-1"], "Invalid value for --offset <n>."],
      [["profit-table", "--from", "2026-02-30"], "Invalid value for --from <date>."],
      [["statement", "--to", "2026-13-01"], "Invalid value for --to <date>."],
      [["statement", "--from", "2026-11-05", "--to", "2026-11-01"], "--from must be on or before --to."],
      [["statement", "--action", "transfer"], "Invalid value for --action <type>."],
      [["profit-table", "--sort", "up"], "Invalid value for --sort <order>."],
    ];
    for (const [argv, start] of cases) {
      const result = await run([...argv, "--output", "json"], started);
      const name = argv.join(" ");
      expect(result.code, name).toBe(2);
      expect(message(result.stderr).startsWith(start), result.stderr).toBe(true);
      const value = argv.at(-1) ?? "";
      if (value.length > 1 && !start.startsWith("--from")) expect(result.stderr, name).not.toContain(value);
    }
    expect(started.keychain.calls).toEqual([]);
    expect(started.gateway.requests).toHaveLength(0);
    expect(started.ws.connections).toBe(0);
  });

  test("[ADAT-006] the hints name yyyy-mm-dd and the allowed actions", async () => {
    const started = await servers();
    const date = await run(["profit-table", "--from", "2026-02-30", "--output", "json"], started);
    expect(message(date.stderr)).toContain("yyyy-mm-dd");
    const action = await run(["statement", "--action", "transfer", "--output", "json"], started);
    for (const name of ["buy", "sell", "deposit", "withdrawal"]) expect(message(action.stderr)).toContain(name);
  });
  test("[ADAT-006] an --offset above 9007199254740991 exits 2 and contacts no server", async () => {
    const started = await servers();
    for (const argv of [
      ["statement", "--offset", "9007199254740992"],
      ["profit-table", "--offset", "99999999999999999999"],
    ]) {
      const result = await run([...argv, "--output", "json"], started);
      const name = argv.join(" ");
      expect(result.code, name).toBe(2);
      expect(message(result.stderr), name).toBe("Invalid value for --offset <n>. Enter a whole number no larger than 9007199254740991.");
    }
    expect(started.gateway.requests).toHaveLength(0);
    expect(started.ws.connections).toBe(0);
    expect(started.ws.requests).toEqual([]);
  });

  test("[ADAT-006] an --offset of 9007199254740991 is sent as is", async () => {
    const started = await servers();
    const result = await run(["statement", "--limit", "999", "--offset", "9007199254740991", "--output", "json"], started);
    expect(result.code).toBe(0);
    expect(started.ws.requests).toEqual(['{"statement":1,"description":1,"limit":999,"offset":9007199254740991,"req_id":1}']);
  });

  test("[ADAT-006] a --limit above the API's maximum exits 2 naming the range, and contacts no server", async () => {
    const started = await servers();
    const cases: [string[], number][] = [
      [["statement", "--limit", "1000"], 999],
      [["statement", "--limit", "99999999999999999999"], 999],
      [["profit-table", "--limit", "501"], 500],
      [["profit-table", "--limit", "9007199254740992"], 500],
    ];
    for (const [argv, max] of cases) {
      const result = await run([...argv, "--output", "json"], started);
      const name = argv.join(" ");
      expect(result.code, name).toBe(2);
      expect(message(result.stderr), name).toBe(`Invalid value for --limit <n>. Enter a whole number from 1 to ${max}.`);
    }
    expect(started.keychain.calls).toEqual([]);
    expect(started.gateway.requests).toHaveLength(0);
    expect(started.ws.connections).toBe(0);
    expect(started.ws.requests).toEqual([]);
  });

  test("[ADAT-006] a --limit at the API's maximum is sent as is", async () => {
    const started = await servers();
    expect((await run(["statement", "--limit", "999", "--output", "json"], started)).code).toBe(0);
    expect((await run(["profit-table", "--limit", "500", "--output", "json"], started)).code).toBe(0);
    expect(started.ws.requests).toEqual([
      '{"statement":1,"description":1,"limit":999,"req_id":1}',
      '{"profit_table":1,"description":1,"limit":500,"sort":"DESC","req_id":1}',
    ]);
  });

  test("[ADAT-006] the --limit help names the range", async () => {
    const started = await servers();
    for (const [command, max] of [
      ["statement", 999],
      ["profit-table", 500],
    ] as const) {
      const help = JSON.parse((await run([command, "--help", "--output", "json"], started)).stdout) as {
        options: { flags: string; description: string }[];
      };
      expect(help.options.find((option) => option.flags.startsWith("--limit"))?.description, command).toContain(`from 1 to ${max}`);
    }
  });
});

describe("a real account is named", () => {
  const saveReal = (started: AccountServers) =>
    writeFileSync(join(started.configDir, "config.staging.json"), JSON.stringify({ default_account: "ROT90000002" }));

  test("[ACCT-008] each of the four commands writes the banner once for a real account in a terminal", async () => {
    const started = await servers();
    saveReal(started);
    for (const command of ["balance", "portfolio", "statement", "profit-table"]) {
      const result = await run([command, "--output", "table"], started, { auth: { terminal: { stdin: false, stderr: true } } });
      expect(result.code, command).toBe(0);
      expect(result.stderr, command).toBe("Using REAL account ROT90000002: real money.\n");
    }
  });

  test("[ACCT-008] writes no banner when stderr isn't a terminal", async () => {
    const started = await servers();
    saveReal(started);
    const result = await run(["balance", "--output", "json"], started);
    expect(result.stderr).toBe("");
    expect(JSON.parse(result.stdout)).toMatchObject({ account_id: "ROT90000002", account_type: "real" });
  });

  test("[ACCT-008] writes no banner for a demo account chosen with --account", async () => {
    const started = await servers();
    saveReal(started);
    const result = await run(["balance", "--account", "DOT90000001", "--output", "json"], started, {
      auth: { terminal: { stdin: false, stderr: true } },
    });
    expect(result.stderr).toBe("");
    expect(JSON.parse(result.stdout)).toMatchObject({ account_type: "demo" });
  });

  test("[ACCT-008] every record of the four commands starts with account_id and account_type", async () => {
    const started = await servers();
    for (const command of ["balance", "portfolio", "statement", "profit-table"]) {
      const result = await run([command, "--account", "ROT90000002", "--output", "ndjson"], started);
      expect(result.code, command).toBe(0);
      const records = lines(result.stdout);
      expect(records.length, command).toBeGreaterThan(0);
      for (const line of records) expect(line, command).toMatch(/^\{"account_id":"ROT90000002","account_type":"real",/);
    }
  });
});

describe("secrets in account data replies", () => {
  const FIELDS: Record<string, string> = { balance: "currency", portfolio: "currency", statement: "longcode", profit_table: "underlying_symbol" };
  const ONE_SHOTS = [["balance"], ["portfolio"], ["statement"], ["profit-table"]];

  function leaking(value: () => string, base: StubHandler = fixtureReplies): StubHandler {
    return injecting(base, FIELDS, value);
  }

  test.each(LEAK_CASES)("[CRED-006] [ASES-005] no one-shot command prints a record holding %s", async (_label, leak) => {
    for (const format of FORMATS) {
      let origin = "";
      const started = await servers({ ws: leaking(() => leak.text(origin)), ...(leak.otpUrl && { otpUrl: leak.otpUrl }) });
      origin = new URL(started.ws.url).origin.replace(/^http/, "ws");
      for (const argv of ONE_SHOTS) {
        const result = await run([...argv, "--output", format], started);
        expect(result.code, `${argv} ${format}`).toBe(1);
        expect(result.stdout, `${argv} ${format}`).toBe("");
        expect(result.stderr, `${argv} ${format}`).toContain(HOLDS_SECRET);
        expect(result.stderr, `${argv} ${format}`).not.toContain(leak.text(origin));
      }
      await closeAccountServers();
    }
  });

  test.each(FORMATS)("[CRED-006] [ASES-005] no one-shot command fails on a record with a stray percent sign in --output %s", async (format) => {
    for (const clean of CLEAN_TEXTS) {
      const started = await servers({ ws: leaking(() => clean) });
      for (const argv of ONE_SHOTS) {
        const result = await run([...argv, "--output", format], started);
        expect(result.code, `${argv} ${clean}`).toBe(0);
        expect(result.stdout, `${argv} ${clean}`).toContain(asPrinted(clean, format));
      }
      await closeAccountServers();
    }
  });

  test.each(LEAK_CASES)("[CRED-006] [ASES-005] balance --follow keeps the clean updates and drops the update holding %s", async (_label, leak) => {
    for (const format of FORMATS) {
      let origin = "";
      const dirty = leaking(() => leak.text(origin));
      const ws: StubHandler = (request, socket, text) => {
        fixtureReplies(request, socket, text);
        if ("balance" in request && request.subscribe === 1) {
          injecting(fixtureReplies, FIELDS, () => CLEAN_TEXT)(request, socket, text);
          dirty(request, socket, text);
        }
      };
      const started = await servers({ ws, ...(leak.otpUrl && { otpUrl: leak.otpUrl }) });
      origin = new URL(started.ws.url).origin.replace(/^http/, "ws");
      const result = await run(["balance", "--follow", "--output", format], started);
      expect(result.code, format).toBe(1);
      expect(result.stdout, format).toContain("10000.00");
      expect(result.stdout, format).toContain(CLEAN_TEXT);
      expect(result.stdout, format).not.toContain(leak.text(origin));
      expect(result.stderr, format).toContain(HOLDS_SECRET);
      expect(result.stderr, format).not.toContain(leak.text(origin));
      await closeAccountServers();
    }
  });

  test("[ASES-005] a session API error whose code holds the token or the OTP exits 1 with the secret message", async () => {
    for (const code of [STORED_TOKEN, "tok%2DSECRET%2D1", OTP, "otp%2DSECRET%2D4"]) {
      for (const format of FORMATS) {
        const started = await servers({
          ws: (request, socket) => socket.send(JSON.stringify({ error: { code, message: "bad" }, req_id: request.req_id })),
        });
        const result = await run(["balance", "--output", format], started);
        expect(result.code, `${code} ${format}`).toBe(1);
        expect(result.stdout, `${code} ${format}`).toBe("");
        expect(result.stderr, `${code} ${format}`).toContain(HOLDS_SECRET);
        expect(result.stderr, `${code} ${format}`).not.toContain(code);
        await closeAccountServers();
      }
    }
  });

  test("[ASES-005] a clean code stays on a session API error whose message holds a percent-encoded OTP", async () => {
    const started = await servers({
      ws: (request, socket) =>
        socket.send(JSON.stringify({ error: { code: "InvalidOTP", message: "bad otp%2DSECRET%2D4" }, req_id: request.req_id })),
    });
    const result = await run(["balance", "--output", "json"], started);
    expect(result.code).toBe(1);
    expect(JSON.parse(result.stderr).error).toMatchObject({ apiCode: "InvalidOTP", message: "The Deriv API returned an error." });
  });
});
