import type { ServerResponse } from "node:http";
import { afterEach, describe, expect, test } from "vitest";
import { CliError, reportError } from "../src/errors.js";
import { credentialsPath, type FoundCredential } from "../src/credentials.js";
import { GatewayStatusError, gatewayData, gatewayPublic, gatewayRequest, heldSecrets } from "../src/gateway.js";
import type { Io } from "../src/output.js";
import { TEST_CLIENT_ID, TEST_NOW, freePort, testAuth } from "./support/cli.js";
import { json, startHttpStub, type HttpHandler, type HttpStub, type RecordedRequest } from "./support/http-stub.js";
import { failingKeychain, memoryKeychain } from "./support/keychain.js";

const ACCOUNTS = "/trading/v1/options/accounts";
const stubs: HttpStub[] = [];

async function gateway(handler: HttpHandler): Promise<HttpStub> {
  const stub = await startHttpStub(handler);
  stubs.push(stub);
  return stub;
}

async function failure(promise: Promise<unknown>): Promise<CliError> {
  const error = await promise.catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(CliError);
  return error as CliError;
}

function fakeIo(): Io & { err: () => string } {
  let err = "";
  return {
    stdout: { write: () => true },
    stderr: { write: (text: string) => (err += text) },
    isTTY: false,
    err: () => err,
  };
}

afterEach(async () => {
  for (const stub of stubs.splice(0)) await stub.close();
});

