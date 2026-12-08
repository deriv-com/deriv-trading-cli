import { existsSync, rmSync, writeFileSync } from "node:fs";
import type { ServerResponse } from "node:http";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { nothingTraded, sendInterruptible, withSession, type AccountSession } from "../src/account-session.js";
import { CliError } from "../src/errors.js";
import { ExitCode } from "../src/exit-codes.js";
import type { CliContext } from "../src/context.js";
import { credentialsPath, type FoundCredential } from "../src/credentials.js";
import { heldSecrets } from "../src/gateway.js";
import { defaultApiContext, holdsSecret, NotSentError, type Reply } from "../src/public-api.js";
import { TEST_NOW, cli, freePort, startCli, testAuth, type CliOptions } from "./support/cli.js";
import { json, startHttpStub, type HttpHandler, type HttpStub } from "./support/http-stub.js";
import { failingKeychain, memoryKeychain, type MemoryKeychain } from "./support/keychain.js";
import { trackTimers } from "./support/timers.js";
import {
  ACCOUNTS_PATH,
  OTP,
  STORED_TOKEN,
  closeAccountServers,
  fixtureReplies,
  startAccountServers,
  type AccountServers,
  type OtpUrl,
  type RouteHandler,
} from "./support/accounts.js";
import type { StubHandler } from "./support/ws-stub.js";
import { LIFETIME_MESSAGE, serverClosing, stubLifecycle, stubLifecycleGateway } from "./support/ws-lifecycle.js";

const UNREADABLE = "The Deriv API sent a reply that the CLI can't read.";
const REFUSED = "The Deriv API sent a session address the CLI won't connect to.";
const quiet = { write: () => {} };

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

const otpReply =
  (body: unknown): RouteHandler =>
  (request, response) =>
    request.method === "POST" && request.path.endsWith("/otp") && (json(response, 200, body), true);

describe("one session per command", () => {
  test("[ASES-001] gets the list, then one OTP for the chosen account, then opens and closes one connection", async () => {
    const started = await startAccountServers();
    const result = await run(["balance", "--output", "json"], started);
    expect(result.code).toBe(0);
    expect(started.gateway.requests.map(({ method, path }) => `${method} ${path}`)).toEqual([
      `GET ${ACCOUNTS_PATH}`,
      `POST ${ACCOUNTS_PATH}/DOT90000001/otp`,
    ]);
    expect(started.ws.connections).toBe(1);
    expect(started.ws.paths).toEqual([`/trading/v1/options/ws/demo?otp=${OTP}`]);
    await vi.waitFor(() => expect(started.ws.closed).toBe(1));
  });

  test("[ASES-001] requests a new URL for each run", async () => {
    const started = await startAccountServers();
    await run(["balance", "--output", "json"], started);
    await run(["portfolio", "--output", "json"], started);
    expect(started.otpRequests()).toHaveLength(2);
    expect(started.ws.connections).toBe(2);
  });

  test("[ASES-001] an OTP reply with no usable URL exits 1 and opens no connection", async () => {
    for (const body of [{ data: {} }, { data: { url: 3 } }, { data: { url: "not a url" } }, {}]) {
      const started = await startAccountServers({ route: otpReply(body) });
      const result = await run(["balance", "--output", "json"], started);
      expect(result.code, JSON.stringify(body)).toBe(1);
      expect(message(result.stderr)).toBe(UNREADABLE);
      expect(started.ws.connections).toBe(0);
    }
  });

  test("[ASES-001] a 401 to the OTP request exits 3 and opens no connection", async () => {
    const started = await startAccountServers({
      route: (request, response) => request.method === "POST" && (json(response, 401, {}), true),
    });
    const result = await run(["balance", "--output", "json"], started);
    expect(result.code).toBe(3);
    expect(started.ws.connections).toBe(0);
  });
});

describe("the session URL check", () => {
  test("[ASES-002] connects to a demo URL on the build's origin for a demo account", async () => {
    const started = await startAccountServers();
    const result = await run(["portfolio", "--output", "json"], started);
    expect(result.code).toBe(0);
    expect(started.ws.connections).toBe(1);
  });

  test("[ASES-002] refuses a URL with another origin or path, opening no connection and leaving the URL out", async () => {
    const otherPort = await freePort();
    const cases: [string, OtpUrl, string[]][] = [
      ["another host", () => "wss://elsewhere.example/trading/v1/options/ws/demo?otp=otp-1", []],
      ["wss instead of ws", (_id, type, origin) => `${origin.replace(/^ws:/, "wss:")}/trading/v1/options/ws/${type}?otp=${OTP}`, []],
      ["another port", (_id, type) => `ws://127.0.0.1:${otherPort}/trading/v1/options/ws/${type}?otp=${OTP}`, []],
      ["the real path for a demo account", (_id, _type, origin) => `${origin}/trading/v1/options/ws/real?otp=${OTP}`, []],
      ["the demo path for a real account", (_id, _type, origin) => `${origin}/trading/v1/options/ws/demo?otp=${OTP}`, ["--account", "ROT90000002"]],
      ["the public path", (_id, _type, origin) => `${origin}/trading/v1/options/ws/public?otp=${OTP}`, []],
      ["a user name", (_id, type, origin) => origin.replace("//", `//${OTP}@`) + `/trading/v1/options/ws/${type}`, []],
    ];
    for (const [name, otpUrl, extra] of cases) {
      const started = await startAccountServers({ otpUrl });
      const result = await run(["balance", ...extra, "--output", "json"], started);
      expect(result.code, name).toBe(1);
      expect(message(result.stderr), name).toBe(REFUSED);
      expect(started.ws.connections, name).toBe(0);
      expect(result.stderr, name).not.toContain(OTP);
      expect(result.stderr, name).not.toContain("otp-1");
    }
  });
});

