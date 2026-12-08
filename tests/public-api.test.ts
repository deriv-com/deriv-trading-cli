import { afterEach, describe, expect, test, vi } from "vitest";
import { API_HOST } from "../src/build-env.js";
import {
  apiErrorFrom,
  connect,
  decodeJsonEscapes,
  decodePercent,
  defaultApiContext,
  holdsSecret,
  HIDDEN_API_ERROR,
  holdsSessionUrl,
  NotSentError,
  PUBLIC_WS_PATH,
  PUBLIC_WS_URL,
  type ApiContext,
  type Reply,
} from "../src/public-api.js";
import { cli, startCli } from "./support/cli.js";
import { trackTimers } from "./support/timers.js";
import { HOUR_MS, LIFETIME_MESSAGE, serverClosing, stubLifecycle } from "./support/ws-lifecycle.js";
import { fixture, replyWith, startStalledServer, startStub, withReqId, type StubHandler, type WsStub } from "./support/ws-stub.js";

let stub: WsStub | undefined;

async function serve(handler: StubHandler): Promise<WsStub> {
  stub = await startStub(handler);
  return stub;
}

afterEach(async () => {
  await stub?.close();
  stub = undefined;
});

describe("public WebSocket", () => {
  test("[PAPI-001] connects to the public path with no token and closes after one request", async () => {
    const server = await serve(replyWith("active-symbols.json"));
    const result = await cli(["market", "symbols", "--output", "json"], server.url);
    expect(result.code).toBe(0);
    expect(server.paths).toEqual([PUBLIC_WS_PATH]);
    expect(server.headers[0]).not.toHaveProperty("authorization");
    expect(server.connections).toBe(1);
    expect(server.requests).toHaveLength(1);
    expect(JSON.parse(server.requests[0] ?? "{}")).not.toHaveProperty("authorize");
    await vi.waitFor(() => expect(server.closed).toBe(1));
  });

  test("[PAPI-001] opens one connection and sends one request for deriv market times", async () => {
    const server = await serve(replyWith("trading-times.json"));
    expect((await cli(["market", "times"], server.url)).code).toBe(0);
    expect(server.connections).toBe(1);
    expect(server.requests).toHaveLength(1);
    await vi.waitFor(() => expect(server.closed).toBe(1));
  });

  test("[PAPI-001] uses the gateway the build fixed", () => {
    expect(PUBLIC_WS_PATH).toBe("/trading/v1/options/ws/public");
    expect(PUBLIC_WS_URL).toBe(`wss://${API_HOST}/trading/v1/options/ws/public`);
    expect(defaultApiContext.publicWsUrl).toBe(PUBLIC_WS_URL);
  });
});

describe("API errors", () => {
  test("[PAPI-003] writes the API's message and code as text and exits 1", async () => {
    const server = await serve(replyWith("error-invalid-symbol.json"));
    const result = await cli(["market", "contracts", "R_999", "--output", "table"], server.url);
    expect(result).toEqual({ code: 1, stdout: "", stderr: "Error: Symbol R_999 invalid. (InvalidSymbol)\n" });
  });

  test("[PAPI-003] writes one api_error JSON line with apiCode in json and ndjson", async () => {
    const server = await serve(replyWith("error-invalid-symbol.json"));
    for (const format of ["json", "ndjson"]) {
      const result = await cli(["market", "contracts", "R_999", "--output", format], server.url);
      expect(result.code).toBe(1);
      expect(result.stdout).toBe("");
      expect(result.stderr.trimEnd().split("\n")).toHaveLength(1);
      expect(result.stderr).toBe('{"error":{"code":"api_error","message":"Symbol R_999 invalid.","exitCode":1,"apiCode":"InvalidSymbol"}}\n');
    }
  });

  test("[CLX-003] leaves out apiCode when the API sends no error code", async () => {
    const server = await serve((request, socket) =>
      socket.send(withReqId('{"error":{"message":"Symbol R_999 invalid."},"msg_type":"contracts_for"}', request)),
    );
    const result = await cli(["market", "contracts", "R_999", "--output", "json"], server.url);
    expect(result.code).toBe(1);
    expect(result.stderr).toBe('{"error":{"code":"api_error","message":"Symbol R_999 invalid.","exitCode":1}}\n');
  });

  const FALLBACK = HIDDEN_API_ERROR;

  function errorReply(error: Record<string, string>): StubHandler {
    return (request, socket) => socket.send(withReqId(JSON.stringify({ error, msg_type: "trading_times" }), request));
  }

  test("[PAPI-003] an empty message falls back and keeps the code in every output", async () => {
    const server = await serve(errorReply({ code: "InvalidDateFormat", message: "" }));
    const table = await cli(["market", "times", "--output", "table"], server.url);
    expect(table).toEqual({ code: 1, stdout: "", stderr: `Error: ${FALLBACK} (InvalidDateFormat)\n` });
    for (const format of ["json", "ndjson"]) {
      const result = await cli(["market", "times", "--output", format], server.url);
      expect(result.code).toBe(1);
      expect(result.stdout).toBe("");
      expect(result.stderr).toBe(`{"error":{"code":"api_error","message":"${FALLBACK}","exitCode":1,"apiCode":"InvalidDateFormat"}}\n`);
    }
  });

  test("[PAPI-003] an empty message with no code omits apiCode in table and json", async () => {
    const server = await serve(errorReply({ message: "" }));
    const table = await cli(["market", "times", "--output", "table"], server.url);
    expect(table).toEqual({ code: 1, stdout: "", stderr: `Error: ${FALLBACK}\n` });
    const json = await cli(["market", "times", "--output", "json"], server.url);
    expect(json.code).toBe(1);
    expect(json.stdout).toBe("");
    expect(json.stderr).toBe(`{"error":{"code":"api_error","message":"${FALLBACK}","exitCode":1}}\n`);
  });

  test("[PAPI-003] a format-only message with a blank code falls back and omits apiCode in every output", async () => {
    const server = await serve(errorReply({ code: "   ", message: "\u200B" }));
    const table = await cli(["market", "times", "--output", "table"], server.url);
    expect(table).toEqual({ code: 1, stdout: "", stderr: `Error: ${FALLBACK}\n` });
    for (const format of ["json", "ndjson"]) {
      const result = await cli(["market", "times", "--output", format], server.url);
      expect(result.code).toBe(1);
      expect(result.stdout).toBe("");
      expect(result.stderr).toBe(`{"error":{"code":"api_error","message":"${FALLBACK}","exitCode":1}}\n`);
    }
  });

  describe("apiErrorFrom", () => {
    test.each(["", "   ", "\u200B"])("[PAPI-003] gives an empty or blank message %j the fixed message", (message) => {
      const error = apiErrorFrom("InvalidDateFormat", message, []);
      expect(error?.message).toBe(FALLBACK);
      expect(error?.code).toBe("api_error");
      expect(error?.exitCode).toBe(1);
    });

    test.each(["", "   ", "\u200B"])("[PAPI-003] keeps a non-blank code and leaves out a missing or blank one next to the message %j", (message) => {
      expect(apiErrorFrom("InvalidDateFormat", message, [])?.apiCode).toBe("InvalidDateFormat");
      for (const code of [undefined, "   ", "\u200B"]) expect(apiErrorFrom(code, message, [])?.apiCode, String(code)).toBeUndefined();
    });

    test("[PAPI-003] keeps a normal message unchanged", () => {
      const error = apiErrorFrom("InvalidSymbol", "Symbol R_999 invalid.", []);
      expect(error?.message).toBe("Symbol R_999 invalid.");
      expect(error?.apiCode).toBe("InvalidSymbol");
    });

    test("[PAPI-003] returns undefined for a message that is not a string", () => {
      for (const message of [undefined, null, 7, {}]) expect(apiErrorFrom("InvalidSymbol", message, [])).toBeUndefined();
    });
  });
});