describe("gateway requests", () => {
  test("[CRED-005] sends the token as a bearer header with the client ID", async () => {
    const stub = await gateway((_request, response) => json(response, 200, { accounts: [] }));
    await gatewayRequest(testAuth({ apiBaseUrl: stub.url }), { method: "GET", path: ACCOUNTS, token: "tok-1", timeoutMs: 2_000 });
    expect(stub.requests).toHaveLength(1);
    const [request] = stub.requests;
    expect(request?.method).toBe("GET");
    expect(request?.path).toBe(ACCOUNTS);
    expect(request?.headers.authorization).toBe("Bearer tok-1");
    expect(request?.headers["deriv-app-id"]).toBe(TEST_CLIENT_ID);
  });

  test("[AUTH-010] maps 401 to exit 3 and says to sign in again", async () => {
    const stub = await gateway((_request, response) => json(response, 401, {}));
    const error = await failure(
      gatewayRequest(testAuth({ apiBaseUrl: stub.url }), { method: "GET", path: ACCOUNTS, token: "tok-1", timeoutMs: 2_000 }),
    );
    expect(error.exitCode).toBe(3);
    expect(error.message).toContain("deriv auth login");
  });

  test("[AUTH-010] maps 403 to exit 4 and names the scope from WWW-Authenticate", async () => {
    const stub = await gateway((_request, response) =>
      json(response, 403, {}, { "WWW-Authenticate": 'Bearer error="insufficient_scope", scope="account_manage"' }),
    );
    const error = await failure(
      gatewayRequest(testAuth({ apiBaseUrl: stub.url }), { method: "GET", path: ACCOUNTS, token: "tok-1", timeoutMs: 2_000 }),
    );
    expect(error.exitCode).toBe(4);
    expect(error.message).toContain("account_manage");
  });

  test("[AUTH-010] suggests signing in again for a scope sign-in asks for", async () => {
    for (const scope of ["trade", "account_manage"]) {
      const stub = await gateway((_request, response) =>
        json(response, 403, {}, { "WWW-Authenticate": `Bearer error="insufficient_scope", scope="${scope}"` }),
      );
      const error = await failure(
        gatewayRequest(testAuth({ apiBaseUrl: stub.url }), { method: "GET", path: ACCOUNTS, token: "tok-1", timeoutMs: 2_000 }),
      );
      expect(error.message).toBe(`Your token is missing the ${scope} scope. Run \`deriv auth login\` to sign in again.`);
    }
  });

  test("[AUTH-010] names another scope from a 403 without suggesting a command", async () => {
    const stub = await gateway((_request, response) =>
      json(response, 403, {}, { "WWW-Authenticate": 'Bearer error="insufficient_scope", scope="payments"' }),
    );
    const error = await failure(
      gatewayRequest(testAuth({ apiBaseUrl: stub.url }), { method: "GET", path: ACCOUNTS, token: "tok-1", timeoutMs: 2_000 }),
    );
    expect(error.exitCode).toBe(4);
    expect(error.message).toContain("payments");
    expect(error.message).not.toContain("deriv auth login");
  });

  test("[AUTH-010] [NOSCOPE-002] names every scope a 403 lists, and drops one that isn't a scope or holds the token", async () => {
    const cases: [string, string][] = [
      ["trade account_manage", "Your token is missing the trade and account_manage scopes. Run `deriv auth login` to sign in again."],
      ["trade payments read", "Your token is missing the trade, payments and read scopes."],
      ["trade <b> tok-1", "Your token is missing the trade scope. Run `deriv auth login` to sign in again."],
    ];
    for (const [scope, message] of cases) {
      const stub = await gateway((_request, response) =>
        json(response, 403, {}, { "WWW-Authenticate": `Bearer error="insufficient_scope", scope="${scope}"` }),
      );
      const error = await failure(
        gatewayRequest(testAuth({ apiBaseUrl: stub.url }), { method: "GET", path: ACCOUNTS, token: "tok-1", timeoutMs: 2_000 }),
      );
      expect(error.exitCode, scope).toBe(4);
      expect(error.message, scope).toBe(message);
    }
  });

  test("[AUTH-010] [NOSCOPE-001] maps a 403 that names no scope to exit 4 and a refused request", async () => {
    const replies: [string, Record<string, string>][] = [
      ["no header", {}],
      ["no usable scope", { "WWW-Authenticate": 'Bearer error="insufficient_scope", scope="<b> tok-1"' }],
    ];
    for (const [label, headers] of replies) {
      const stub = await gateway((_request, response) => json(response, 403, {}, headers));
      const error = await failure(
        gatewayRequest(testAuth({ apiBaseUrl: stub.url }), { method: "GET", path: ACCOUNTS, token: "tok-1", timeoutMs: 2_000 }),
      );
      expect(error.exitCode, label).toBe(4);
      expect(error.message, label).toBe("The Deriv API refused the request (HTTP 403).");
      const io = fakeIo();
      reportError(error, "json", io);
      const reported = JSON.parse(io.err()).error;
      expect(reported.code, label).toBe("forbidden");
      expect(reported.exitCode, label).toBe(4);
      expect(reported.message, label).toBe("The Deriv API refused the request (HTTP 403).");
    }
  });

  test("[AUTH-010] maps another non-2xx reply to exit 1 with the status and reply text", async () => {
    const stub = await gateway((_request, response) => json(response, 500, {}));
    const error = await failure(
      gatewayRequest(testAuth({ apiBaseUrl: stub.url }), { method: "GET", path: ACCOUNTS, token: "tok-1", timeoutMs: 2_000 }),
    );
    expect(error).toBeInstanceOf(GatewayStatusError);
    expect((error as GatewayStatusError).status).toBe(500);
    expect(error.exitCode).toBe(1);
    expect(error.message).toBe("The Deriv API returned HTTP 500: {}");
  });

  const plain = (status: number, body: string) => (_request: RecordedRequest, response: ServerResponse) =>
    response.writeHead(status, { "Content-Type": "text/plain" }).end(body);
  const get = (url: string, token = "tok-1") =>
    failure(gatewayRequest(testAuth({ apiBaseUrl: url }), { method: "GET", path: ACCOUNTS, token, timeoutMs: 2_000 }));

  test("[AUTH-010] puts the reply text on one line", async () => {
    const stub = await gateway(plain(502, "Bad gateway\n  upstream timed out\n"));
    const error = await get(stub.url);
    expect(error.exitCode).toBe(1);
    expect(error.message).toBe("The Deriv API returned HTTP 502: Bad gateway upstream timed out");
    expect((error as GatewayStatusError).status).toBe(502);
  });

  test("[AUTH-010] removes control and format characters from the reply text", async () => {
    const stub = await gateway(plain(502, "\u001b[2Kbad‮gateway"));
    const error = await get(stub.url);
    expect(error.message).toBe("The Deriv API returned HTTP 502: [2Kbadgateway");
  });

  test("[AUTH-010] gives the status alone when the reply text is only control characters", async () => {
    const stub = await gateway(plain(502, "\u001b\u0007‮"));
    const error = await get(stub.url);
    expect(error.message).toBe("The Deriv API returned HTTP 502.");
  });

  test("[AUTH-010] cuts a long reply text to 200 characters ending with …", async () => {
    const stub = await gateway(plain(500, "x".repeat(500)));
    const error = await get(stub.url);
    const text = error.message.slice("The Deriv API returned HTTP 500: ".length);
    expect(text).toHaveLength(200);
    expect(text).toBe(`${"x".repeat(199)}…`);
  });

  test("[AUTH-010] cuts on code points, leaving no lone surrogate", async () => {
    for (const [body, shown] of [
      [`${"a".repeat(198)}😀😀`, `${"a".repeat(198)}😀😀`],
      [`${"a".repeat(198)}😀😀😀`, `${"a".repeat(198)}😀…`],
    ] as const) {
      const stub = await gateway(plain(500, body));
      const error = await get(stub.url);
      const text = error.message.slice("The Deriv API returned HTTP 500: ".length);
      expect(text).toBe(shown);
      expect(() => encodeURIComponent(text)).not.toThrow();
    }
  });

  test("[AUTH-010] keeps the reply text out when the token is split by a zero-width character", async () => {
    const token = "tok-SECRET-1";
    const stub = await gateway(plain(502, `upstream saw tok-SEC\u200bRET-1 here`));
    const error = await get(stub.url, token);
    expect(error.message).toBe("The Deriv API returned HTTP 502.");
    expect(error.message).not.toContain("SEC");
  });

  test("[AUTH-010] keeps the reply text out when it holds a session URL", async () => {
    const stub = await gateway(plain(502, "upstream error for wss://example.test/ws?otp=abc123"));
    const error = await get(stub.url);
    expect(error.message).toBe("The Deriv API returned HTTP 502.");
  });

  test("[AUTH-010] keeps the reply text out when it holds a JSON-escaped session URL", async () => {
    const stub = await gateway(plain(502, "upstream error for wss:\\/\\/example.test\\/ws"));
    const error = await get(stub.url);
    expect(error.message).toBe("The Deriv API returned HTTP 502.");
  });

  test("[AUTH-010] keeps the reply text out when it holds an otp key with no error object", async () => {
    const stub = await gateway(plain(502, '{"data":{"otp":"9f8e"}}'));
    const error = await get(stub.url);
    expect(error.message).toBe("The Deriv API returned HTTP 502.");
  });

  test("[AUTH-010] keeps the reply text out when it holds a URL-encoded session URL", async () => {
    const stub = await gateway(plain(502, "wss%3A%2F%2Fws.derivws.com%2Fws%3Fotp%3Dabc123"));
    const error = await get(stub.url);
    expect(error.message).toBe("The Deriv API returned HTTP 502.");
  });

  test("[AUTH-010] keeps the reply text out when it holds otp inside a longer key", async () => {
    const stub = await gateway(plain(502, '{"data":{"otp_token":"9f8e"}}'));
    const error = await get(stub.url);
    expect(error.message).toBe("The Deriv API returned HTTP 502.");
  });

  test("[AUTH-010] keeps the reply text out when the token is split by a line break", async () => {
    const token = "tok-SECRET-1";
    const stub = await gateway(plain(500, "upstream saw tok-SEC\nRET-1 here"));
    const error = await get(stub.url, token);
    expect(error.message).toBe("The Deriv API returned HTTP 500.");
    expect(error.message).not.toContain("SEC");
    expect(error.message).not.toContain("RET");
  });

  test("[AUTH-010] keeps the reply text out when it holds the token, as it is or JSON-escaped", async () => {
    for (const [body, token] of [
      ["upstream saw tok-SECRET-1 here", "tok-SECRET-1"],
      ['{"seen":"tok\\"Q"}', 'tok"Q'],
    ] as const) {
      const stub = await gateway(plain(500, body));
      const error = await get(stub.url, token);
      expect(error.message).toBe("The Deriv API returned HTTP 500.");
    }
  });

  test("[AUTH-010] an empty or whitespace-only body names only the status", async () => {
    for (const body of ["", "  \n\t \n"]) {
      const stub = await gateway(plain(500, body));
      const error = await get(stub.url);
      expect(error.message).toBe("The Deriv API returned HTTP 500.");
      expect((error as GatewayStatusError).status).toBe(500);
    }
  });

  test("[AUTH-010] an API error body keeps its code and message and carries the status", async () => {
    const stub = await gateway((_request, response) => json(response, 404, { errors: [{ code: "NotFound", message: "No accounts." }] }));
    const error = await get(stub.url);
    expect(error).toBeInstanceOf(GatewayStatusError);
    expect((error as GatewayStatusError).status).toBe(404);
    expect(error.code).toBe("api_error");
    expect(error.apiCode).toBe("NotFound");
    expect(error.message).toBe("No accounts.");
  });

  test("[AUTH-010] exits 1 naming the host when it can't connect", async () => {
    const apiBaseUrl = `http://127.0.0.1:${await freePort()}`;
    const error = await failure(gatewayRequest(testAuth({ apiBaseUrl }), { method: "GET", path: ACCOUNTS, token: "tok-1", timeoutMs: 2_000 }));
    expect(error.exitCode).toBe(1);
    expect(error.message).toContain(new URL(apiBaseUrl).host);
  });

  test("[AUTH-010] exits 1 when no reply arrives in time", async () => {
    const stub = await gateway(() => {});
    const error = await failure(gatewayRequest(testAuth({ apiBaseUrl: stub.url }), { method: "GET", path: ACCOUNTS, token: "tok-1", timeoutMs: 50 }));
    expect(error.exitCode).toBe(1);
    expect(error.message).toContain("No reply");
  });

  test("[AUTH-008] fails naming DERIV_CLI_CLIENT_ID and sends nothing with no client ID", async () => {
    const stub = await gateway((_request, response) => json(response, 200, {}));
    const error = await failure(
      gatewayRequest(testAuth({ apiBaseUrl: stub.url, clientId: undefined }), { method: "GET", path: ACCOUNTS, token: "tok-1", timeoutMs: 2_000 }),
    );
    expect(error.exitCode).toBe(1);
    expect(error.message).toContain("DERIV_CLI_CLIENT_ID");
    expect(stub.requests).toHaveLength(0);
  });
});