describe("the session URL's query", () => {
  test("[ASES-002] connects to a URL whose only query parameter is a non-empty otp", async () => {
    const started = await startAccountServers({ otpUrl: (_id, type, origin) => `${origin}/trading/v1/options/ws/${type}?otp=X` });
    const result = await run(["balance", "--output", "json"], started);
    expect(result.code).toBe(0);
    expect(started.ws.paths).toEqual(["/trading/v1/options/ws/demo?otp=X"]);
  });

  test("[ASES-002] refuses any other query before connecting", async () => {
    for (const query of ["?token=X", "?otp=", "?otp", `?otp=X&l=en`, "?otp=X&otp=Y", "", "?", "?otp=ab%2Bcd&", "?otp=ab&&", "?&otp=ab"]) {
      const started = await startAccountServers({ otpUrl: (_id, type, origin) => `${origin}/trading/v1/options/ws/${type}${query}` });
      const result = await run(["balance", "--output", "json"], started);
      expect(result.code, query).toBe(1);
      expect(message(result.stderr), query).toBe(REFUSED);
      expect(started.ws.connections, query).toBe(0);
    }
  });

  test("[ASES-002] refuses a URL with a fragment, even an empty one, before connecting", async () => {
    for (const fragment of ["#a", "#"]) {
      const started = await startAccountServers({ otpUrl: (_id, type, origin) => `${origin}/trading/v1/options/ws/${type}?otp=x${fragment}` });
      const result = await run(["balance", "--output", "json"], started);
      expect(result.code, fragment).toBe(1);
      expect(message(result.stderr), fragment).toBe(REFUSED);
      expect(result.stderr, fragment).not.toContain("SyntaxError");
      expect(started.ws.connections, fragment).toBe(0);
    }
  });
});

describe("the session behaves as the public WebSocket", () => {
  test("[ASES-004] an API error exits 1 as api_error with the API's message and code", async () => {
    const started = await startAccountServers({
      ws: (request, socket) =>
        socket.send(JSON.stringify({ error: { code: "AuthorizationRequired", message: "Please log in." }, req_id: request.req_id })),
    });
    const result = await run(["portfolio", "--output", "json"], started);
    expect(result.code).toBe(1);
    expect(JSON.parse(result.stderr)).toMatchObject({
      error: { code: "api_error", apiCode: "AuthorizationRequired", message: "Please log in.", exitCode: 1 },
    });
  });

  test("[ASES-004] [PAPI-003] an API error with an empty message falls back and keeps its code", async () => {
    const started = await startAccountServers({
      ws: (request, socket) => socket.send(JSON.stringify({ error: { code: "InvalidInput", message: "" }, req_id: request.req_id })),
    });
    const result = await run(["portfolio", "--output", "json"], started);
    expect(result.code).toBe(1);
    expect(JSON.parse(result.stderr)).toEqual({
      error: { code: "api_error", message: "The Deriv API returned an error.", exitCode: 1, apiCode: "InvalidInput" },
    });
    const table = await run(["portfolio", "--output", "table"], started);
    expect(table.code).toBe(1);
    expect(table.stdout).toBe("");
    expect(table.stderr).toBe("Error: The Deriv API returned an error. (InvalidInput)\n");
  });

  test("[AUTH-033] [PAPI-003] a gateway API error with an empty message falls back in table output", async () => {
    const started = await startAccountServers({
      route: (request, response) => request.method === "GET" && (json(response, 400, { errors: [{ code: "InvalidInput", message: "" }] }), true),
    });
    const result = await run(["balance", "--output", "table"], started);
    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe("Error: The Deriv API returned an error. (InvalidInput)\n");
  });

  test("[ASES-004] no reply exits 1 after the timeout and closes the connection", async () => {
    const started = await startAccountServers({ ws: () => {}, timeoutMs: 200 });
    const result = await run(["statement", "--output", "json"], started);
    expect(result.code).toBe(1);
    expect(message(result.stderr)).toContain("No reply");
    await vi.waitFor(() => expect(started.ws.closed).toBe(1));
  });

  test("[ASES-004] a refused connection exits 1 naming the host and not the path or query", async () => {
    const port = await freePort();
    const origin = `ws://127.0.0.1:${port}`;
    const started = await startAccountServers({ otpUrl: (_id, type) => `${origin}/trading/v1/options/ws/${type}?otp=${OTP}` });
    const result = await run(["balance", "--output", "json"], started, { accountWsOrigin: origin });
    expect(result.code).toBe(1);
    expect(message(result.stderr)).toContain("127.0.0.1");
    expect(result.stderr).not.toContain("/trading");
    expect(result.stderr).not.toContain("otp=");
  });

  test("[ASES-004] an unreadable reply exits 1", async () => {
    const started = await startAccountServers({ ws: (_request, socket) => socket.send("not json") });
    const result = await run(["profit-table", "--output", "json"], started);
    expect(result.code).toBe(1);
    expect(message(result.stderr)).toBe(UNREADABLE);
  });

  test("[ASES-004] no Ctrl+C handler is registered while the gateway holds the list or OTP reply", async () => {
    for (const held of ["list", "otp"]) {
      let pending: ServerResponse | undefined;
      const started = await startAccountServers({
        route: (request, response) => {
          const isHeld = held === "list" ? request.method === "GET" : request.path.endsWith("/otp");
          if (isHeld) pending = response;
          return isHeld;
        },
      });
      const cliRun = startCli(["balance", "--output", "json"], started.ws.url, options(started));
      await vi.waitFor(() => expect(pending).toBeDefined());
      expect(() => cliRun.interrupt(), held).toThrow("No interrupt handler is registered.");
      json(pending!, 401, {});
      expect(await cliRun.done).toBe(3);
    }
  });

  test("[ASES-004] no Ctrl+C handler is registered while the session holds a one-shot reply", async () => {
    const held: (() => void)[] = [];
    const started = await startAccountServers({ ws: (request, socket) => held.push(() => fixtureReplies(request, socket, "")) });
    const cliRun = startCli(["portfolio", "--output", "json"], started.ws.url, options(started));
    await vi.waitFor(() => expect(held).toHaveLength(1));
    expect(() => cliRun.interrupt()).toThrow("No interrupt handler is registered.");
    held[0]?.();
    expect(await cliRun.done).toBe(0);
  });

  test("[ASES-004] Ctrl+C on balance --follow before any reply closes, exits 0 and leaves no handler", async () => {
    const silent: StubHandler = () => {};
    const started = await startAccountServers({ ws: silent });
    const cliRun = startCli(["balance", "--follow", "--output", "ndjson"], started.ws.url, options(started));
    await vi.waitFor(() => expect(started.ws.requests).toHaveLength(1));
    cliRun.interrupt();
    expect(await cliRun.done).toBe(0);
    await vi.waitFor(() => expect(started.ws.closed).toBe(1));
    expect(() => cliRun.interrupt()).toThrow("No interrupt handler is registered.");
  });
});