describe("unreadable replies", () => {
  const unreadable = {
    error: { code: "unexpected_error", message: "The Deriv API sent a reply that the CLI can't read.", exitCode: 1 },
  };

  test("[PAPI-005] fails with exit 1 and closes the connection when a reply is not JSON", async () => {
    const server = await serve((_request, socket) => socket.send("not json"));
    const result = await cli(["market", "symbols", "--output", "json"], server.url);
    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    expect(JSON.parse(result.stderr)).toEqual(unreadable);
    await vi.waitFor(() => expect(server.closed).toBe(1));
  });

  test("[PAPI-005] fails a stream with exit 1 and closes the connection when a reply is not JSON", async () => {
    const server = await serve((_request, socket) => socket.send("not json"));
    const run = startCli(["market", "ticks", "R_100", "--follow", "--output", "json"], server.url);
    expect(await run.done).toBe(1);
    expect(run.stdout()).toBe("");
    expect(JSON.parse(run.stderr())).toEqual(unreadable);
    await vi.waitFor(() => expect(server.closed).toBe(1));
  });

  test("[PAPI-005] fails with exit 1 and closes the connection when a reply is JSON but not an object", async () => {
    const server = await serve((_request, socket) => socket.send("[]"));
    const result = await cli(["market", "symbols", "--output", "json"], server.url);
    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    expect(JSON.parse(result.stderr)).toEqual(unreadable);
    await vi.waitFor(() => expect(server.closed).toBe(1));
  });

  test("[PAPI-005] fails a stream with exit 1 and closes the connection when a reply is JSON but not an object", async () => {
    const server = await serve((_request, socket) => socket.send("[]"));
    const run = startCli(["market", "ticks", "R_100", "--follow", "--output", "json"], server.url);
    expect(await run.done).toBe(1);
    expect(run.stdout()).toBe("");
    expect(JSON.parse(run.stderr())).toEqual(unreadable);
    await vi.waitFor(() => expect(server.closed).toBe(1));
  });

  test("[PAPI-005] keeps earlier ticks and writes nothing more to stdout when a later stream reply is unreadable", async () => {
    const server = await serve((request, socket) => {
      socket.send(withReqId(fixture("tick.json"), request).replace(/}$/, ',"subscription":{"id":"abc"}}'));
      setTimeout(() => socket.send("not json"), 10);
    });
    const run = startCli(["market", "ticks", "R_100", "--follow", "--output", "ndjson"], server.url);
    expect(await run.done).toBe(1);
    const lines = run.stdout().trimEnd().split("\n");
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0] ?? "")).toHaveProperty("quote");
    expect(JSON.parse(run.stderr())).toEqual(unreadable);
    await vi.waitFor(() => expect(server.closed).toBe(1));
  });
});