describe("gateway requests with a method and body", () => {
  const post = (url: string, token = "tok-1") =>
    gatewayRequest(testAuth({ apiBaseUrl: url }), { method: "POST", path: ACCOUNTS, token, timeoutMs: 2_000, body: { account_type: "demo" } });

  test("[AUTH-010] a POST sends the JSON body with the content type, bearer token and client ID", async () => {
    const stub = await gateway((_request, response) => json(response, 201, { data: [{}] }));
    await post(stub.url);
    const [request] = stub.requests;
    expect(request?.method).toBe("POST");
    expect(request?.path).toBe(ACCOUNTS);
    expect(request?.headers["content-type"]).toBe("application/json");
    expect(request?.headers.authorization).toBe("Bearer tok-1");
    expect(request?.headers["deriv-app-id"]).toBe(TEST_CLIENT_ID);
    expect(JSON.parse(request?.body ?? "")).toEqual({ account_type: "demo" });
  });

  test("[AUTH-010] a 403 to a POST names the account_manage scope", async () => {
    const stub = await gateway((_request, response) =>
      json(response, 403, {}, { "WWW-Authenticate": 'Bearer error="insufficient_scope", scope="account_manage"' }),
    );
    const error = await failure(post(stub.url));
    expect(error.exitCode).toBe(4);
    expect(error.message).toBe("Your token is missing the account_manage scope. Run `deriv auth login` to sign in again.");
  });

  test("[AUTH-010] an API error body becomes api_error with its code, from an errors list or an error object", async () => {
    const cases: [unknown, string, string][] = [
      [
        { errors: [{ code: "DuplicateAccount", message: "You already have a demo account." }] },
        "DuplicateAccount",
        "You already have a demo account.",
      ],
      [{ error: { code: "X", message: "m" } }, "X", "m"],
    ];
    for (const [body, apiCode, message] of cases) {
      const stub = await gateway((_request, response) => json(response, 400, body));
      const error = await failure(post(stub.url));
      expect(error.exitCode).toBe(1);
      expect(error.code).toBe("api_error");
      expect(error.apiCode).toBe(apiCode);
      expect(error.message).toBe(message);
    }
  });

  test("[AUTH-033] an API error body with an empty or blank message gets the fixed message and keeps its code and status", async () => {
    for (const status of [400, 500]) {
      for (const message of ["", "   ", "\u200B"]) {
        for (const body of [{ errors: [{ code: "InvalidInput", message }] }, { error: { code: "BadRequest", message } }]) {
          const stub = await gateway((_request, response) => json(response, status, body));
          const error = await failure(post(stub.url));
          expect(error.exitCode).toBe(1);
          expect(error.code).toBe("api_error");
          expect(error.message).toBe("The Deriv API returned an error.");
          expect(error.apiCode).toBe("errors" in body ? "InvalidInput" : "BadRequest");
          expect((error as GatewayStatusError).status).toBe(status);
        }
      }
    }
  });

  test("[AUTH-010] [AUTH-033] an API error body with an empty message and a blank code omits the code", async () => {
    const stub = await gateway((_request, response) => json(response, 400, { error: { code: "   ", message: "" } }));
    const error = await failure(post(stub.url));
    expect(error.message).toBe("The Deriv API returned an error.");
    expect(error.apiCode).toBeUndefined();
  });

  test("[AUTH-010] an API error that echoes the token gets a fixed message", async () => {
    const stub = await gateway((_request, response) => json(response, 400, { errors: [{ code: "Bad", message: "bad token tok-SECRET-1" }] }));
    const error = await failure(post(stub.url, "tok-SECRET-1"));
    expect(error.message).toBe("The Deriv API returned an error.");
    expect(error.apiCode).toBe("Bad");
  });

  test("[AUTH-010] an API error that mentions a session URL gets a fixed message and keeps its code", async () => {
    const message = "upstream failed for wss://ws.derivws.com/ws/demo?otp=abc123";
    for (const body of [{ error: { code: "InternalServerError", message } }, { errors: [{ code: "InternalServerError", message }] }]) {
      const stub = await gateway((_request, response) => json(response, 500, body));
      const error = await failure(post(stub.url));
      expect(error.message).toBe("The Deriv API returned an error.");
      expect(error.message).not.toContain("wss://");
      expect(error.message).not.toContain("abc123");
      expect(error.code).toBe("api_error");
      expect(error.apiCode).toBe("InternalServerError");
      expect((error as GatewayStatusError).status).toBe(500);
    }
  });

  test("[AUTH-010] an API error with a JSON-escaped session URL gets a fixed message", async () => {
    const stub = await gateway((_request, response) =>
      json(response, 500, { error: { code: "X", message: "upstream failed for wss:\\/\\/ws.derivws.com\\/ws" } }),
    );
    const error = await failure(post(stub.url));
    expect(error.message).toBe("The Deriv API returned an error.");
    expect(error.apiCode).toBe("X");
  });

  test("[AUTH-010] an API error that mentions otp, also split by a format character, gets a fixed message and keeps its code", async () => {
    for (const message of ["upstream sent otp_token 9f8e", "upstream sent o​tp 9f8e"]) {
      const stub = await gateway((_request, response) => json(response, 500, { error: { code: "X", message } }));
      const error = await failure(post(stub.url));
      expect(error.message).toBe("The Deriv API returned an error.");
      expect(error.code).toBe("api_error");
      expect(error.apiCode).toBe("X");
    }
  });

  test("[AUTH-010] a 500 with an empty or non-JSON body names the status", async () => {
    for (const [body, message] of [
      ["", "The Deriv API returned HTTP 500."],
      ["not json", "The Deriv API returned HTTP 500: not json"],
    ]) {
      const stub = await gateway((_request, response) => json(response, 500, body));
      const error = await failure(post(stub.url));
      expect(error.exitCode).toBe(1);
      expect(error.message).toBe(message);
    }
  });
});