describe("the session's secrets", () => {
  const LIMIT_ERROR = "Input validation failed: limit must be between 1 and 999.";
  const apiError =
    (text: string): StubHandler =>
    (request, socket) =>
      socket.send(JSON.stringify({ error: { code: "InputValidationFailed", message: text }, req_id: request.req_id }));

  test("[ASES-003] shows an API error in full when it holds no secret", async () => {
    const started = await startAccountServers({ ws: apiError(LIMIT_ERROR) });
    const result = await run(["statement", "--output", "json"], started);
    expect(result.code).toBe(1);
    expect(JSON.parse(result.stderr)).toMatchObject({
      error: { code: "api_error", apiCode: "InputValidationFailed", message: LIMIT_ERROR },
    });
  });

  test("[ASES-003] refuses a session URL with query values besides the OTP, showing neither", async () => {
    const started = await startAccountServers({
      otpUrl: (_id, type, origin) => `${origin}/trading/v1/options/ws/${type}?otp=${OTP}&l=en&app_id=1`,
      ws: apiError(LIMIT_ERROR),
    });
    const result = await run(["statement", "--output", "json"], started);
    expect(result.code).toBe(1);
    expect(message(result.stderr)).toBe(REFUSED);
    expect(result.stderr).not.toContain(OTP);
    expect(started.ws.connections).toBe(0);
  });

  test("[ASES-003] replaces an API error that holds the OTP or the token, keeping its code", async () => {
    for (const secret of [OTP, STORED_TOKEN]) {
      const started = await startAccountServers({ ws: apiError(`bad ${secret}`) });
      const result = await run(["statement", "--output", "json"], started);
      expect(result.code, secret).toBe(1);
      expect(JSON.parse(result.stderr), secret).toMatchObject({
        error: { code: "api_error", apiCode: "InputValidationFailed", message: "The Deriv API returned an error." },
      });
    }
  });

  test("[ASES-003] replaces an API error that holds the decoded OTP, the encoded OTP or the full URL", async () => {
    let sessionUrl = "";
    const otpUrl: OtpUrl = (_id, type, origin) => (sessionUrl = `${origin}/trading/v1/options/ws/${type}?otp=ab%2Bcd%2F12`);
    const leaks = [() => "ab+cd/12", () => "ab%2Bcd%2F12", () => sessionUrl];
    for (const leak of leaks) {
      const started = await startAccountServers({
        otpUrl,
        ws: (request, socket) => socket.send(JSON.stringify({ error: { code: "InvalidToken", message: `bad ${leak()}` }, req_id: request.req_id })),
      });
      const result = await run(["statement", "--output", "json"], started);
      expect(result.code, leak()).toBe(1);
      expect(message(result.stderr), leak()).toBe("The Deriv API returned an error.");
      for (const secret of ["ab+cd/12", "ab%2Bcd%2F12", sessionUrl]) expect(result.stderr, leak()).not.toContain(secret);
    }
  });

  test("[ASES-003] replaces an API error that echoes the gateway's original URL text or its encoded OTP", async () => {
    const original = "wss://API.EXAMPLE.TEST:443/trading/v1/options/ws/demo?otp=ab%2Bcd";
    for (const leak of [original, "ab%2Bcd"]) {
      const started = await startAccountServers({
        otpUrl: () => original,
        ws: (request, socket) => socket.send(JSON.stringify({ error: { code: "InvalidToken", message: `bad ${leak}` }, req_id: request.req_id })),
      });
      const RealWebSocket = WebSocket;
      vi.stubGlobal(
        "WebSocket",
        class extends RealWebSocket {
          constructor(url: string | URL) {
            const { pathname, search } = new URL(url);
            super(`${started.options.accountWsOrigin}${pathname}${search}`);
          }
        },
      );
      try {
        const result = await run(["statement", "--output", "json"], started, { accountWsOrigin: "wss://api.example.test" });
        expect(result.code, leak).toBe(1);
        expect(message(result.stderr), leak).toBe("The Deriv API returned an error.");
        expect(started.ws.paths, leak).toEqual(["/trading/v1/options/ws/demo?otp=ab%2Bcd"]);
        for (const secret of [original, "ab%2Bcd", "ab+cd"]) expect(result.stderr, leak).not.toContain(secret);
      } finally {
        vi.unstubAllGlobals();
      }
    }
  });
});

