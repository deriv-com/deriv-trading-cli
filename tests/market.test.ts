import { afterEach, describe, expect, test, vi } from "vitest";
import * as publicApi from "../src/public-api.js";
import { cli, startCli } from "./support/cli.js";
import { LIFETIME_MESSAGE, serverClosing, stubLifecycle } from "./support/ws-lifecycle.js";
import { replyWith, startStub, type StubHandler, type WsStub } from "./support/ws-stub.js";

let stub: WsStub | undefined;

async function serve(handler: StubHandler): Promise<WsStub> {
  stub = await startStub(handler);
  return stub;
}

afterEach(async () => {
  await stub?.close();
  stub = undefined;
});

function requestOf(server: WsStub, index = 0): unknown {
  return JSON.parse(server.requests[index] ?? "null");
}

function tickReply(quote: string, epoch: number): string {
  return `{"echo_req":{"ticks":"R_100","subscribe":1},"msg_type":"tick","req_id":1,"subscription":{"id":"sub-1"},"tick":{"epoch":${epoch},"quote":${quote},"symbol":"R_100"}}`;
}

/** Replies to a ticks subscription with the given quotes, one at a time, and to nothing else. */
function streamTicks(quotes: string[]): StubHandler {
  return (request, socket) => {
    if (request.ticks === undefined) return;
    quotes.forEach((quote, index) => setTimeout(() => socket.send(tickReply(quote, 1793619442 + index)), index * 5));
  };
}

const lines = (text: string) => text.trimEnd().split("\n");

describe("deriv market", () => {
  test("[MKT-001] help lists the five subcommands", async () => {
    const result = await cli(["market", "--help", "--output", "json"], "ws://127.0.0.1:1");
    expect(result.code).toBe(0);
    const names = (JSON.parse(result.stdout) as { commands: { name: string }[] }).commands.map(({ name }) => name.split(" ")[0]);
    expect(names).toEqual(expect.arrayContaining(["symbols", "ticks", "history", "times", "contracts"]));
  });

  test("[MKT-001] a missing symbol is a usage error with no connection", async () => {
    const server = await serve(() => {});
    const result = await cli(["market", "ticks", "--output", "table"], server.url);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("symbol");
    expect(server.connections).toBe(0);
  });

  test("[MKT-001] an unknown subcommand is a usage error with no connection", async () => {
    const server = await serve(() => {});
    const result = await cli(["market", "nosuch", "--output", "table"], server.url);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("Unknown command.");
    expect(result.stderr).not.toContain("nosuch");
    expect(server.connections).toBe(0);
  });

  test("[MKT-001] an extra argument or a missing subcommand is a usage error with no connection", async () => {
    const server = await serve(() => {});
    for (const argv of [["market", "symbols", "extra"], ["market"]]) {
      const result = await cli([...argv, "--output", "table"], server.url);
      expect(result.code).toBe(2);
      expect(result.stdout).toBe("");
    }
    expect(server.connections).toBe(0);
  });
});

describe("deriv market symbols", () => {
  test("[MKT-002] sends active_symbols brief and writes one JSON record per symbol", async () => {
    const server = await serve(replyWith("active-symbols.json"));
    const result = await cli(["market", "symbols", "--output", "json"], server.url);
    expect(result.code).toBe(0);
    expect(requestOf(server)).toEqual({ active_symbols: "brief", req_id: 1 });
    const records = JSON.parse(result.stdout) as { underlying_symbol: string }[];
    expect(records.map((record) => record.underlying_symbol)).toEqual(["R_100", "frxEURUSD"]);
    expect(result.stdout).toContain("0.00001");
  });

  test("[MKT-002] writes a table with a header line and one line per symbol", async () => {
    const server = await serve(replyWith("active-symbols.json"));
    const result = await cli(["market", "symbols", "--output", "table"], server.url);
    expect(result.code).toBe(0);
    const [header, ...rows] = lines(result.stdout);
    expect(header).toContain("underlying_symbol");
    expect(rows).toHaveLength(2);
  });
});