describe("gateway data", () => {
  const credential = (source: FoundCredential["source"], accessToken = "tok-1"): FoundCredential => ({
    accessToken,
    expiresAt: null,
    scopes: ["trade", "account_manage"],
    environment: "staging",
    source,
  });
  const get = (url: string, found: FoundCredential) =>
    gatewayData(testAuth({ apiBaseUrl: url }), found, { method: "GET", path: ACCOUNTS, timeoutMs: 2_000 });

  test("[CRED-003] a 401 on a stored token says to sign in and never names DERIV_TOKEN", async () => {
    const stub = await gateway((_request, response) => json(response, 401, {}));
    for (const source of ["keychain", "file"] as const) {
      const stored = await failure(get(stub.url, credential(source)));
      expect(stored.exitCode, source).toBe(3);
      expect(stored.message, source).toContain("deriv auth login");
      expect(stored.message, source).not.toContain("DERIV_TOKEN");
    }
  });

  test("[CRED-003] a 200 returns data with numbers kept as their text", async () => {
    const stub = await gateway((_request, response) => json(response, 200, '{"data":[{"account_id":"DOT1","balance":10000.00}]}'));
    const data = await get(stub.url, credential("file"));
    expect(JSON.stringify(data)).toBe('[{"account_id":"DOT1","balance":10000.00}]');
  });

  test("[CRED-003] a 200 that isn't a JSON object gives the unreadable-reply error", async () => {
    for (const body of ["not json", "[]", '"text"']) {
      const stub = await gateway((_request, response) => json(response, 200, body));
      const error = await failure(get(stub.url, credential("file")));
      expect(error.exitCode).toBe(1);
      expect(error.message).toBe("The Deriv API sent a reply that the CLI can't read.");
    }
  });
});