describe("percent-encoded secrets in account errors", () => {
  const apiError =
    (code: string, text: string): StubHandler =>
    (request, socket) =>
      socket.send(JSON.stringify({ error: { code, message: text }, req_id: request.req_id }));

  test.each(["otp%2DSECRET%2D4", "50% otp%2DSECRET%2D4", "tok%2DSECRET%2D1"])(
    "[ASES-005] replaces an API error message holding %j, keeping a clean code",
    async (leak) => {
      for (const code of ["InvalidToken", "InvalidOTP"]) {
        const started = await startAccountServers({ ws: apiError(code, `bad ${leak}`) });
        const result = await run(["statement", "--output", "json"], started);
        expect(result.code, leak).toBe(1);
        expect(JSON.parse(result.stderr), leak).toMatchObject({
          error: { code: "api_error", apiCode: code, message: "The Deriv API returned an error." },
        });
        expect(result.stderr, leak).not.toContain(leak);
      }
    },
  );

  test("[ASES-005] keeps an API error message with a stray percent sign", async () => {
    const started = await startAccountServers({ ws: apiError("InputValidationFailed", "Payout must be under 50%.") });
    const result = await run(["statement", "--output", "json"], started);
    expect(JSON.parse(result.stderr)).toMatchObject({ error: { apiCode: "InputValidationFailed", message: "Payout must be under 50%." } });
  });
});

describe("one connection per session", () => {
  test("[ASES-004] expiry listeners stay lazy, support removal and report an already expired session", async () => {
    const ws = stubLifecycle((request, socket) => socket.reply(JSON.stringify({ req_id: request.req_id, ping: "pong" })));
    const gateway = stubLifecycleGateway();
    const context = { ...defaultApiContext, accountWsOrigin: gateway.options.accountWsOrigin ?? "", auth: testAuth(gateway.options.auth) };
    const credential = { accessToken: STORED_TOKEN, expiresAt: null, scopes: [], environment: "staging" as const, source: "keychain" as const };
    const account = { id: gateway.accountId, type: "demo", active: true, record: {} };
    try {
      await withSession(context, credential, account, quiet, async (session) => {
        const removed = vi.fn();
        const listening = vi.fn();
        const remove = session.onExpiry(removed);
        session.onExpiry(listening);
        expect(ws.sockets).toHaveLength(0);
        expect(gateway.otpRequests()).toHaveLength(1);
        remove();
        await session.request({ ping: 1 });
        ws.socket().reply(serverClosing(undefined, gateway.url));
        await ws.advance(0);
        expect(removed).not.toHaveBeenCalled();
        expect(listening).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ message: LIFETIME_MESSAGE }));
        const late = vi.fn();
        session.onExpiry(late)();
        expect(late).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ message: LIFETIME_MESSAGE }));
      });
      expect(ws.sockets).toHaveLength(1);
      expect(ws.socket().readyState).toBe(WebSocket.CLOSED);
      expect(gateway.otpRequests()).toHaveLength(1);
    } finally {
      ws.restore();
    }
  });

  test("[TRD-012] two requests on one session make one OTP request and one WebSocket connection", async () => {
    const started = await startAccountServers();
    const context: CliContext = {
      publicWsUrl: "ws://127.0.0.1:1",
      accountWsOrigin: started.options.accountWsOrigin ?? "",
      timeoutMs: 2_000,
      schemasDir: new URL("../schemas/", import.meta.url),
      onInterrupt: () => () => {},
      auth: testAuth(started.options.auth),
    };
    const credential = {
      accessToken: STORED_TOKEN,
      expiresAt: null,
      scopes: ["trade", "account_manage"],
      environment: "staging" as const,
      source: "keychain" as const,
    };
    const account = { id: "DOT90000001", type: "demo", active: true, record: {} };
    await withSession(context, credential, account, quiet, async (session) => {
      await session.request({ balance: 1 });
      await session.request({ portfolio: 1 });
    });
    expect(started.otpRequests()).toHaveLength(1);
    expect(started.ws.connections).toBe(1);
    expect(started.ws.requests.map((text) => (JSON.parse(text) as { req_id: number }).req_id)).toEqual([1, 2]);
    await vi.waitFor(() => expect(started.ws.closed).toBe(1));
  });

  test("[TRD-012] deriv balance prints as before and closes its connection", async () => {
    const started = await startAccountServers();
    const result = await run(["balance", "--output", "json"], started);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('"balance": 10000.00');
    expect(started.ws.connections).toBe(1);
    await vi.waitFor(() => expect(started.ws.closed).toBe(1));
  });
});