describe("deriv market ticks", () => {
  test("[WSL-001] [WSL-002] [WSL-004] [PAPI-003] keeps a quiet tick stream alive and preserves its tick on expiry", async () => {
    const ws = stubLifecycle(
      (request, socket) => {
        if ("ticks" in request) socket.reply(tickReply("1234.50", 1793619442));
        else socket.reply('{"ping":"pong"}');
      },
      { idleTimeoutMs: 30_000 },
    );
    try {
      const run = startCli(["market", "ticks", "R_100", "--follow", "--output", "ndjson"], "wss://example.test");
      await ws.waitFor(() => expect(run.stdout()).toContain('"quote":1234.50'));
      const earlier = run.stdout();
      await ws.advance(300_000);
      expect(ws.socket().readyState).toBe(WebSocket.OPEN);
      expect(ws.socket().requests.slice(1)).toEqual(Array.from({ length: 15 }, () => '{"ping":1}'));
      ws.socket().reply(serverClosing(1));
      expect(await run.done).toBe(1);
      expect(JSON.parse(run.stderr())).toMatchObject({ error: { message: LIFETIME_MESSAGE, exitCode: 1 } });
      expect(run.stdout()).toBe(earlier);
      expect(lines(run.stdout())).toHaveLength(1);
      expect(ws.sockets).toHaveLength(1);
      expect(run.interruptHandlers()).toBe(0);
    } finally {
      ws.restore();
    }
  });

  test("[MKT-003] sends ticks with no subscribe and writes the latest tick as one record", async () => {
    const server = await serve(replyWith("tick.json"));
    const result = await cli(["market", "ticks", "R_100", "--output", "json"], server.url);
    expect(result.code).toBe(0);
    expect(requestOf(server)).toEqual({ ticks: "R_100", req_id: 1 });
    expect(result.stdout).toContain('"quote": 1234.50');
    expect(JSON.parse(result.stdout)).toMatchObject({ symbol: "R_100" });
  });

  test("[MKT-004] streams one NDJSON line per tick in order", async () => {
    const server = await serve(streamTicks(["1234.50", "1234.60", "1234.70"]));
    const run = startCli(["market", "ticks", "R_100", "--follow", "--output", "ndjson"], server.url);
    await vi.waitFor(() => expect(lines(run.stdout())).toHaveLength(3));
    run.interrupt();
    expect(await run.done).toBe(0);
    expect(requestOf(server)).toEqual({ ticks: "R_100", subscribe: 1, req_id: 1 });
    const out = lines(run.stdout());
    expect(out.map((line) => (JSON.parse(line) as { epoch: number }).epoch)).toEqual([1793619442, 1793619443, 1793619444]);
    expect(out[0]).toContain('"quote":1234.50');
  });

  test("[MKT-004] streams one compact JSON line per tick with --output json", async () => {
    const server = await serve(streamTicks(["1234.50", "1234.60", "1234.70"]));
    const run = startCli(["market", "ticks", "R_100", "--follow", "--output", "json"], server.url);
    await vi.waitFor(() => expect(lines(run.stdout())).toHaveLength(3));
    run.interrupt();
    expect(await run.done).toBe(0);
    for (const line of lines(run.stdout())) {
      expect(line).not.toContain("  ");
      expect(JSON.parse(line)).toMatchObject({ symbol: "R_100" });
    }
  });

  test("[MKT-004] Ctrl+C sends forget with the subscription ID, closes and exits 0", async () => {
    const server = await serve(streamTicks(["1234.50"]));
    const run = startCli(["market", "ticks", "R_100", "--follow", "--output", "ndjson"], server.url);
    await vi.waitFor(() => expect(run.stdout()).not.toBe(""));
    run.interrupt();
    expect(await run.done).toBe(0);
    await vi.waitFor(() => expect(server.closed).toBe(1));
    expect(requestOf(server, 1)).toEqual({ forget: "sub-1", req_id: 2 });
  });

  test("[MKT-004] Ctrl+C before the subscription ID is known closes and exits 0", async () => {
    const server = await serve(() => {});
    const run = startCli(["market", "ticks", "R_100", "--follow", "--output", "ndjson"], server.url);
    await vi.waitFor(() => expect(server.requests).toHaveLength(1));
    run.interrupt();
    expect(await run.done).toBe(0);
    await vi.waitFor(() => expect(server.closed).toBe(1));
    expect(server.requests).toHaveLength(1);
  });

  test("[MKT-004] a stream reply with no tick fails with exit 1 and closes the connection", async () => {
    const server = await serve((request, socket) => {
      if (request.ticks !== undefined) socket.send('{"msg_type":"tick","req_id":1}');
    });
    const run = startCli(["market", "ticks", "R_100", "--follow", "--output", "json"], server.url);
    expect(await run.done).toBe(1);
    expect(run.stdout()).toBe("");
    expect(run.stderr()).toContain('"error"');
    expect(run.stderr()).toContain("can't read");
    await vi.waitFor(() => expect(server.closed).toBe(1));
  });

  test("[MKT-004] redraws the tick record in place in a terminal", async () => {
    const server = await serve(streamTicks(["1234.50", "1234.60"]));
    const run = startCli(["market", "ticks", "R_100", "--follow", "--output", "table"], server.url, { isTTY: true });
    await vi.waitFor(() => expect(run.stdout()).toContain("1234.60"));
    run.interrupt();
    expect(await run.done).toBe(0);
    const [first, second] = run.stdout().split("\x1b[");
    expect(first).toContain("1234.50");
    expect(second).toBeDefined();
    expect(run.stdout().indexOf("\x1b[")).toBeLessThan(run.stdout().indexOf("1234.60"));
  });

  test("[CLO-005] Ctrl+C ends a cut tick table with the whole table and a line break", async () => {
    const server = await serve(streamTicks(["1234.50"]));
    const run = startCli(["market", "ticks", "R_100", "--follow", "--output", "table"], server.url, { isTTY: true, columns: 80, rows: 3 });
    await vi.waitFor(() => expect(run.stdout()).toContain("... 1 more row."));
    run.interrupt();
    expect(await run.done).toBe(0);
    const [, last] = run.stdout().split("\x1b[2F\x1b[0J");
    expect(last).toContain("symbol");
    expect(run.stdout().endsWith("\n")).toBe(true);
  });

  test("[MKT-004] appends each tick record when stdout is not a terminal", async () => {
    const server = await serve(streamTicks(["1234.50", "1234.60"]));
    const run = startCli(["market", "ticks", "R_100", "--follow", "--output", "table"], server.url);
    await vi.waitFor(() => expect(run.stdout()).toContain("1234.60"));
    run.interrupt();
    expect(await run.done).toBe(0);
    expect(run.stdout()).not.toContain("\x1b[");
    expect(run.stdout()).toContain("1234.50");
  });
});