describe("gatewayPublic", () => {
  test("[GAPI-009] no reply within the timeout gives the no-reply message", async () => {
    const stub = await gateway(() => {});
    const error = await failure(gatewayPublic(testAuth({ apiBaseUrl: stub.url }), { path: "/v1/health", timeoutMs: 200 }));
    expect(error.exitCode).toBe(1);
    expect(error.message).toBe("No reply from the Deriv API within 0.2 seconds.");
  });

  test("[GAPI-009] sends no Authorization or Deriv-App-ID and returns the status and text", async () => {
    const stub = await gateway((_request, response) => response.writeHead(200, { "Content-Type": "text/plain" }).end("OK"));
    const reply = await gatewayPublic(testAuth({ apiBaseUrl: stub.url, clientId: undefined }), { path: "/v1/health", timeoutMs: 2_000 });
    expect(reply).toEqual({ status: 200, body: "OK" });
    expect(stub.requests[0]?.headers.authorization).toBeUndefined();
    expect(stub.requests[0]?.headers["deriv-app-id"]).toBeUndefined();
  });

  test("[GAPI-009] a status that isn't 2xx exits 1 naming it", async () => {
    const stub = await gateway((_request, response) => json(response, 503, {}));
    const error = await failure(gatewayPublic(testAuth({ apiBaseUrl: stub.url }), { path: "/v1/health", timeoutMs: 2_000 }));
    expect(error.message).toBe("The Deriv API returned HTTP 503.");
  });

  test.each([
    [401, 3],
    [403, 4],
  ])("[GAPI-009] %i exits %i with a fixed message and no sign-in advice", async (status, exitCode) => {
    const stub = await gateway((_request, response) => json(response, status, {}));
    const error = await failure(gatewayPublic(testAuth({ apiBaseUrl: stub.url }), { path: "/v1/health", timeoutMs: 2_000 }));
    expect(error.exitCode).toBe(exitCode);
    expect(error.message).toBe(`The Deriv API refused the request (HTTP ${status}).`);
    expect(stub.requests[0]?.headers.authorization).toBeUndefined();
  });
});

describe("gateway redirects", () => {
  async function redirecting(): Promise<{ stub: HttpStub; other: HttpStub }> {
    const other = await gateway((_request, response) => response.writeHead(200, { "Content-Type": "text/plain" }).end("another site"));
    const stub = await gateway((_request, response) => response.writeHead(302, { Location: `${other.url}/elsewhere` }).end());
    return { stub, other };
  }

  test("[GAPI-009] gatewayPublic refuses a redirect to another origin with the connect error", async () => {
    const { stub, other } = await redirecting();
    const error = await failure(gatewayPublic(testAuth({ apiBaseUrl: stub.url }), { path: "/v1/health", timeoutMs: 2_000 }));
    expect(error.exitCode).toBe(1);
    expect(error.message).toBe(`Could not connect to the Deriv API at ${new URL(stub.url).host}.`);
    expect(other.requests).toHaveLength(0);
  });

  test("[GAPI-009] gatewayData refuses a redirect to another origin with the connect error", async () => {
    const { stub, other } = await redirecting();
    const found: FoundCredential = {
      accessToken: "tok-1",
      expiresAt: null,
      scopes: ["trade", "account_manage"],
      environment: "staging",
      source: "file",
    };
    const error = await failure(gatewayData(testAuth({ apiBaseUrl: stub.url }), found, { method: "GET", path: ACCOUNTS, timeoutMs: 2_000 }));
    expect(error.exitCode).toBe(1);
    expect(error.message).toBe(`Could not connect to the Deriv API at ${new URL(stub.url).host}.`);
    expect(other.requests).toHaveLength(0);
  });
});