describe("the session's reveals check", () => {
  test("[GAPI-011] [ASES-004] reveals detects account secrets and the session exposes no URL", async () => {
    const started = await startAccountServers();
    const context: CliContext = {
      publicWsUrl: "ws://127.0.0.1:1",
      accountWsOrigin: started.options.accountWsOrigin ?? "",
      timeoutMs: 2_000,
      schemasDir: new URL("../schemas/", import.meta.url),
      onInterrupt: () => () => {},
      auth: testAuth(started.options.auth),
    };
    const credential = {
      accessToken: STORED_TOKEN,
      expiresAt: null,
      scopes: ["trade", "account_manage"],
      environment: "staging" as const,
      source: "keychain" as const,
    };
    const account = { id: "DOT90000001", type: "demo", active: true, record: {} };
    const url = `${started.options.accountWsOrigin ?? ""}/trading/v1/options/ws/demo?otp=${OTP}`;
    await withSession(context, credential, account, quiet, async (session) => {
      expect(session.reveals(`{"ping":"${OTP}"}`)).toBe(true);
      expect(session.reveals(`see ${url}`)).toBe(true);
      expect(session.reveals(`Bearer ${STORED_TOKEN}`)).toBe(true);
      expect(session.reveals('{"ping":"pong"}')).toBe(false);
      expect(JSON.stringify(Object.values(session).map(String))).not.toContain(OTP);
      expect(Object.keys(session).sort()).toEqual(["close", "onExpiry", "request", "reveals", "subscribe"]);
    });
  });

  test.each(['a"b', "a\\b", "a\nb"])("[GAPI-011] holdsSecret finds %j as it is and inside JSON.stringify text", (secret) => {
    expect(holdsSecret(`x${secret}y`, [secret])).toBe(true);
    expect(holdsSecret(JSON.stringify({ ping: `x${secret}y` }), [secret])).toBe(true);
    expect(holdsSecret(JSON.stringify({ ping: "pong" }), [secret])).toBe(false);
  });

  test("[GAPI-011] reveals is true for JSON text holding the decoded otp of ?otp=a%22b%5Cc%0Ad", async () => {
    const started = await startAccountServers({ otpUrl: (_id, type, origin) => `${origin}/trading/v1/options/ws/${type}?otp=a%22b%5Cc%0Ad` });
    const context: CliContext = {
      publicWsUrl: "ws://127.0.0.1:1",
      accountWsOrigin: started.options.accountWsOrigin ?? "",
      timeoutMs: 2_000,
      schemasDir: new URL("../schemas/", import.meta.url),
      onInterrupt: () => () => {},
      auth: testAuth(started.options.auth),
    };
    const credential = {
      accessToken: STORED_TOKEN,
      expiresAt: null,
      scopes: ["trade", "account_manage"],
      environment: "staging" as const,
      source: "keychain" as const,
    };
    const account = { id: "DOT90000001", type: "demo", active: true, record: {} };
    await withSession(context, credential, account, quiet, async (session) => {
      expect(session.reveals(JSON.stringify({ ping: 'a"b\\c\nd' }))).toBe(true);
      expect(session.reveals(JSON.stringify({ ping: "pong" }))).toBe(false);
    });
  });
});