describe("deriv market history", () => {
  test.each([
    ["ticks", { history: { prices: [], times: [] } }],
    ["candles", { candles: [] }],
  ] satisfies [string, publicApi.Reply][])("[CLO-003] market history table shows no rows for %s", async (style, body) => {
    const request = vi.spyOn(publicApi, "request").mockResolvedValue(body);
    try {
      const result = await cli(["market", "history", "R_100", "--style", style, "--output", "table"], "ws://127.0.0.1:1");
      expect(request).toHaveBeenCalledTimes(1);
      expect(result).toEqual({ code: 0, stdout: "", stderr: "No results.\n" });
    } finally {
      request.mockRestore();
    }
  });

  test("[MKT-005] sends the default request and writes one epoch/quote record per tick", async () => {
    const server = await serve(replyWith("ticks-history.json"));
    const result = await cli(["market", "history", "R_100", "--output", "json"], server.url);
    expect(result.code).toBe(0);
    expect(requestOf(server)).toEqual({ ticks_history: "R_100", end: "latest", count: 100, style: "ticks", req_id: 1 });
    expect(JSON.parse(result.stdout)).toEqual([
      { epoch: 1793619438, quote: 8428.84 },
      { epoch: 1793619440, quote: 8427.1 },
      { epoch: 1793619442, quote: 8423 },
    ]);
    expect(result.stdout).toContain("8427.10");
    expect(result.stdout).toContain("8423.00");
  });

  test("[MKT-005] sends a candles request and writes one record per candle", async () => {
    const server = await serve(replyWith("candles.json"));
    const argv = ["market", "history", "R_100", "--style", "candles", "--granularity", "60", "--count", "10"];
    const result = await cli([...argv, "--output", "json"], server.url);
    expect(result.code).toBe(0);
    expect(requestOf(server)).toEqual({
      ticks_history: "R_100",
      end: "latest",
      count: 10,
      style: "candles",
      granularity: 60,
      req_id: 1,
    });
    const candles = JSON.parse(result.stdout) as Record<string, number>[];
    expect(candles).toHaveLength(2);
    for (const candle of candles) expect(Object.keys(candle).sort()).toEqual(["close", "epoch", "high", "low", "open"]);
    expect(result.stdout).toContain("8419.20");
  });

  test("[MKT-005] rejects a granularity outside the list and names the allowed values", async () => {
    const server = await serve(() => {});
    const result = await cli(["market", "history", "R_100", "--style", "candles", "--granularity", "61", "--output", "table"], server.url);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("60");
    expect(result.stderr).toContain("86400");
    expect(server.connections).toBe(0);
  });

  test("[MKT-005] rejects --granularity with ticks", async () => {
    const server = await serve(() => {});
    const result = await cli(["market", "history", "R_100", "--granularity", "60", "--output", "table"], server.url);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("--granularity");
    expect(result.stderr).toContain("--style candles");
    expect(server.connections).toBe(0);
  });

  test("[MKT-005] rejects a count or style that is not valid", async () => {
    const server = await serve(() => {});
    for (const option of [
      ["--count", "0"],
      ["--count", "1.5"],
      ["--style", "bars"],
    ]) {
      const result = await cli(["market", "history", "R_100", ...option, "--output", "table"], server.url);
      expect(result.code).toBe(2);
      expect(result.stderr).toContain(option[0]);
    }
    expect(server.connections).toBe(0);
  });
});