describe("timeouts and connection failures", () => {
  test("[PAPI-004] fails with exit 1 when no reply arrives in time", async () => {
    const server = await serve(() => {});
    const result = await cli(["market", "symbols", "--output", "table"], server.url, { timeoutMs: 50 });
    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toMatch(/^Error: No reply from the Deriv API/);
    await vi.waitFor(() => expect(server.closed).toBe(1));
  });

  test("[PAPI-004] waits 15 seconds for a reply by default", () => {
    expect(defaultApiContext.timeoutMs).toBe(15_000);
  });

  test("[PAPI-004] fails with exit 1 when the connection cannot be opened", async () => {
    const closed = await startStub(() => {});
    await closed.close();
    const result = await cli(["market", "symbols", "--output", "table"], closed.url);
    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toMatch(/^Error: Could not connect to the Deriv API/);
  });

  test("[PAPI-004] fails with exit 1 when the connection closes during a stream", async () => {
    const server = await serve((request, socket) => {
      socket.send(withReqId(fixture("tick.json"), request).replace(/}$/, ',"subscription":{"id":"abc"}}'));
      setTimeout(() => socket.close(), 10);
    });
    const result = await cli(["market", "ticks", "R_100", "--follow", "--output", "ndjson"], server.url);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("closed");
  });

  test("[PAPI-004] keeps a quiet stream open past the reply timeout", async () => {
    const server = await serve(() => {});
    const started = startCli(["market", "ticks", "R_100", "--follow", "--output", "ndjson"], server.url, {
      timeoutMs: 50,
    });
    let finished = false;
    void started.done.then(() => (finished = true));
    await vi.waitFor(() => expect(server.requests).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(finished).toBe(false);
    started.interrupt();
    expect(await started.done).toBe(0);
  });
});