describe("sendInterruptible", () => {
  const outcome = { unknown: "The trade may have gone through.", nothing: "Nothing was traded." };

  function fakeSession() {
    let written: (() => void) | undefined;
    let answer: (reply: Reply) => void = () => {};
    const session: AccountSession = {
      request: (_payload, onSent) =>
        new Promise<Reply>((resolve) => {
          written = onSent;
          answer = resolve;
        }),
      subscribe: async () => {},
      onExpiry: () => () => {},
      reveals: () => false,
      close: () => {},
    };
    return { session, write: () => written?.(), answer: (reply: Reply) => answer(reply) };
  }

  function interrupts() {
    const handlers = new Set<() => void>();
    return {
      context: {
        onInterrupt: (handler: () => void) => {
          handlers.add(handler);
          return () => handlers.delete(handler);
        },
      },
      handlers,
      fire: () => [...handlers].forEach((handler) => handler()),
    };
  }

  test("[TRD-011] resolves with the reply and removes its Ctrl+C handler", async () => {
    const { session, write, answer } = fakeSession();
    const { context, handlers } = interrupts();
    const sent = sendInterruptible(context, session, { sell: 1 }, outcome);
    expect(handlers.size).toBe(1);
    write();
    answer({ sell: { sold_for: 1 } });
    await expect(sent).resolves.toEqual({ sell: { sold_for: 1 } });
    expect(handlers.size).toBe(0);
  });

  test("[TRD-011] Ctrl+C before the request is written says nothing was sent", async () => {
    const { session } = fakeSession();
    const { context, handlers, fire } = interrupts();
    const sent = sendInterruptible(context, session, { sell: 1 }, outcome);
    fire();
    await expect(sent).rejects.toThrow(/^Cancelled\. Nothing was traded\.$/);
    expect(handlers.size).toBe(0);
  });

  test("[TRD-011] Ctrl+C after the request is written says the outcome is unknown", async () => {
    const { session, write } = fakeSession();
    const { context, handlers, fire } = interrupts();
    const sent = sendInterruptible(context, session, { sell: 1 }, outcome);
    write();
    fire();
    await expect(sent).rejects.toThrow(/^Stopped waiting for the Deriv API's reply\. The trade may have gone through\.$/);
    expect(handlers.size).toBe(0);
  });
});

describe("nothingTraded", () => {
  test("[TRD-014] ends the message with Nothing was traded., keeping the codes and hint", () => {
    const ended = nothingTraded(new CliError(ExitCode.Usage, "Market closed.", { code: "api_error", apiCode: "MarketIsClosed", hint: "Try later." }));
    expect(ended).toBeInstanceOf(CliError);
    expect(ended).not.toBeInstanceOf(NotSentError);
    expect(ended).toMatchObject({
      message: "Market closed. Nothing was traded.",
      exitCode: ExitCode.Usage,
      code: "api_error",
      apiCode: "MarketIsClosed",
      hint: "Try later.",
    });
  });

  test("[TRD-014] keeps a NotSentError and never doubles Nothing was traded.", () => {
    const ended = nothingTraded(new NotSentError());
    expect(ended).toBeInstanceOf(NotSentError);
    expect((ended as Error).message).toBe("The connection to the Deriv API closed. Nothing was traded.");
    expect((nothingTraded(new CliError(ExitCode.Unexpected, "Oops. Nothing was traded.")) as Error).message).toBe("Oops. Nothing was traded.");
  });

  test("[TRD-014] returns anything but a CliError unchanged", () => {
    const other = new Error("boom");
    expect(nothingTraded(other)).toBe(other);
  });
});

describe("background token refresh", { timeout: 30_000 }, () => {
  const ROTATED = { access_token: "at-2", expires_in: 3600, refresh_token: "rt-2", token_type: "Bearer" };
  const account = { id: "DOT90000001", type: "demo", active: true, record: {} };
  const authServers: HttpStub[] = [];

  afterEach(async () => {
    for (const stub of authServers.splice(0)) await stub.close();
  });

  const yieldToEventLoop = () => new Promise((resolve) => setImmediate(resolve));

  /** A promise that `release()` resolves, for holding a stub reply until the test lets it go. */
  function gate() {
    let release = () => {};
    const released = new Promise<void>((resolve) => (release = resolve));
    return { released, release };
  }

  /** `promise`, or `undefined` once `ms` pass, so a hang fails on the test's own assertions. */
  async function within<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
    let timeout: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([promise, new Promise<undefined>((resolve) => (timeout = setTimeout(() => resolve(undefined), ms)))]);
    } finally {
      clearTimeout(timeout);
    }
  }

  /** A session whose access token expires `expiresInMs` after `TEST_NOW`, on a clock that only `advance` moves, with the auth server answering `onToken`. */
  async function refreshing(
    expiresInMs: number,
    onToken: HttpHandler = (_request, response) => json(response, 200, ROTATED),
    keychainWith: (entries: Record<string, string>) => MemoryKeychain = memoryKeychain,
  ) {
    let now = TEST_NOW;
    const clock = () => now;
    const advance = (ms: number) => void (now += ms);
    const authServer = await startHttpStub((request, response, incoming) =>
      request.path === "/oauth2/token" ? onToken(request, response, incoming) : json(response, 404, {}),
    );
    authServers.push(authServer);
    const stored = {
      accessToken: "at-1",
      expiresAt: new Date(clock() + expiresInMs).toISOString(),
      refreshToken: "rt-1",
      refreshExpiresAt: new Date(clock() + 86_400_000).toISOString(),
      scopes: ["trade", "account_manage", "offline_access"],
      environment: "staging" as const,
    };
    const keychain = keychainWith({ staging: JSON.stringify(stored) });
    const started = await startAccountServers({ auth: { keychain, authBaseUrl: authServer.url, issuer: authServer.url, now: clock } });
    const registrations: { active: boolean; ended: Promise<void> }[] = [];
    let waited = 0;
    const context: CliContext = {
      publicWsUrl: "ws://127.0.0.1:1",
      accountWsOrigin: started.options.accountWsOrigin ?? "",
      timeoutMs: 2_000,
      schemasDir: new URL("../schemas/", import.meta.url),
      onInterrupt: () => {
        let end = () => {};
        const registration = { active: true, ended: new Promise<void>((resolve) => (end = resolve)) };
        registrations.push(registration);
        return () => {
          registration.active = false;
          end();
        };
      },
      auth: testAuth(started.options.auth),
    };
    const credential: FoundCredential = { ...stored, source: "keychain" };
    const tokenRequests = () => authServer.requests.filter((request) => request.path === "/oauth2/token");
    const storedNow = () => JSON.parse(keychain.entries.get("staging") ?? "") as FoundCredential;
    const waitForRefresh = async () => {
      const pending = registrations.slice(waited).filter((registration) => registration.active);
      waited = registrations.length;
      if (pending.length === 0) throw new Error("waitForRefresh() found no background refresh; call it right after timers.fire().");
      await Promise.all(pending.map((registration) => registration.ended));
    };
    return { context, credential, started, tokenRequests, storedNow, authServer, keychain, waitForRefresh, advance };
  }

  test("[AUTH-027] rotates the tokens in the background before the access token expires and stores them", async () => {
    const timers = trackTimers({ hold: true }, 3_540_000);
    try {
      const { context, credential, tokenRequests, storedNow, waitForRefresh, advance } = await refreshing(3_600_000);
      await withSession(context, credential, account, quiet, async (session) => {
        await session.request({ balance: 1 });
        timers.fire(advance);
        await waitForRefresh();
        expect(tokenRequests()).toHaveLength(1);
        expect(storedNow().accessToken).toBe("at-2");
        await session.request({ portfolio: 1 });
      });
      expect(timers.live()).toBe(0);
      expect(storedNow()).toMatchObject({ accessToken: "at-2", refreshToken: "rt-2" });
      expect(credential).toMatchObject({ accessToken: "at-2", refreshToken: "rt-2" });
      expect(new URLSearchParams(tokenRequests()[0]?.body).get("refresh_token")).toBe("rt-1");
    } finally {
      timers.restore();
    }
  });

  test("[AUTH-027] cancels the timer without delaying exit when a short session ends before it fires", async () => {
    const timers = trackTimers(3_540_000);
    try {
      const { context, credential, tokenRequests } = await refreshing(3_600_000);
      await withSession(context, credential, account, quiet, async (session) => {
        expect(timers.live()).toBe(1);
        await session.request({ balance: 1 });
      });
      expect(timers.live()).toBe(0);
      expect(tokenRequests()).toHaveLength(0);
    } finally {
      timers.restore();
    }
  });

  test("[AUTH-027] a refresh already in flight when the session ends finishes storing the rotated tokens first", async () => {
    const reply = gate();
    const timers = trackTimers({ hold: true }, 3_540_000);
    try {
      const { context, credential, tokenRequests, storedNow, advance } = await refreshing(
        3_600_000,
        (_request, response) => void reply.released.then(() => json(response, 200, ROTATED)),
      );
      await withSession(context, credential, account, quiet, async (session) => {
        await session.request({ balance: 1 });
        timers.fire(advance);
        await vi.waitFor(() => expect(tokenRequests()).toHaveLength(1), { timeout: 10_000 });
        setImmediate(reply.release);
      });
      expect(timers.live()).toBe(0);
      expect(storedNow()).toMatchObject({ accessToken: "at-2", refreshToken: "rt-2" });
    } finally {
      reply.release();
      timers.restore();
    }
  });

  test("[AUTH-027] a transient refresh failure keeps the session open and retries after a 30 second backoff", async () => {
    const timers = trackTimers({ hold: true }, 3_540_000, 30_000);
    try {
      const { context, credential, tokenRequests, storedNow, waitForRefresh, advance } = await refreshing(3_600_000, (_request, response) =>
        json(response, 503, {}),
      );
      await withSession(context, credential, account, quiet, async (session) => {
        timers.fire(advance);
        await waitForRefresh();
        expect(tokenRequests()).toHaveLength(1);
        expect(timers.live()).toBe(1);
        expect(timers.delays()).toEqual([3_540_000, 30_000]);
        expect(await session.request({ balance: 1 })).toMatchObject({ msg_type: "balance" });
      });
      expect(timers.live()).toBe(0);
      expect(storedNow()).toMatchObject({ accessToken: "at-1", refreshToken: "rt-1" });
    } finally {
      timers.restore();
    }
  });

  test("[AUTH-027] a refused refresh stops background refreshing and keeps the session open", async () => {
    const timers = trackTimers({ hold: true }, 3_540_000, 30_000);
    try {
      const { context, credential, tokenRequests, waitForRefresh, advance } = await refreshing(3_600_000, (_request, response) =>
        json(response, 400, { error: "invalid_grant" }),
      );
      await withSession(context, credential, account, quiet, async (session) => {
        timers.fire(advance);
        await waitForRefresh();
        expect(tokenRequests()).toHaveLength(1);
        expect(timers.live()).toBe(0);
        expect(timers.delays()).toEqual([3_540_000]);
        expect(await session.request({ balance: 1 })).toMatchObject({ msg_type: "balance" });
      });
      expect(timers.live()).toBe(0);
      expect(tokenRequests()).toHaveLength(1);
    } finally {
      timers.restore();
    }
  });

  /** `context` with a Ctrl+C that runs every handler registered so far. */
  function interruptible(context: CliContext): { context: CliContext; interrupt(): void } {
    const handlers = new Set<() => void>();
    return {
      context: {
        ...context,
        onInterrupt: (handler) => {
          handlers.add(handler);
          const stopListening = context.onInterrupt(handler);
          return () => {
            handlers.delete(handler);
            stopListening();
          };
        },
      },
      interrupt: () => {
        for (const handler of [...handlers]) handler();
      },
    };
  }

  test("[AUTH-027] [AUTH-030] an interrupt before the refresh token is sent ends the refresh at once, and it sends nothing later", async () => {
    const timers = trackTimers({ hold: true }, 3_540_000);
    try {
      const { context, credential, tokenRequests, storedNow, waitForRefresh, advance } = await refreshing(3_600_000);
      const lock = join(context.auth.configDir, "credentials.lock");
      writeFileSync(lock, JSON.stringify({ pid: process.pid, ownerId: "other-process", acquiredAt: Date.now() }), { mode: 0o600 });
      const session = interruptible(context);
      const started = Date.now();
      await withSession(session.context, credential, account, quiet, async () => {
        timers.fire(advance);
        await yieldToEventLoop();
        const done = waitForRefresh();
        session.interrupt();
        rmSync(lock);
        await within(done, 1_500);
      });
      expect(timers.live()).toBe(0);
      expect(Date.now() - started).toBeLessThan(1_500);
      expect(tokenRequests()).toHaveLength(0);
      expect(storedNow()).toMatchObject({ accessToken: "at-1", refreshToken: "rt-1" });
    } finally {
      timers.restore();
    }
  });

  test("[AUTH-027] [AUTH-030] [ASES-003] an interrupt after the refresh token is sent waits for the reply, stores the rotated tokens and reveals them", async () => {
    const reply = gate();
    const timers = trackTimers({ hold: true }, 3_540_000);
    try {
      const { context, credential, tokenRequests, storedNow, advance } = await refreshing(
        3_600_000,
        (_request, response) => void reply.released.then(() => json(response, 200, ROTATED)),
      );
      const session = interruptible(context);
      let opened: AccountSession | undefined;
      await withSession(session.context, credential, account, quiet, async (each) => {
        opened = each;
        timers.fire(advance);
        await vi.waitFor(() => expect(tokenRequests()).toHaveLength(1), { timeout: 10_000 });
        session.interrupt();
        setImmediate(reply.release);
      });
      expect(timers.live()).toBe(0);
      expect(storedNow()).toMatchObject({ accessToken: "at-2", refreshToken: "rt-2" });
      expect(credential).toMatchObject({ accessToken: "at-2", refreshToken: "rt-2" });
      expect(heldSecrets(credential).sort()).toEqual(["at-1", "at-2", "rt-1", "rt-2"]);
      expect(["at-1", "rt-1", "at-2", "rt-2"].map((secret) => opened?.reveals(`x ${secret} y`))).toEqual([true, true, true, true]);
    } finally {
      reply.release();
      timers.restore();
    }
  });

  test("[AUTH-027] a background refresh that finds the stored sign-in gone schedules no further refresh", async () => {
    const timers = trackTimers({ hold: true }, 3_540_000, 1_000, 30_000);
    try {
      const { context, credential, tokenRequests, keychain, waitForRefresh, advance } = await refreshing(3_600_000);
      keychain.entries.delete("staging");
      await withSession(context, credential, account, quiet, async () => {
        timers.fire(advance);
        await waitForRefresh();
        expect(keychain.calls).toContain("get");
        expect(timers.live()).toBe(0);
        expect(timers.delays()).toEqual([3_540_000]);
      });
      expect(timers.live()).toBe(0);
      expect(tokenRequests()).toHaveLength(0);
    } finally {
      timers.restore();
    }
  });

  test("[AUTH-027] a session that ends while a background refresh waits for the lock returns at once and sends no grant", async () => {
    const timers = trackTimers({ hold: true }, 3_540_000);
    try {
      const { context, credential, tokenRequests, advance } = await refreshing(3_600_000);
      const lock = join(context.auth.configDir, "credentials.lock");
      writeFileSync(lock, JSON.stringify({ pid: process.pid, ownerId: "other-process", acquiredAt: Date.now() }), { mode: 0o600 });
      const started = Date.now();
      await withSession(context, credential, account, quiet, async () => {
        timers.fire(advance);
        await yieldToEventLoop();
      });
      expect(timers.live()).toBe(0);
      expect(Date.now() - started).toBeLessThan(1_500);
      expect(tokenRequests()).toHaveLength(0);
      expect(existsSync(lock)).toBe(true);
    } finally {
      timers.restore();
    }
  });

  test("[AUTH-027] after rotating to a 30-second access token, the next background refresh waits about 15 seconds, not 1", async () => {
    const timers = trackTimers({ hold: true }, 3_540_000, 15_000, 1_000);
    try {
      const { context, credential, tokenRequests, storedNow, waitForRefresh, advance } = await refreshing(3_600_000, (_request, response) =>
        json(response, 200, { ...ROTATED, expires_in: 30 }),
      );
      await withSession(context, credential, account, quiet, async () => {
        timers.fire(advance);
        await waitForRefresh();
        expect(storedNow().accessToken).toBe("at-2");
        expect(timers.live()).toBe(1);
        expect(timers.delays()).toEqual([3_540_000, 15_000]);
      });
      expect(timers.live()).toBe(0);
      expect(tokenRequests()).toHaveLength(1);
    } finally {
      timers.restore();
    }
  });

  test("[CRED-002] a background refresh of a keychain sign-in while the keychain can't be reached writes the file warning to the command's stderr", async () => {
    const timers = trackTimers({ hold: true }, 3_540_000);
    try {
      const { context, credential, waitForRefresh, advance } = await refreshing(3_600_000, undefined, (entries) =>
        failingKeychain({ set: "unreachable" }, entries),
      );
      let stderr = "";
      await withSession(context, credential, account, { write: (text: string) => void (stderr += text) }, async () => {
        timers.fire(advance);
        await waitForRefresh();
        expect(stderr).toBe(`Warning: no OS keychain is available, so your token is stored in ${credentialsPath(context.auth)}.\n`);
      });
      expect(timers.live()).toBe(0);
      expect(stderr).toBe(`Warning: no OS keychain is available, so your token is stored in ${credentialsPath(context.auth)}.\n`);
    } finally {
      timers.restore();
    }
  });

  test("[ASES-003] reveals the stored and the rotated access and refresh tokens after a background refresh", async () => {
    const timers = trackTimers({ hold: true }, 3_540_000);
    try {
      const { context, credential, tokenRequests, storedNow, waitForRefresh, advance } = await refreshing(3_600_000);
      await withSession(context, credential, account, quiet, async (session) => {
        expect(["at-1", "rt-1"].map((secret) => session.reveals(`x ${secret} y`))).toEqual([true, true]);
        expect(session.reveals("at-2")).toBe(false);
        timers.fire(advance);
        await waitForRefresh();
        expect(tokenRequests()).toHaveLength(1);
        expect(storedNow().accessToken).toBe("at-2");
        expect(["at-1", "rt-1", "at-2", "rt-2"].map((secret) => session.reveals(JSON.stringify({ note: secret })))).toEqual([true, true, true, true]);
        expect(session.reveals('{"ping":"pong"}')).toBe(false);
      });
      expect(timers.live()).toBe(0);
    } finally {
      timers.restore();
    }
  });

  test("[ASES-003] reveals tokens that were rotated before the session opened", async () => {
    const { context, credential } = await refreshing(-1_000);
    await withSession(context, credential, account, quiet, async (session) => {
      expect(["at-1", "rt-1", "at-2", "rt-2"].map((secret) => session.reveals(secret))).toEqual([true, true, true, true]);
    });
  });

  test("[ASES-003] replaces an API error that echoes the stored or rotated token", async () => {
    for (const secret of ["at-1", "rt-1", "at-2", "rt-2"]) {
      const authServer = await startHttpStub((_request, response) => json(response, 200, ROTATED));
      authServers.push(authServer);
      const stored = {
        accessToken: "at-1",
        expiresAt: new Date(TEST_NOW - 1000).toISOString(),
        refreshToken: "rt-1",
        refreshExpiresAt: new Date(TEST_NOW + 86_400_000).toISOString(),
        scopes: ["trade", "account_manage", "offline_access"],
        environment: "staging",
      };
      const started = await startAccountServers({
        ws: (request, socket) =>
          socket.send(JSON.stringify({ error: { code: "InputValidationFailed", message: `bad ${secret}` }, req_id: request.req_id })),
      });
      const result = await run(["statement", "--output", "json"], started, {
        auth: { keychain: memoryKeychain({ staging: JSON.stringify(stored) }), authBaseUrl: authServer.url, issuer: authServer.url },
      });
      expect(result.code, secret).toBe(1);
      expect(JSON.parse(result.stderr), secret).toMatchObject({
        error: { code: "api_error", apiCode: "InputValidationFailed", message: "The Deriv API returned an error." },
      });
    }
  });
});