describe("deriv market times", () => {
  test("[MKT-006] sends today by default and writes one record per symbol", async () => {
    const server = await serve(replyWith("trading-times.json"));
    const result = await cli(["market", "times", "--output", "json"], server.url);
    expect(result.code).toBe(0);
    expect(requestOf(server)).toEqual({ trading_times: "today", req_id: 1 });
    expect(JSON.parse(result.stdout)).toEqual([
      {
        market: "Forex",
        submarket: "Major Pairs",
        underlying_symbol: "frxEURUSD",
        name: "EUR/USD",
        open: ["00:00:00"],
        close: ["23:59:59"],
        settlement: "23:59:59",
        trading_days: ["Mon", "Tue", "Wed", "Thu", "Fri"],
        events: [
          { dates: "Fridays", descrip: "Closes early (at 20:55)" },
          { dates: "2026-12-25", descrip: "Christmas Day" },
        ],
      },
      {
        market: "Derived",
        submarket: "Continuous Indices",
        underlying_symbol: "R_100",
        name: "Volatility 100 Index",
        open: ["00:00:00"],
        close: ["23:59:59"],
        settlement: "23:59:59",
        trading_days: ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"],
        events: [],
      },
    ]);
  });

  test("[MKT-006] sends the given date", async () => {
    const server = await serve(replyWith("trading-times.json"));
    expect((await cli(["market", "times", "--date", "2026-11-02"], server.url)).code).toBe(0);
    expect(requestOf(server)).toEqual({ trading_times: "2026-11-02", req_id: 1 });
  });

  test("[MKT-006] rejects a date that is neither today nor yyyy-mm-dd", async () => {
    const server = await serve(() => {});
    const result = await cli(["market", "times", "--date", "tomorrow", "--output", "table"], server.url);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("--date");
    expect(server.connections).toBe(0);
  });

  test.each(["2026-02-30", "2026-13-01", "2026-02-29", "2026-04-31", "2026-00-10", "2026-01-00", "1900-02-29", "2100-02-29", "2026/02/30"])(
    "[MKT-006] rejects the nonexistent calendar date %s without a connection",
    async (date) => {
      const server = await serve(() => {});
      const result = await cli(["market", "times", "--date", date, "--output", "table"], server.url);
      expect(result.code).toBe(2);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain("Invalid value for --date <date>. Enter today or a date as yyyy-mm-dd.");
      expect(server.connections).toBe(0);
    },
  );

  test.each(["today", "2026-02-28", "2024-02-29", "2000-02-29"])("[MKT-006] sends the real date %s", async (date) => {
    const server = await serve(replyWith("trading-times.json"));
    expect((await cli(["market", "times", "--date", date], server.url)).code).toBe(0);
    expect(requestOf(server)).toEqual({ trading_times: date, req_id: 1 });
  });
});

describe("deriv market contracts", () => {
  test("[MKT-007] writes one record per available contract", async () => {
    const server = await serve(replyWith("contracts-for.json"));
    const result = await cli(["market", "contracts", "R_100", "--output", "json"], server.url);
    expect(result.code).toBe(0);
    expect(requestOf(server)).toEqual({ contracts_for: "R_100", req_id: 1 });
    const records = JSON.parse(result.stdout) as Record<string, string>[];
    expect(records.map(({ contract_type, contract_category }) => [contract_type, contract_category])).toEqual([
      ["CALL", "callput"],
      ["PUT", "callput"],
    ]);
  });
});

test("[CEN-003] no command has an option that names an environment, host, URL, endpoint or client ID", async () => {
  const commands = [
    [],
    ["market"],
    ...["symbols", "ticks", "history", "times", "contracts"].map((name) => ["market", name]),
    ["quote"],
    ["auth"],
    ...["login", "status", "logout"].map((name) => ["auth", name]),
    ["accounts"],
    ...["list", "create", "use", "reset-demo"].map((name) => ["accounts", name]),
    ["balance"],
    ["portfolio"],
    ["statement"],
    ["profit-table"],
  ];
  for (const command of commands) {
    const result = await cli([...command, "--help", "--output", "json"], "ws://127.0.0.1:1");
    expect(result.code, command.join(" ")).toBe(0);
    const help = JSON.parse(result.stdout) as { name: string; options: { flags: string }[] };
    expect(help.name).toBe(command.at(-1) ?? "deriv");
    for (const { flags } of help.options) expect(flags.toLowerCase()).not.toMatch(/env|host|url|endpoint|client/);
  }
});