describe("token refresh in gateway data", () => {
  const iso = (offsetMs: number) => new Date(TEST_NOW + offsetMs).toISOString();
  const ROTATED = { access_token: "at-2", expires_in: 3600, refresh_token: "rt-2", token_type: "Bearer" };
  const stored = (extra: object = {}) => ({
    accessToken: "at-1",
    expiresAt: iso(-1000),
    refreshToken: "rt-1",
    refreshExpiresAt: iso(86_400_000),
    scopes: ["trade", "account_manage", "offline_access"],
    environment: "staging" as const,
    ...extra,
  });
  const found = (extra: object = {}): FoundCredential => ({ ...stored(extra), source: "keychain" });

  async function authServer(status = 200, body: unknown = ROTATED): Promise<HttpStub> {
    return gateway((request, response) => (request.path === "/oauth2/token" ? json(response, status, body) : json(response, 404, {})));
  }

  function setup(auth: HttpStub, api: HttpStub, entry: object = stored()) {
    const keychain = memoryKeychain({ staging: JSON.stringify(entry) });
    return { keychain, auth: testAuth({ apiBaseUrl: api.url, authBaseUrl: auth.url, issuer: auth.url, keychain }) };
  }

  const tokenRequests = (server: HttpStub) => server.requests.filter((request) => request.path === "/oauth2/token");
  const get = (context: { auth: ReturnType<typeof testAuth> }, credential: FoundCredential) =>
    gatewayData(context.auth, credential, { method: "GET", path: ACCOUNTS, timeoutMs: 2_000 });

  test("[AUTH-030] refreshes an expired access token and stores the rotated tokens before calling the gateway", async () => {
    const auth = await authServer();
    let storedWhenCalled: unknown;
    const keychain = memoryKeychain({ staging: JSON.stringify(stored()) });
    const api = await gateway((_request, response) => {
      storedWhenCalled = JSON.parse(keychain.entries.get("staging") ?? "null");
      json(response, 200, '{"data":[]}');
    });
    const context = { keychain, auth: testAuth({ apiBaseUrl: api.url, authBaseUrl: auth.url, issuer: auth.url, keychain }) };
    const credential = found();
    await get(context, credential);
    expect(tokenRequests(auth)).toHaveLength(1);
    expect(Object.fromEntries(new URLSearchParams(tokenRequests(auth)[0]?.body))).toEqual({
      grant_type: "refresh_token",
      refresh_token: "rt-1",
      client_id: TEST_CLIENT_ID,
    });
    expect(api.requests.map((request) => request.headers.authorization)).toEqual(["Bearer at-2"]);
    expect(storedWhenCalled).toMatchObject({ accessToken: "at-2", refreshToken: "rt-2" });
    expect(credential).toMatchObject({ accessToken: "at-2", refreshToken: "rt-2", source: "keychain" });
  });

  test("[AUTH-030] refreshes an access token within 60 seconds of expiry, and not one further out", async () => {
    const auth = await authServer();
    const api = await gateway((_request, response) => json(response, 200, '{"data":[]}'));
    const near = setup(auth, api, stored({ expiresAt: iso(30_000) }));
    await get(near, found({ expiresAt: iso(30_000) }));
    expect(api.requests.map((request) => request.headers.authorization)).toEqual(["Bearer at-2"]);
    const far = setup(auth, api, stored({ expiresAt: iso(120_000) }));
    await get(far, found({ expiresAt: iso(120_000) }));
    expect(api.requests.map((request) => request.headers.authorization)).toEqual(["Bearer at-2", "Bearer at-1"]);
    expect(tokenRequests(auth)).toHaveLength(1);
  });

  test("[AUTH-030] a 401 refreshes once, stores the rotated tokens and retries with the new access token", async () => {
    const auth = await authServer();
    const api = await gateway((request, response) =>
      request.headers.authorization === "Bearer at-1" ? json(response, 401, {}) : json(response, 200, '{"data":[]}'),
    );
    const live = stored({ expiresAt: iso(3_600_000) });
    const context = setup(auth, api, live);
    await get(context, found({ expiresAt: iso(3_600_000) }));
    expect(api.requests.map((request) => request.headers.authorization)).toEqual(["Bearer at-1", "Bearer at-2"]);
    expect(tokenRequests(auth)).toHaveLength(1);
    expect(JSON.parse(context.keychain.entries.get("staging") ?? "")).toMatchObject({ accessToken: "at-2", refreshToken: "rt-2" });
  });

  test("[AUTH-030] a second 401 exits 3 without refreshing again", async () => {
    const auth = await authServer();
    const api = await gateway((_request, response) => json(response, 401, {}));
    const context = setup(auth, api, stored({ expiresAt: iso(3_600_000) }));
    const error = await failure(get(context, found({ expiresAt: iso(3_600_000) })));
    expect(error.exitCode).toBe(3);
    expect(error.message).toBe("Your sign-in isn't valid or has expired. Run `deriv auth login`.");
    expect(api.requests).toHaveLength(2);
    expect(tokenRequests(auth)).toHaveLength(1);
  });

  test("[AUTH-030] a 401 with no stored refresh token exits 3 and sends nothing to the auth server", async () => {
    const auth = await authServer();
    const api = await gateway((_request, response) => json(response, 401, {}));
    const plain = { accessToken: "at-1", expiresAt: null, scopes: ["trade"], environment: "staging" as const };
    const context = setup(auth, api, plain);
    const error = await failure(get(context, { ...plain, source: "keychain" }));
    expect(error.exitCode).toBe(3);
    expect(api.requests).toHaveLength(1);
    expect(auth.requests).toHaveLength(0);
  });

  test("[AUTH-022] a credential that isn't stored yet is never refreshed: a 401 exits 3 after one request", async () => {
    const auth = await authServer();
    const api = await gateway((_request, response) => json(response, 401, {}));
    const context = setup(auth, api);
    const unstored = stored({ expiresAt: iso(-1000) });
    const error = await failure(gatewayData(context.auth, unstored, { method: "GET", path: ACCOUNTS, timeoutMs: 2_000 }));
    expect(error.exitCode).toBe(3);
    expect(api.requests).toHaveLength(1);
    expect(auth.requests).toHaveLength(0);
  });

  test("[AUTH-031] a refused refresh exits 3 and the gateway gets no request", async () => {
    const auth = await authServer(400, { error: "invalid_grant" });
    const api = await gateway((_request, response) => json(response, 200, '{"data":[]}'));
    const context = setup(auth, api);
    const error = await failure(get(context, found()));
    expect(error.exitCode).toBe(3);
    expect(api.requests).toHaveLength(0);
    expect(JSON.parse(context.keychain.entries.get("staging") ?? "")).toMatchObject({ accessToken: "at-1", refreshToken: "rt-1" });
  });

  test("[AUTH-031] a failing auth server exits 1, keeps the stored tokens and doesn't send the stale access token", async () => {
    const auth = await authServer(503, {});
    const api = await gateway((_request, response) => json(response, 200, '{"data":[]}'));
    const context = setup(auth, api);
    const error = await failure(get(context, found()));
    expect(error.exitCode).toBe(1);
    expect(api.requests).toHaveLength(0);
    expect(JSON.parse(context.keychain.entries.get("staging") ?? "")).toMatchObject({ accessToken: "at-1", refreshToken: "rt-1" });
  });

  test("[CRED-004] an API error or status text that holds the old or rotated access or refresh token gets a fixed message", async () => {
    const auth = await authServer();
    for (const secret of ["at-1", "rt-1", "at-2", "rt-2"]) {
      const api = await gateway((_request, response) =>
        _request.method === "GET" ? json(response, 500, { error: { code: "X", message: `bad ${secret}` } }) : json(response, 500, `bad ${secret}`),
      );
      const context = setup(auth, api);
      const credential = found();
      const error = await failure(get(context, credential));
      expect(error.message, secret).toBe("The Deriv API returned an error.");
      expect(error.apiCode, secret).toBe("X");
      const text = await failure(gatewayData(context.auth, credential, { method: "POST", path: ACCOUNTS, timeoutMs: 2_000 }));
      expect(text.message, secret).toBe("The Deriv API returned HTTP 500.");
    }
  });

  test("[AUTH-030] a refreshed 30-second access token isn't refreshed again before the next request", async () => {
    const auth = await authServer(200, { ...ROTATED, expires_in: 30 });
    const api = await gateway((_request, response) => json(response, 200, '{"data":[]}'));
    const context = setup(auth, api);
    const credential = found();
    await get(context, credential);
    await get(context, credential);
    expect(tokenRequests(auth)).toHaveLength(1);
    expect(api.requests.map((request) => request.headers.authorization)).toEqual(["Bearer at-2", "Bearer at-2"]);
  });

  test("[CRED-002] a keychain sign-in refreshed while the keychain can't be reached goes to the file with the warning on the command's stderr", async () => {
    const auth = await authServer();
    const api = await gateway((_request, response) => json(response, 200, '{"data":[]}'));
    const keychain = failingKeychain({ set: "unreachable" }, { staging: JSON.stringify(stored()) });
    const context = testAuth({ apiBaseUrl: api.url, authBaseUrl: auth.url, issuer: auth.url, keychain });
    let stderr = "";
    await gatewayData(context, found(), {
      method: "GET",
      path: ACCOUNTS,
      timeoutMs: 2_000,
      stderr: { write: (text: string) => void (stderr += text) },
    });
    expect(stderr).toBe(`Warning: no OS keychain is available, so your token is stored in ${credentialsPath(context)}.\n`);
  });

  test("[CRED-004] heldSecrets lists the current tokens and those a refresh replaced", async () => {
    const auth = await authServer();
    const api = await gateway((_request, response) => json(response, 200, '{"data":[]}'));
    const context = setup(auth, api);
    const credential = found();
    expect(heldSecrets(credential).sort()).toEqual(["at-1", "rt-1"]);
    await get(context, credential);
    expect(heldSecrets(credential).sort()).toEqual(["at-1", "at-2", "rt-1", "rt-2"]);
  });

  test("[AUTH-030] [CRED-004] an abort while the refresh reply is read keeps the stored pair on the credential before the request ends", async () => {
    const controller = new AbortController();
    const auth = await gateway((request, response) => {
      if (request.path !== "/oauth2/token") return json(response, 404, {});
      response.writeHead(200, { "Content-Type": "application/json" });
      response.flushHeaders();
      setTimeout(() => {
        controller.abort(new Error("stopped"));
        setTimeout(() => response.end(JSON.stringify(ROTATED)), 50);
      }, 50);
    });
    const api = await gateway((_request, response) => json(response, 200, '{"data":[]}'));
    const context = setup(auth, api);
    const credential = found();
    const request = gatewayData(context.auth, credential, { method: "GET", path: ACCOUNTS, timeoutMs: 2_000, signal: controller.signal });
    await expect(request).rejects.toThrow("stopped");
    expect(JSON.parse(context.keychain.entries.get("staging") ?? "")).toMatchObject({ accessToken: "at-2", refreshToken: "rt-2" });
    expect(credential).toMatchObject({ accessToken: "at-2", refreshToken: "rt-2" });
    expect(heldSecrets(credential).sort()).toEqual(["at-1", "at-2", "rt-1", "rt-2"]);
    expect(api.requests).toHaveLength(0);
  });
});