describe("one connection for several requests", () => {
  const NOT_SENT = "The connection to the Deriv API closed. Nothing was traded.";

  function apiContext(url: string, onInterrupt: ApiContext["onInterrupt"] = () => () => {}): ApiContext {
    return {
      publicWsUrl: url,
      accountWsOrigin: "ws://127.0.0.1:1",
      timeoutMs: 2_000,
      schemasDir: new URL("../schemas/", import.meta.url),
      onInterrupt,
    };
  }

  const ids = (server: WsStub) => server.requests.map((text) => (JSON.parse(text) as { req_id: number }).req_id);
  const reqId = (reply: Reply) => (reply.req_id as { rawJSON: string }).rawJSON;

  test("[WSL-001] [PAPI-001] sends the first ping at 20 seconds and keeps its cadence during traffic", async () => {
    const ws = stubLifecycle((request, socket) => socket.reply(JSON.stringify({ ping: "pong", req_id: request.req_id })), { autoOpen: false });
    const connection = connect({ ...defaultApiContext, timeoutMs: 60_000 });
    try {
      const socket = ws.socket();
      await ws.advance(20_000);
      expect(socket.requests).toEqual([]);
      socket.open();
      await connection.request({ ping: 1 });
      await ws.advance(19_999);
      expect(socket.requests).toEqual(['{"ping":1,"req_id":1}']);
      await ws.advance(1);
      expect(socket.requests).toEqual(['{"ping":1,"req_id":1}', '{"ping":1}']);
      await ws.advance(5_000);
      await connection.request({ ping: 1 });
      await ws.advance(15_000);
      expect(socket.requests).toEqual(['{"ping":1,"req_id":1}', '{"ping":1}', '{"ping":1,"req_id":2}', '{"ping":1}']);
      expect(ws.sockets).toHaveLength(1);
      connection.close();
      expect(vi.getTimerCount()).toBe(0);
      await ws.advance(20_000);
      expect(socket.requests).toHaveLength(4);
    } finally {
      connection.close();
      ws.restore();
    }
  });

  test.each(["close", "fail"] as const)("[WSL-001] clears the keepalive when the socket emits %s", async (end) => {
    const ws = stubLifecycle(() => {});
    const connection = connect(defaultApiContext);
    try {
      const stream = connection.subscribe({ ticks: "R_100" }, () => {});
      const outcome = stream.catch((error: unknown) => error);
      await ws.advance(0);
      expect(vi.getTimerCount()).toBe(1);
      ws.socket()[end]();
      await expect(outcome).resolves.toMatchObject({ message: "The connection to the Deriv API closed." });
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      connection.close();
      ws.restore();
    }
  });

  test("[WSL-001] leaves no keepalive after a failed upgrade", async () => {
    const ws = stubLifecycle(() => {}, { autoOpen: false });
    const connection = connect(defaultApiContext);
    try {
      const pending = connection.request({ ping: 1 });
      ws.socket().fail();
      await expect(pending).rejects.toThrow("Could not connect to the Deriv API");
      expect(ws.socket().requests).toEqual([]);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      connection.close();
      ws.restore();
    }
  });

  test("[WSL-001] an automatic pong leaves a request and its original deadline pending", async () => {
    const ws = stubLifecycle((request, socket) => {
      if (request.ping === 1) socket.reply(JSON.stringify({ ping: "pong", req_id: request.req_id }));
    });
    const connection = connect({ ...defaultApiContext, timeoutMs: 30_000 });
    try {
      await connection.request({ ping: 1 });
      const pending = connection.request({ active_symbols: "brief" });
      const settled = vi.fn();
      void pending.then(settled, settled);
      await ws.advance(20_000);
      expect(ws.socket().requests).toContain('{"ping":1}');
      await ws.advance(9_999);
      expect(settled).not.toHaveBeenCalled();
      await ws.advance(1);
      await expect(pending).rejects.toThrow("No reply from the Deriv API within 30 seconds.");
    } finally {
      connection.close();
      ws.restore();
    }
  });

  test.each(["matched", "uncorrelated", "keepalive"])("[WSL-002] [PAPI-003] reports a %s ServerClosing to opted-in streams", async (kind) => {
    const ws = stubLifecycle((request, socket) => {
      if (kind === "keepalive" && request.ping === 1) socket.reply(serverClosing());
    });
    const connection = connect(defaultApiContext);
    try {
      const onReply = vi.fn();
      const outcome = connection.subscribe({ ticks: "R_100" }, onReply, { reportExpiry: true }).catch((error: unknown) => error);
      await ws.advance(0);
      if (kind === "keepalive") await ws.advance(20_000);
      else ws.socket().reply(serverClosing(kind === "matched" ? 1 : undefined));
      await ws.advance(0);
      expect(vi.getTimerCount()).toBe(0);
      await expect(outcome).resolves.toMatchObject({ exitCode: 1, message: LIFETIME_MESSAGE });
      expect(onReply).not.toHaveBeenCalled();
      await expect(connection.subscribe({ balance: 1 }, onReply, { reportExpiry: true })).rejects.toThrow(LIFETIME_MESSAGE);
      await expect(connection.request({ buy: "proposal" })).rejects.toBeInstanceOf(NotSentError);
      expect(ws.socket().requests).toHaveLength(kind === "keepalive" ? 2 : 1);
    } finally {
      connection.close();
      ws.restore();
    }
  });

  test.each([
    ["five seconds before one hour from open", HOUR_MS - 5_000, "The connection to the Deriv API closed."],
    ["at one hour from open", HOUR_MS, LIFETIME_MESSAGE],
  ] as const)("[WSL-002] classifies a remote close %s", async (_label, openAge, message) => {
    const ws = stubLifecycle(() => {}, { autoOpen: false });
    const connection = connect(defaultApiContext);
    try {
      const failed = vi.fn();
      const stream = connection.subscribe({ ticks: "R_100" }, () => {}, { reportExpiry: true });
      void stream.catch(failed);
      await ws.advance(10_000);
      ws.socket().open();
      await ws.advance(openAge);
      expect(failed).not.toHaveBeenCalled();
      ws.socket().close();
      await expect(stream).rejects.toThrow(message);
    } finally {
      connection.close();
      ws.restore();
    }
  });

  test("[WSL-002] keeps an hour-old open socket usable and retains normal local interrupt cleanup", async () => {
    const ws = stubLifecycle((request, socket) => {
      if (request.subscribe === 1) socket.reply(JSON.stringify({ req_id: request.req_id, subscription: { id: "ticks-1" } }));
      else if (request.req_id !== undefined) socket.reply(JSON.stringify({ req_id: request.req_id, ping: "pong" }));
    });
    const connection = connect(defaultApiContext);
    try {
      const controller = new AbortController();
      const stream = connection.subscribe({ ticks: "R_100" }, () => {}, { reportExpiry: true, signal: controller.signal });
      await ws.advance(HOUR_MS);
      await expect(connection.request({ ping: 1 })).resolves.toMatchObject({ ping: "pong" });
      controller.abort();
      await expect(stream).resolves.toBeUndefined();
      expect(ws.socket().requests).toContain('{"forget":"ticks-1","req_id":3}');
      connection.close();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      connection.close();
      ws.restore();
    }
  });

  test("[WSL-002] Ctrl+C exits 0 while an hour-old socket is closing", async () => {
    const ws = stubLifecycle((request, socket) => {
      if (request.subscribe === 1) {
        socket.reply(withReqId('{"subscription":{"id":"ticks-1"},"tick":{"symbol":"R_100","quote":1234.50}}', request));
      }
    });
    try {
      const run = startCli(["market", "ticks", "R_100", "--follow", "--output", "ndjson"], "wss://example.test");
      await ws.waitFor(() => expect(run.stdout()).toContain('"quote":1234.50'));
      await ws.advance(HOUR_MS);
      const socket = ws.socket();
      socket.startClosing();
      run.interrupt();

      await expect(run.done).resolves.toBe(0);
      expect(run.stderr()).toBe("");
      expect(socket.requests.filter((request) => request.includes('"forget":'))).toEqual([]);
      expect(run.interruptHandlers()).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      ws.restore();
    }
  });

  test("[WSL-002] [PAPI-003] preserves matched errors and an unrelated written reply during shutdown", async () => {
    const ws = stubLifecycle((request, socket) => {
      if ("buy" in request) socket.reply(serverClosing(request.req_id, "Use a new connection."));
    });
    const connection = connect(defaultApiContext);
    try {
      const outstanding = connection.request({ portfolio: 1 });
      const buy = connection.request({ buy: "proposal" });
      await expect(buy).rejects.toMatchObject({ code: "api_error", apiCode: "ServerClosing", message: "Use a new connection." });
      const next = connection.request({ buy: "next" });
      void next.catch(() => {});
      ws.socket().reply('{"portfolio":[],"req_id":1}');
      await expect(outstanding).resolves.toMatchObject({ portfolio: [] });
      await expect(next).rejects.toBeInstanceOf(NotSentError);
      expect(ws.socket().requests).toHaveLength(2);
    } finally {
      connection.close();
      ws.restore();
    }
  });

  test("[TRD-012] gives two requests req_id 1 and 2 and routes each its own reply", async () => {
    const received: Record<string, unknown>[] = [];
    const server = await serve((request, socket) => {
      received.push(request);
      if (received.length < 2) return;
      for (const sent of [...received].reverse()) socket.send(JSON.stringify({ echo: sent.ping, req_id: sent.req_id }));
    });
    const connection = connect(apiContext(server.url));
    try {
      const [first, second] = await Promise.all([connection.request({ ping: "a" }), connection.request({ ping: "b" })]);
      expect([first.echo, reqId(first)]).toEqual(["a", "1"]);
      expect([second.echo, reqId(second)]).toEqual(["b", "2"]);
    } finally {
      connection.close();
    }
    expect(server.connections).toBe(1);
    expect(ids(server)).toEqual([1, 2]);
  });

  test("[TRD-012] a reply to req_id 2 doesn't settle request 1, and a close rejects both", async () => {
    let socketRef: { close(): void } | undefined;
    const server = await serve((request, socket) => {
      socketRef = socket;
      if (request.req_id === 2) socket.send(JSON.stringify({ ok: 1, req_id: 2 }));
    });
    const connection = connect(apiContext(server.url));
    let firstSettled = false;
    const first = connection.request({ ping: "a" });
    void first.then(
      () => (firstSettled = true),
      () => (firstSettled = true),
    );
    await expect(connection.request({ ping: "b" })).resolves.toMatchObject({ ok: expect.anything() });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(firstSettled).toBe(false);
    const third = connection.request({ ping: "c" });
    await vi.waitFor(() => expect(server.requests).toHaveLength(3));
    socketRef?.close();
    await expect(first).rejects.toThrow("The connection to the Deriv API closed before a reply arrived.");
    await expect(third).rejects.toThrow("The connection to the Deriv API closed before a reply arrived.");
    connection.close();
  });

  test("[TRD-012] a request after the connection closed is never sent", async () => {
    const server = await serve((request, socket) => socket.send(JSON.stringify({ ok: 1, req_id: request.req_id })));
    const connection = connect(apiContext(server.url));
    await connection.request({ ping: "a" });
    connection.close();
    await expect(connection.request({ ping: "b" })).rejects.toThrow(NOT_SENT);
    expect(server.requests).toHaveLength(1);
  });

  test("[TRD-012] a request after the server closed the connection is never sent", async () => {
    const server = await serve((request, socket) => {
      socket.send(JSON.stringify({ ok: 1, req_id: request.req_id }));
      socket.close();
    });
    const connection = connect(apiContext(server.url));
    await connection.request({ ping: "a" });
    await vi.waitFor(() => expect(server.closed).toBe(1));
    await new Promise((resolve) => setTimeout(resolve, 20));
    await expect(connection.request({ ping: "b" })).rejects.toThrow(NOT_SENT);
    expect(server.requests).toHaveLength(1);
    connection.close();
  });

  test("[TRD-012] a stream ends when onReply returns true", async () => {
    const server = await serve((request, socket) => {
      for (const n of [1, 2, 3]) socket.send(JSON.stringify({ n, subscription: { id: "s-1" }, req_id: request.req_id }));
    });
    const connection = connect(apiContext(server.url));
    const seen: unknown[] = [];
    await connection.subscribe({ ticks: "R_100" }, (reply) => {
      seen.push(reply.n);
      return seen.length === 2;
    });
    connection.close();
    expect(seen.map((n) => (n as { rawJSON: string }).rawJSON)).toEqual(["1", "2"]);
    expect(JSON.parse(server.requests[0] ?? "{}")).toEqual({ ticks: "R_100", subscribe: 1, req_id: 1 });
  });

  test("[TRD-014] an aborted stream sends forget with its subscription ID, ignores later replies and leaves the connection usable", async () => {
    let streamSocket: { send(text: string): void } | undefined;
    let streamId: unknown;
    const server = await serve((request, socket) => {
      if (request.subscribe === 1) {
        streamSocket = socket;
        streamId = request.req_id;
        socket.send(JSON.stringify({ n: 1, subscription: { id: "s-1" }, req_id: request.req_id }));
      } else if ("forget" in request) socket.send(JSON.stringify({ forget: 1, req_id: request.req_id }));
      else socket.send(JSON.stringify({ ok: 1, req_id: request.req_id }));
    });
    let interruptHandlers = 0;
    const connection = connect(
      apiContext(server.url, () => {
        interruptHandlers++;
        return () => interruptHandlers--;
      }),
    );
    try {
      const controller = new AbortController();
      const seen: unknown[] = [];
      const stream = connection.subscribe({ proposal: 1 }, (reply) => void seen.push(reply.n), { signal: controller.signal });
      await vi.waitFor(() => expect(seen).toHaveLength(1));
      controller.abort();
      await expect(stream).resolves.toBeUndefined();
      expect(interruptHandlers).toBe(0);
      await vi.waitFor(() => expect(server.requests).toHaveLength(2));
      expect(JSON.parse(server.requests[1] ?? "{}")).toEqual({ forget: "s-1", req_id: 2 });
      streamSocket?.send(JSON.stringify({ n: 2, subscription: { id: "s-1" }, req_id: streamId }));
      await expect(connection.request({ ping: 1 })).resolves.toMatchObject({ ok: expect.anything() });
      expect(seen).toHaveLength(1);
    } finally {
      connection.close();
    }
  });

  test("[TRD-014] a stream that isn't interruptible keeps streaming on Ctrl+C", async () => {
    let streamSocket: { send(text: string): void } | undefined;
    let streamId: unknown;
    const server = await serve((request, socket) => {
      streamSocket = socket;
      streamId = request.req_id;
      socket.send(JSON.stringify({ n: 1, subscription: { id: "s-1" }, req_id: request.req_id }));
    });
    const handlers = new Set<() => void>();
    const connection = connect(apiContext(server.url, (handler) => (handlers.add(handler), () => void handlers.delete(handler))));
    try {
      const controller = new AbortController();
      let seen = 0;
      const stream = connection.subscribe({ proposal: 1 }, () => void seen++, { signal: controller.signal, interruptible: false });
      await vi.waitFor(() => expect(seen).toBe(1));
      expect(handlers.size).toBe(0);
      for (const handler of handlers) handler();
      streamSocket?.send(JSON.stringify({ n: 2, subscription: { id: "s-1" }, req_id: streamId }));
      await vi.waitFor(() => expect(seen).toBe(2));
      expect(server.requests).toHaveLength(1);
      controller.abort();
      await expect(stream).resolves.toBeUndefined();
    } finally {
      connection.close();
    }
  });

  test("[TRD-014] a stream given an aborted signal resolves and sends nothing", async () => {
    const server = await serve((request, socket) => socket.send(JSON.stringify({ ok: 1, req_id: request.req_id })));
    const connection = connect(apiContext(server.url));
    try {
      const controller = new AbortController();
      controller.abort();
      await expect(connection.subscribe({ proposal: 1 }, () => {}, { signal: controller.signal })).resolves.toBeUndefined();
      await connection.request({ ping: 1 });
    } finally {
      connection.close();
    }
    expect(server.requests.map((text) => Object.keys(JSON.parse(text) as object)[0])).toEqual(["ping"]);
  });

  test("[TRD-014] a stream with a first-reply timeout fails when no reply arrives", async () => {
    const server = await serve(() => {});
    const connection = connect({ ...apiContext(server.url), timeoutMs: 50 });
    try {
      await expect(connection.subscribe({ proposal: 1 }, () => {}, { firstReplyTimeoutMs: 50 })).rejects.toThrow(
        "No reply from the Deriv API within 0.05 seconds.",
      );
      expect(server.requests).toHaveLength(1);
    } finally {
      connection.close();
    }
  });

  test("[TRD-014] a stream whose first reply arrives in time never fails on the first-reply timeout", async () => {
    const server = await serve((request, socket) => socket.send(JSON.stringify({ n: 1, subscription: { id: "s-1" }, req_id: request.req_id })));
    const connection = connect(apiContext(server.url));
    try {
      const controller = new AbortController();
      let failed = false;
      let seen = 0;
      const stream = connection.subscribe({ proposal: 1 }, () => void seen++, { signal: controller.signal, firstReplyTimeoutMs: 50 });
      stream.catch(() => (failed = true));
      await vi.waitFor(() => expect(seen).toBe(1));
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(failed).toBe(false);
      controller.abort();
      await expect(stream).resolves.toBeUndefined();
    } finally {
      connection.close();
    }
  });

  test("[TRD-014] an aborted stream never fails on the first-reply timeout and leaves no timer", async () => {
    const server = await serve(() => {});
    const timers = trackTimers(2_345);
    try {
      const connection = connect(apiContext(server.url));
      const controller = new AbortController();
      const stream = connection.subscribe({ proposal: 1 }, () => {}, { signal: controller.signal, firstReplyTimeoutMs: 2_345 });
      await vi.waitFor(() => expect(server.requests).toHaveLength(1));
      expect(timers.live()).toBe(1);
      controller.abort();
      await expect(stream).resolves.toBeUndefined();
      expect(timers.live()).toBe(0);
      connection.close();
    } finally {
      timers.restore();
    }
  });

  test("[TRD-014] a stream's first-reply timeout starts once the request is written", async () => {
    const stalled = await startStalledServer();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const timers = trackTimers(50, 10);
    try {
      const connection = connect({ ...apiContext(stalled.url), timeoutMs: 50 });
      const streamed = connection.subscribe({ ticks: "R_100" }, () => {}, { firstReplyTimeoutMs: 10 });
      const outcome = Promise.allSettled([streamed]);
      await vi.advanceTimersByTimeAsync(50);
      const [result] = await outcome;
      expect((result as PromiseRejectedResult).reason).toBeInstanceOf(NotSentError);
      expect(((result as PromiseRejectedResult).reason as Error).message).toMatch(/^Could not connect to the Deriv API/);
      expect(timers.live()).toBe(0);
      connection.close();
    } finally {
      timers.restore();
      vi.useRealTimers();
      await stalled.close();
    }
  });

  test("[TRD-012] a request and a stream fail with nothing sent when the socket doesn't open in time", async () => {
    const stalled = await startStalledServer();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const timers = trackTimers(50);
    try {
      const connection = connect({ ...apiContext(stalled.url), timeoutMs: 50 });
      const message = `Could not connect to the Deriv API at ${new URL(stalled.url).host} within 0.05 seconds.`;
      const asked = connection.request({ ping: "a" });
      const streamed = connection.subscribe({ ticks: "R_100" }, () => {});
      const outcomes = Promise.allSettled([asked, streamed]);
      await vi.advanceTimersByTimeAsync(50);
      const [requestOutcome, streamOutcome] = await outcomes;
      for (const outcome of [requestOutcome, streamOutcome]) {
        expect(outcome?.status).toBe("rejected");
        const reason = (outcome as PromiseRejectedResult).reason as Error;
        expect(reason).toBeInstanceOf(NotSentError);
        expect(reason.message).toBe(message);
      }
      expect(timers.live()).toBe(0);
      connection.close();
    } finally {
      timers.restore();
      vi.useRealTimers();
      await stalled.close();
    }
  });

  test("[AUTO-009] close settles a request that was written and never answered, leaving no timer", async () => {
    let written = () => {};
    const arrived = new Promise<void>((resolve) => (written = resolve));
    const server = await serve((request, socket) => {
      if (request.ping === "a") return void socket.send(JSON.stringify({ ok: 1, req_id: request.req_id }));
      written();
    });
    const timers = trackTimers(2_345);
    try {
      const connection = connect({ ...apiContext(server.url), timeoutMs: 2_345 });
      await connection.request({ ping: "a" });
      const pending = connection.request({ ping: "b" });
      await arrived;
      expect(timers.live()).toBe(1);
      connection.close();
      await expect(pending).rejects.toThrow("The connection to the Deriv API closed before a reply arrived.");
      expect(timers.live()).toBe(0);
    } finally {
      timers.restore();
    }
  });

  test("[AUTO-009] close rejects a request still queued on a connection that never opened as not sent", async () => {
    const server = await serve((request, socket) => socket.send(JSON.stringify({ ok: 1, req_id: request.req_id })));
    const connection = connect(apiContext(server.url));
    const queued = connection.request({ ping: "a" });
    connection.close();
    await expect(queued).rejects.toThrow(NotSentError);
    await expect(queued).rejects.toThrow(NOT_SENT);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(server.requests).toEqual([]);
  });

  test("[TRD-012] each request's timeout starts when it is sent", async () => {
    const server = await serve(() => {});
    const connection = connect({ ...apiContext(server.url), timeoutMs: 50 });
    await expect(connection.request({ ping: "a" })).rejects.toThrow("No reply from the Deriv API within 0.05 seconds.");
    expect(server.requests).toHaveLength(1);
    connection.close();
  });
});