describe("percent-encoded secrets in gateway errors", () => {
  const encodedToken = "tok%2DSECRET%2D1";
  const failWith = (status: number, body: unknown) =>
    gateway((_request, response) => json(response, status, body)).then((stub) =>
      failure(gatewayRequest(testAuth({ apiBaseUrl: stub.url }), { method: "GET", path: ACCOUNTS, token: "tok-SECRET-1", timeoutMs: 2_000 })),
    );

  test.each([encodedToken, "50% o%74p", "wss%3A%2F%2Fexample.test", "bad 50% tok%2DSECRET%2D1"])(
    "[GAPI-010] hides an error message holding %j and keeps a clean apiCode",
    async (leak) => {
      const error = await failWith(400, { errors: [{ code: "InvalidToken", message: `bad ${leak}` }] });
      expect(error.message).toBe("The Deriv API returned an error.");
      expect(error.apiCode).toBe("InvalidToken");
    },
  );

  test("[GAPI-010] keeps a clean message with a stray percent sign", async () => {
    const error = await failWith(400, { error: { code: "InvalidAmount", message: "Payout is 50% too high." } });
    expect(error.message).toBe("Payout is 50% too high.");
    expect(error.apiCode).toBe("InvalidAmount");
  });

  test("[ASES-005] gives the status alone for reply text holding a percent-encoded token or session", async () => {
    for (const leak of [encodedToken, "o%74p"]) {
      const stub = await gateway((_request, response) => response.writeHead(502, { "Content-Type": "text/plain" }).end(`bad ${leak}`));
      const error = await failure(
        gatewayRequest(testAuth({ apiBaseUrl: stub.url }), { method: "GET", path: ACCOUNTS, token: "tok-SECRET-1", timeoutMs: 2_000 }),
      );
      expect(error.message, leak).toBe("The Deriv API returned HTTP 502.");
    }
  });

  test("[ASES-005] gives the status alone for a percent-encoded session URL with a zero-width space in wss", async () => {
    const stub = await gateway((_request, response) =>
      response.writeHead(502, { "Content-Type": "text/plain" }).end("bad w%E2%80%8Bss%3A%2F%2Fexample.test%2Fws%2Fdemo"),
    );
    const error = await failure(
      gatewayRequest(testAuth({ apiBaseUrl: stub.url }), { method: "GET", path: ACCOUNTS, token: "tok-SECRET-1", timeoutMs: 2_000 }),
    );
    expect(error.message).toBe("The Deriv API returned HTTP 502.");
  });

  test("[ASES-005] keeps reply text with a stray percent sign", async () => {
    const stub = await gateway((_request, response) => response.writeHead(502, { "Content-Type": "text/plain" }).end("50% of upstream down"));
    const error = await failure(
      gatewayRequest(testAuth({ apiBaseUrl: stub.url }), { method: "GET", path: ACCOUNTS, token: "tok-SECRET-1", timeoutMs: 2_000 }),
    );
    expect(error.message).toBe("The Deriv API returned HTTP 502: 50% of upstream down");
  });
});