describe("percent-decoded secrets", () => {
  test.each([
    ["tok%2DSECRET%2D1", "tok-SECRET-1"],
    ["50%", "50%"],
    ["%ZZ", "%ZZ"],
    ["50% tok%2D1", "50% tok-1"],
    ["%FF%2D", "%FF-"],
    ["%E2%82%AC", "€"],
    ["%2", "%2"],
  ])("[GAPI-010] decodePercent turns %j into %j without throwing", (text, decoded) => {
    expect(decodePercent(text)).toBe(decoded);
  });

  test("[ASES-005] holdsSecret finds a secret raw, JSON-escaped and percent-decoded, and ignores an empty secret", () => {
    expect(holdsSecret("bad tok-1", ["tok-1"])).toBe(true);
    expect(holdsSecret("bad tok%2D1", ["tok-1"])).toBe(true);
    expect(holdsSecret("bad 50% tok%2D1", ["tok-1"])).toBe(true);
    expect(holdsSecret("bad a%22b", ['a"b'])).toBe(true);
    expect(holdsSecret("bad %7B%22a%22%3A1%7D", ['{"a":1}'])).toBe(true);
    expect(holdsSecret("50% payout", ["tok-1"])).toBe(false);
    expect(holdsSecret("anything", [""])).toBe(false);
    expect(holdsSecret("anything", [])).toBe(false);
  });

  test.each([
    ["tok\\u002dSECRET\\u002D1", "tok-SECRET-1"],
    ["\\ud83d\\ude00", "\u{1F600}"],
    ["a\\nb", "a\nb"],
    ["a\\\\nb", "a\\nb"],
    ['\\"\\/\\b\\f\\r\\t', '"/\b\f\r\t'],
    ["\\uZZZZ", "\\uZZZZ"],
    ["\\u12", "\\u12"],
    ["C:\\x", "C:\\x"],
    ["end\\", "end\\"],
  ])("[CRED-006] decodeJsonEscapes turns %j into %j without throwing", (text, decoded) => {
    expect(decodeJsonEscapes(text)).toBe(decoded);
  });

  test("[CRED-006] holdsSecret finds a secret written with \\uXXXX escapes, alone or spelling a percent-encoding", () => {
    expect(holdsSecret("tok\\u002d1", ["tok-1"])).toBe(true);
    expect(holdsSecret("bad tok\\u0025\\u0032D1", ["tok-1"])).toBe(true);
    expect(holdsSecret("bad a\\u0022b", ['a"b'])).toBe(true);
    expect(holdsSecret('{"note":"tok\\\\u002d1"}', ["tok-1"])).toBe(true);
    expect(holdsSecret("C:\\new \\uZZZZ 50%", ["tok-1"])).toBe(false);
  });

  test("[CRED-006] holdsSecret returns true quickly for a value that loses one escape per pass", () => {
    const crafted = "\\" + "u005c".repeat(20000);
    const started = performance.now();
    expect(holdsSecret(crafted, ["tok-1"])).toBe(true);
    expect(performance.now() - started).toBeLessThan(500);
  });

  test.each([
    ["x tok-SECRET-1", true],
    ["tok\\u002dSECRET\\u002d1", true],
    ["tok%2DSECRET%2D1", true],
    ["tok%5Cu002dSECRET%5Cu002d1", true],
    ["tok\\u0025\\u0032DSECRET\\u0025\\u0032D1", true],
    ["tok%252DSECRET%252D1", true],
    ["tok%25252DSECRET%25252D1", true],
    ["tok\\u0025\\u0035Cu002dSECRET\\u0025\\u0035Cu002d1", true],
    ["a%2525252525b", false],
    ["50% done", false],
    ["C:%5Cnew file", false],
    ["https://x.test/a%20b?q=1%2C2", false],
    ["C:\\new \\uZZZZ", false],
    [`a%2520b ${JSON.stringify(JSON.stringify(JSON.stringify('he said "hi"')))}`, false],
    [`  mode: ${JSON.stringify("\\".repeat(7))}\n  url: "a%20b"`, false],
    ["\\".repeat(16), false],
    ["\\".repeat(18), true],
  ])("[CRED-006] holdsSecret under any mix of percent and JSON encoding on %j is %s", (text, refused) => {
    expect(holdsSecret(text, ["tok-SECRET-1"])).toBe(refused);
  });

  test.each(["abc%2Bdef", "abc%252Bdef", "a\\nb", 'a"b\\c\nd', "wss://h/ws?otp=abc%2Bdef&x=1", "x%5Cy"])(
    "[CRED-006] holdsSecret finds the secret %j however the text encodes it",
    (secret) => {
      const json = (text: string) => JSON.stringify(text).slice(1, -1);
      const encodings = [
        secret,
        json(secret),
        json(json(secret)),
        json(secret).replaceAll("/", "\\/"),
        json(secret).replaceAll("&", "\\u0026"),
        encodeURIComponent(secret),
        encodeURIComponent(json(secret)),
        json(encodeURIComponent(secret)),
        encodeURIComponent(encodeURIComponent(secret)),
        json(secret).replaceAll("\\", "%5C"),
      ];
      for (const encoded of encodings) expect(holdsSecret(`before ${encoded} after`, [secret]), encoded).toBe(true);
      expect(holdsSecret("50% done, C:%5Cnew file, https://x.test/a%20b", [secret])).toBe(false);
    },
  );

  test("[CRED-006] holdsSecret finds a secret nested three escape levels deep and ignores a clean value nested four", () => {
    expect(holdsSecret("tok\\\\\\\\u002d1", ["tok-1"])).toBe(true);
    expect(holdsSecret("C:\\\\\\\\new", ["tok-1"])).toBe(false);
    expect(holdsSecret("C:\\\\new", ["tok-1"])).toBe(false);
  });

  const TOKEN = "tok-SECRET-1";
  const ENCODERS: Record<string, (text: string) => string> = {
    json: (text) => JSON.stringify(text).slice(1, -1),
    forced: (text) => [...text].map((char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`).join(""),
    percent: (text) => [...text].map((char) => `%${char.charCodeAt(0).toString(16).padStart(2, "0")}`).join(""),
  };
  const chains = (depth: number): string[][] =>
    depth === 0 ? [[]] : chains(depth - 1).flatMap((chain) => Object.keys(ENCODERS).map((name) => [...chain, name]));
  const CHAINS = [1, 2, 3, 4].flatMap(chains);

  test("[CRED-006] there are 120 chains of up to four encodings", () => {
    expect(CHAINS).toHaveLength(120);
  });

  test.each(CHAINS.map((chain) => [chain.join(" > "), chain]))(
    "[CRED-006] holdsSecret refuses a card line holding the token encoded as %s",
    (_label, chain) => {
      const encoded = chain.reduce((text, name) => (ENCODERS[name] as (text: string) => string)(text), TOKEN);
      expect(holdsSecret(`  mode: ${JSON.stringify(encoded)}`, [TOKEN])).toBe(true);
    },
  );

  test("[CRED-006] holdsSecret refuses the token JSON-escaped, percent-encoded and JSON-escaped again inside a card line", () => {
    const encoded = JSON.stringify(encodeURIComponent(JSON.stringify(TOKEN).slice(1, -1))).slice(1, -1);
    expect(holdsSecret(`  mode: ${JSON.stringify(encoded)}`, [TOKEN])).toBe(true);
  });

  test.each([
    "50% done",
    "C:%5Cnew file",
    "https://x.test/a%20b?q=1%2C2",
    "C:\\new \\uZZZZ",
    "a%2525252525b",
    "100%25 sure",
    `a%2520b ${JSON.stringify(JSON.stringify(JSON.stringify('he said "hi"')))}`,
    `  mode: ${JSON.stringify("\\".repeat(7))}\n  url: "a%20b"`,
  ])("[CRED-006] holdsSecret leaves the clean text %j printed under any decoding order", (text) => {
    expect(holdsSecret(text, [TOKEN])).toBe(false);
  });

  test.each([
    ["raw", "wss://api.example.test/trading/v1/options/ws/real?otp=abc123"],
    ["demo", "wss://api.example.test/trading/v1/options/ws/demo?otp=abc123"],
    ["percent-encoded", encodeURIComponent("wss://api.example.test/trading/v1/options/ws/real?otp=abc123")],
    ["JSON-escaped", JSON.stringify({ stop_loss: "wss://api.example.test/trading/v1/options/ws/real?otp=abc123" })],
    ["escaped with \\u002f", "wss://api.example.test\\u002ftrading\\u002fv1\\u002foptions\\u002fws\\u002freal?otp=abc123"],
    ["percent-encoded then JSON-escaped", JSON.stringify(encodeURIComponent("/trading/v1/options/ws/real?otp=abc123"))],
    ["followed by a trailing slash", "wss://api.example.test/trading/v1/options/ws/real/?otp=abc123"],
    ["preceded by another query parameter", "wss://api.example.test/trading/v1/options/ws/real?lang=en&otp=abc123"],
    [
      "preceded by another query parameter and percent-encoded",
      encodeURIComponent("wss://api.example.test/trading/v1/options/ws/demo/?a=1&b=2&otp=abc123"),
    ],
  ])("[CRED-006] holdsSessionUrl finds a session URL that is %s, registered or not", (_label, text) => {
    expect(holdsSessionUrl(text)).toBe(true);
  });

  test("[CRED-006] holdsSessionUrl ignores a URL that is not a session URL", () => {
    expect(holdsSessionUrl("https://x.test/ws/demo")).toBe(false);
    expect(holdsSessionUrl("wss://api.example.test/trading/v1/options/ws/public")).toBe(false);
    expect(holdsSessionUrl("50% done, C:\\new file")).toBe(false);
    expect(holdsSessionUrl("https://x.test/trading/v1/options/ws/real-docs?x=1")).toBe(false);
  });

  test.each([
    "wss://x.test/trading/v1/options/ws/real?otp=",
    "wss://x.test/trading/v1/options/ws/demo?otp=&lang=en",
    '"wss://x.test/trading/v1/options/ws/real?otp="',
  ])("[CRED-006] holdsSessionUrl ignores a session URL with an empty OTP: %s", (text) => {
    expect(holdsSessionUrl(text)).toBe(false);
  });

  test.each([
    "wss://x.test/trading/v1/options/ws/demo?otp=abc",
    "wss://x.test/trading/v1/options/ws/demo/?otp=x1",
    "wss://x.test/trading/v1/options/ws/real?lang=en&otp=abc",
  ])("[CRED-006] holdsSessionUrl finds a session URL with a non-empty OTP: %s", (text) => {
    expect(holdsSessionUrl(text)).toBe(true);
  });

  test("[CRED-006] holdsSecret finds a secret that holds a percent sign itself in text with none", () => {
    expect(holdsSecret("x a+b y", ["a%2Bb"])).toBe(true);
    expect(holdsSecret("x a b y", ["a%2Bb"])).toBe(false);
  });

  test("[CRED-006] holdsSecret checks a 50 KB string of layered percent escapes and finds no secret", () => {
    const text = "%25%32%35%".repeat(5000);
    expect(holdsSecret(text, [TOKEN])).toBe(false);
    expect(holdsSessionUrl(text)).toBe(false);
  });
});
