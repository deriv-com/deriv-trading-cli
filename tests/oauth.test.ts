import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createServer, connect, Server, type Socket } from "node:net";
import type { ServerResponse } from "node:http";
import { networkInterfaces } from "node:os";
import { afterEach, describe, expect, test, vi } from "vitest";
import type { AuthContext } from "../src/context.js";
import type { Credential } from "../src/credentials.js";
import { CliError } from "../src/errors.js";
import { KeychainError } from "../src/keychain.js";
import { refreshTokenGrant } from "../src/oauth.js";
import { TEST_CLIENT_ID, TEST_NOW, canListen, cli, freePort, startCli, testAuth } from "./support/cli.js";
import { json, startHttpStub, type HttpHandler, type HttpStub } from "./support/http-stub.js";
import { failingKeychain, memoryKeychain, unavailableKeychain } from "./support/keychain.js";

const NO_WS = "ws://127.0.0.1:1";
const WAITING = "Waiting for you to sign in in the browser… Press Ctrl+C to cancel.\n";
const STAGING_HINT =
  WAITING +
  "If the browser shows an error instead of the Deriv sign-in page, check that the app allows the redirect http://127.0.0.1/deriv-trading-cli/callback and the requested scopes.\n";
const OLD_CALLBACK_PORT = 28743;
const RISK =
  "You could lose all the money in your trading accounts. Only keep what you\n" +
  "can afford to lose. This is not investment advice.\n" +
  "Risk disclosure: https://deriv.com/terms-and-conditions/risk-disclosure\n";
const TOKEN_REPLY = { access_token: "tok-1", expires_in: 3600, scope: "trade", token_type: "Bearer" };
const stubs: HttpStub[] = [];
const ipv6 = await canListen("::1");

interface Page {
  status: number;
  contentType: string | null;
  csp: string | null;
  referrerPolicy: string | null;
  url: URL;
  body: string;
}

/** An auth server whose `/oauth2/auth` redirects to the `redirect_uri` with a code and the received state, and whose `/oauth2/revoke` replies `revokeStatus` unless `onRevoke` handles it. */
async function authServer(
  tokenStatus = 200,
  tokenBody: unknown = TOKEN_REPLY,
  onToken?: HttpHandler,
  revokeStatus = 200,
  onRevoke?: HttpHandler,
): Promise<HttpStub> {
  const stub = await startHttpStub((request, response, incoming) => {
    if (request.path === "/oauth2/auth") {
      const location = new URL(request.query.get("redirect_uri") ?? "");
      location.search = new URLSearchParams({ code: "code-1", state: request.query.get("state") ?? "" }).toString();
      response.writeHead(302, { Location: location.toString() }).end();
    } else if (request.path === "/oauth2/token") {
      if (onToken) onToken(request, response, incoming);
      else json(response, tokenStatus, tokenBody);
    } else if (request.path === "/oauth2/revoke") {
      if (onRevoke) onRevoke(request, response, incoming);
      else json(response, revokeStatus, {});
    } else {
      json(response, 404, {});
    }
  });
  stubs.push(stub);
  return stub;
}

async function gateway(status = 200): Promise<HttpStub> {
  const stub = await startHttpStub((_request, response) => json(response, status, { accounts: [] }));
  stubs.push(stub);
  return stub;
}

/** A fake browser: follows the authorisation URL to the callback, after `before` and with `change` applied to it. */
function fakeBrowser(options: { change?: (callback: URL) => void; before?: (callback: URL) => Promise<void> } = {}) {
  const opened: string[] = [];
  const pages: Page[] = [];
  let visit: Promise<void> = Promise.resolve();
  const follow = async (url: string) => {
    const redirect = await fetch(url, { redirect: "manual" });
    const callback = new URL(redirect.headers.get("location") ?? "");
    callback.hostname = "127.0.0.1";
    await options.before?.(callback);
    options.change?.(callback);
    const page = await fetch(callback);
    pages.push({
      status: page.status,
      contentType: page.headers.get("content-type"),
      csp: page.headers.get("content-security-policy"),
      referrerPolicy: page.headers.get("referrer-policy"),
      url: callback,
      body: await page.text(),
    });
  };
  const openBrowser = async (url: string) => {
    opened.push(url);
    visit = follow(url);
  };
  return { opened, pages, openBrowser, visited: () => visit };
}

/** The page's visible text: its title and body, with tags removed and whitespace collapsed. */
function text(html: string): string {
  return html
    .replace(/<(style|script|svg)\b[\s\S]*?<\/\1>/g, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Runs the page's inline script with a fake `location` at `url`, returning the URL it puts in the history entry. */
function replacedUrl(html: string, url: URL): string | undefined {
  const script = /<script>([\s\S]*?)<\/script>/.exec(html)?.[1] ?? "";
  let replaced: string | undefined;
  const history = { replaceState: (_state: unknown, _unused: string, next: string) => void (replaced = next) };
  new Function("history", "location", script)(history, { pathname: url.pathname, search: url.search, href: url.href });
  return replaced;
}

/** The port the listener got from the OS, read from the `redirect_uri` of the authorisation URL. */
function redirectPort(authorisationUrl: string): number {
  return Number(new URL(new URL(authorisationUrl).searchParams.get("redirect_uri") ?? "").port);
}

/** One attempt to bind `port` on `host`: the server when it bound, else the error code of the failed bind. */
async function occupy(host: string, port: number): Promise<{ server?: Server; code?: string }> {
  const server = createServer();
  const code = await new Promise<string | undefined>((resolve) => {
    server.once("error", (error: NodeJS.ErrnoException) => resolve(error.code ?? "UNKNOWN"));
    server.listen(port, host, () => resolve(undefined));
  });
  if (code === undefined) return { server };
  server.close();
  return { code };
}

/** Resolves with the error code of a connection to `host` at `port`, or undefined when it connects. */
function connectError(host: string, port: number): Promise<string | undefined> {
  return new Promise((resolve) => {
    const socket = connect({ port, host });
    socket.once("connect", () => {
      socket.destroy();
      resolve(undefined);
    });
    socket.once("error", (error: NodeJS.ErrnoException) => resolve(error.code));
  });
}

async function signIn(argv: string[], auth: Partial<AuthContext>) {
  const run = startCli(["auth", "login", ...argv, "--output", "json"], NO_WS, { auth });
  const code = await run.done;
  return { code, stdout: run.stdout(), stderr: run.stderr(), auth: run.auth };
}

afterEach(async () => {
  for (const stub of stubs.splice(0)) await stub.close();
});

describe("browser sign-in", () => {
  test("[AUTH-002] opens the authorisation URL with PKCE and the redirect on 127.0.0.1 at the bound port", async () => {
    const server = await authServer();
    const browser = fakeBrowser();
    const result = await signIn([], { authBaseUrl: server.url, issuer: server.url, openBrowser: browser.openBrowser });
    expect(result.code).toBe(0);
    const url = new URL(browser.opened[0] ?? "");
    expect(url.origin + url.pathname).toBe(`${server.url}/oauth2/auth`);
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      response_type: "code",
      client_id: TEST_CLIENT_ID,
      redirect_uri: expect.stringMatching(/^http:\/\/127\.0\.0\.1:[1-9]\d*\/deriv-trading-cli\/callback$/),
      scope: "trade account_manage offline_access",
      code_challenge_method: "S256",
    });
    expect(url.searchParams.get("state")).toMatch(/^[\w-]{16,}$/);
    expect(url.searchParams.get("code_challenge")).toMatch(/^[\w-]{43}$/);
  });

  test("[AUTH-002] sends the code and a verifier that hashes to the challenge", async () => {
    const server = await authServer();
    const browser = fakeBrowser();
    const result = await signIn([], { authBaseUrl: server.url, issuer: server.url, openBrowser: browser.openBrowser });
    expect(result.code).toBe(0);
    const challenge = new URL(browser.opened[0] ?? "").searchParams.get("code_challenge");
    const token = server.requests.find((request) => request.path === "/oauth2/token");
    expect(token?.method).toBe("POST");
    expect(token?.headers["content-type"]).toContain("application/x-www-form-urlencoded");
    const form = new URLSearchParams(token?.body);
    expect(form.get("grant_type")).toBe("authorization_code");
    expect(form.get("code")).toBe("code-1");
    expect(form.get("redirect_uri")).toBe(new URL(browser.opened[0] ?? "").searchParams.get("redirect_uri"));
    expect(form.get("redirect_uri")).toMatch(/^http:\/\/127\.0\.0\.1:[1-9]\d*\/deriv-trading-cli\/callback$/);
    expect(form.get("client_id")).toBe(TEST_CLIENT_ID);
    expect(
      createHash("sha256")
        .update(form.get("code_verifier") ?? "")
        .digest("base64url"),
    ).toBe(challenge);
  });

  test("[AUTH-002] stores the token with its scopes and expiry and prints the status record", async () => {
    const server = await authServer();
    const keychain = memoryKeychain();
    const browser = fakeBrowser();
    const result = await signIn([], { authBaseUrl: server.url, issuer: server.url, openBrowser: browser.openBrowser, keychain });
    expect(result.code).toBe(0);
    const expiresAt = new Date(TEST_NOW + 3_600_000).toISOString();
    expect(JSON.parse(keychain.entries.get("staging") ?? "")).toEqual({
      accessToken: "tok-1",
      expiresAt,
      issuedAt: new Date(TEST_NOW).toISOString(),
      scopes: ["trade"],
      environment: "staging",
    });
    expect(JSON.parse(result.stdout)).toMatchObject({ signedIn: true, environment: "staging", source: "keychain", scopes: ["trade"], expiresAt });
  });

  test.each([
    ["production", "Signed in to Deriv\n"],
    ["staging", "Signed in to Deriv (staging)\n"],
  ] as const)("[AUTH-018] a %s browser sign-in lists the accounts once and prints the summary", async (environment, heading) => {
    const server = await authServer();
    const accounts = '{"data":[{"account_id":"DOT90000001","account_type":"demo","status":"active","currency":"USD"}]}';
    const api = await startHttpStub((_request, response) => json(response, 200, accounts));
    stubs.push(api);
    const browser = fakeBrowser();
    const run = startCli(["auth", "login", "--output", "table"], NO_WS, {
      auth: { environment, authBaseUrl: server.url, issuer: server.url, apiBaseUrl: api.url, openBrowser: browser.openBrowser },
    });
    expect(await run.done).toBe(0);
    expect(
      run.stdout().startsWith(heading + "This CLI can trade on your accounts, including real money.\n  Default account:     DOT90000001 (demo)\n"),
    ).toBe(true);
    expect(run.stdout().endsWith(RISK)).toBe(true);
    expect(api.requests.map((request) => [request.method, request.path, request.headers.authorization])).toEqual([
      ["GET", "/trading/v1/options/accounts", "Bearer tok-1"],
    ]);
  });

  test("[AUTH-018] when the account list fails after a browser sign-in, the token stays stored and the summary says to list the accounts", async () => {
    const server = await authServer();
    const api = await gateway(500);
    const keychain = memoryKeychain();
    const auth = { authBaseUrl: server.url, issuer: server.url, apiBaseUrl: api.url, keychain };
    const table = startCli(["auth", "login", "--output", "table"], NO_WS, { auth: { ...auth, openBrowser: fakeBrowser().openBrowser } });
    expect(await table.done).toBe(0);
    expect(keychain.entries.has("staging")).toBe(true);
    expect(table.stdout()).toContain("  Default account:     unknown. Run `deriv accounts list` to see your accounts.\n");
    const result = await signIn([], { ...auth, openBrowser: fakeBrowser().openBrowser });
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ signedIn: true, default_account: null });
  });

  test("[AUTH-002] stores the requested scopes when the token reply has none", async () => {
    const server = await authServer(200, { access_token: "tok-1", token_type: "Bearer" });
    const keychain = memoryKeychain();
    const browser = fakeBrowser();
    const result = await signIn([], { authBaseUrl: server.url, issuer: server.url, openBrowser: browser.openBrowser, keychain });
    expect(result.code).toBe(0);
    expect(JSON.parse(keychain.entries.get("staging") ?? "")).toMatchObject({
      scopes: ["trade", "account_manage", "offline_access"],
      expiresAt: null,
    });
  });

  test.each([
    [
      "a scope that is, wraps or sits in the token",
      "tok-SECRET-1",
      "trade tok-SECRET-1 prefix-tok-SECRET-1 SECRET account_manage",
      ["trade", "account_manage"],
    ],
    ["a non-scope-shaped name", "tok-SECRET-1", 'trade tok%2DSECRET%2D1 tok"1 account_manage', ["trade", "account_manage"]],
    ["a future scope", "tok-1", "trade account_manage offline_access", ["trade", "account_manage", "offline_access"]],
  ])("[AUTH-026] keeps only safe scope names: %s", async (_label, accessToken, scope, kept) => {
    const server = await authServer(200, { access_token: accessToken, expires_in: 3600, scope, token_type: "Bearer" });
    const keychain = memoryKeychain();
    const result = await signIn([], { authBaseUrl: server.url, issuer: server.url, openBrowser: fakeBrowser().openBrowser, keychain });
    expect(result.code).toBe(0);
    expect(JSON.parse(keychain.entries.get("staging") ?? "").scopes).toEqual(kept);
    expect(JSON.parse(result.stdout).scopes).toEqual(kept);
    expect(result.stdout).not.toContain(accessToken);
  });

  test("[AUTH-002] exits 1 naming the OAuth error and stores nothing when the token endpoint refuses", async () => {
    const server = await authServer(400, { error: "invalid_grant", error_description: "<script>x</script>" });
    const keychain = memoryKeychain();
    const browser = fakeBrowser();
    const result = await signIn([], { authBaseUrl: server.url, issuer: server.url, openBrowser: browser.openBrowser, keychain });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("invalid_grant");
    expect(result.stderr).not.toContain("script");
    expect(keychain.entries.size).toBe(0);
    await browser.visited();
    expect(browser.pages[0]?.body).toContain("Sign-in failed");
  });

  test("[AUTH-002] doesn't follow a redirect from the token endpoint, and exits 1 as if it couldn't connect", async () => {
    const elsewhere = await authServer();
    const server = await authServer(200, TOKEN_REPLY, (_request, response) =>
      response.writeHead(307, { Location: `${elsewhere.url}/oauth2/token` }).end(),
    );
    const keychain = memoryKeychain();
    const browser = fakeBrowser();
    const result = await signIn([], { authBaseUrl: server.url, issuer: server.url, openBrowser: browser.openBrowser, keychain });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain(`Could not connect to the Deriv sign-in server at ${new URL(server.url).host}.`);
    expect(elsewhere.requests).toHaveLength(0);
    expect(keychain.entries.size).toBe(0);
  });
});

describe("scopes", () => {
  test("[AUTH-003] sign-in asks for trade, account_manage and offline_access, in that order", async () => {
    const server = await authServer();
    const browser = fakeBrowser();
    const result = await signIn([], { authBaseUrl: server.url, issuer: server.url, openBrowser: browser.openBrowser });
    expect(result.code).toBe(0);
    expect(new URL(browser.opened[0] ?? "").searchParams.get("scope")).toBe("trade account_manage offline_access");
  });
});

describe("callback listener", () => {
  test("[AUTH-004] answers other paths with 404 and still completes", async () => {
    const server = await authServer();
    const statuses: number[] = [];
    const browser = fakeBrowser({
      before: async (callback) => {
        statuses.push((await fetch(new URL("/favicon.ico", callback))).status);
        statuses.push((await fetch(new URL("/other?code=x", callback))).status);
      },
    });
    const result = await signIn([], { authBaseUrl: server.url, issuer: server.url, openBrowser: browser.openBrowser });
    expect(statuses).toEqual([404, 404]);
    expect(result.code).toBe(0);
  });

  test("[AUTH-004] answers a callback with another state with 404 and still completes", async () => {
    const server = await authServer();
    const keychain = memoryKeychain();
    let status: number | undefined;
    const browser = fakeBrowser({
      before: async (callback) => {
        status = (await fetch(new URL("/deriv-trading-cli/callback?state=not-yours", callback))).status;
      },
    });
    const result = await signIn([], { authBaseUrl: server.url, issuer: server.url, openBrowser: browser.openBrowser, keychain });
    expect(status).toBe(404);
    expect(result.code).toBe(0);
    await browser.visited();
    expect(browser.pages[0]?.body).toContain("You're signed in");
    expect(JSON.parse(keychain.entries.get("staging") ?? "")).toMatchObject({ accessToken: "tok-1" });
  });

  test("[AUTH-004] answers a callback on the old /callback path with 404 and still completes", async () => {
    const server = await authServer();
    let status: number | undefined;
    const browser = fakeBrowser({
      before: async (callback) => {
        const old = new URL("/callback", callback);
        old.search = new URLSearchParams({ code: "planted", state: callback.searchParams.get("state") ?? "" }).toString();
        status = (await fetch(old)).status;
      },
    });
    const result = await signIn([], { authBaseUrl: server.url, issuer: server.url, openBrowser: browser.openBrowser, loginTimeoutMs: 5_000 });
    expect(status).toBe(404);
    const tokenRequests = server.requests.filter((request) => request.path === "/oauth2/token");
    expect(tokenRequests.map((request) => new URLSearchParams(request.body).get("code"))).toEqual(["code-1"]);
    expect(result.code).toBe(0);
    await browser.visited();
    expect(browser.pages[0]?.body).toContain("You're signed in");
  });

  test("[AUTH-004] refuses a new connection once the matching callback has arrived", async () => {
    const browser = fakeBrowser();
    let refused: string | undefined;
    const server = await authServer(200, TOKEN_REPLY, (_request, response) => {
      void (async () => {
        refused = await connectError("127.0.0.1", redirectPort(browser.opened[0] ?? ""));
        json(response, 200, TOKEN_REPLY);
      })();
    });
    const result = await signIn([], { authBaseUrl: server.url, issuer: server.url, openBrowser: browser.openBrowser });
    expect(result.code).toBe(0);
    await browser.visited();
    expect(browser.pages[0]?.body).toContain("You're signed in");
    expect(refused).toBe("ECONNREFUSED");
  });

  test("[AUTH-004] answers a request whose path doesn't parse with 404 and still completes", async () => {
    const server = await authServer();
    let reply = "";
    const browser = fakeBrowser({
      before: async (callback) => {
        reply = await new Promise<string>((resolve, reject) => {
          let received = "";
          const socket = connect({ port: Number(callback.port), host: "127.0.0.1" }, () =>
            socket.write("GET // HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n"),
          );
          socket.setEncoding("utf8");
          socket.on("data", (chunk: string) => (received += chunk));
          socket.once("end", () => resolve(received));
          socket.once("error", reject);
        });
      },
    });
    const result = await signIn([], { authBaseUrl: server.url, issuer: server.url, openBrowser: browser.openBrowser });
    expect(reply).toMatch(/^HTTP\/1\.1 404 /);
    expect(result.code).toBe(0);
    await browser.visited();
    expect(browser.pages[0]?.body).toContain("You're signed in");
  });

  test("[AUTH-004] times out, frees the port and stores nothing when no callback arrives", async () => {
    const keychain = memoryKeychain();
    let port = 0;
    const result = await signIn([], { openBrowser: async (url) => void (port = redirectPort(url)), loginTimeoutMs: 100, keychain });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("timed out");
    expect(keychain.entries.size).toBe(0);
    expect(port).toBeGreaterThan(0);
    const server = createServer();
    await new Promise<void>((resolve, reject) => server.once("error", reject).listen(port, "127.0.0.1", resolve));
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  async function signsInWhileBusy(host: string): Promise<void> {
    const { server: busy, code } = await occupy(host, OLD_CALLBACK_PORT);
    try {
      expect(busy !== undefined || code === "EADDRINUSE").toBe(true);
      const server = await authServer();
      const browser = fakeBrowser();
      const result = await signIn([], { authBaseUrl: server.url, issuer: server.url, openBrowser: browser.openBrowser });
      expect(result.code).toBe(0);
      const port = redirectPort(browser.opened[0] ?? "");
      expect(port).toBeGreaterThan(0);
      expect(port).not.toBe(OLD_CALLBACK_PORT);
    } finally {
      await new Promise<void>((resolve) => (busy ? busy.close(() => resolve()) : resolve()));
    }
  }

  test("[AUTH-004] signs in on an OS-picked 127.0.0.1 port when port 28743 is busy on 127.0.0.1", () => signsInWhileBusy("127.0.0.1"));

  test.skipIf(!ipv6)("[AUTH-004] signs in on an OS-picked 127.0.0.1 port when port 28743 is busy on ::1", () => signsInWhileBusy("::1"));

  test("[AUTH-004] exits 1 naming the error code and opens no browser when 127.0.0.1 can't be bound", async () => {
    const server = await authServer();
    const browser = fakeBrowser();
    const originalListen = Server.prototype.listen;
    const listen = vi.spyOn(Server.prototype, "listen").mockImplementation(function (this: Server, ...args: unknown[]) {
      if (args[0] !== 0 || args[1] !== "127.0.0.1") return Reflect.apply(originalListen, this, args) as Server;
      queueMicrotask(() => this.emit("error", Object.assign(new Error("listen EACCES"), { code: "EACCES" })));
      return this;
    } as typeof Server.prototype.listen);
    try {
      const keychain = memoryKeychain();
      const result = await signIn([], { authBaseUrl: server.url, issuer: server.url, openBrowser: browser.openBrowser, keychain });
      expect(result.code).toBe(1);
      expect(result.stderr).toContain("The sign-in can't listen on 127.0.0.1 (EACCES).");
      expect(browser.opened).toEqual([]);
      expect(keychain.entries.size).toBe(0);
    } finally {
      listen.mockRestore();
    }
  });

  test("[AUTH-004] completes when the browser drops the connection while the token request waits", async () => {
    let socket: Socket | undefined;
    const server = await authServer(200, TOKEN_REPLY, (_request, response) => {
      socket?.destroy();
      setTimeout(() => json(response, 200, TOKEN_REPLY), 100);
    });
    const keychain = memoryKeychain();
    let port = 0;
    const openBrowser = async (url: string) => {
      port = redirectPort(url);
      const redirect = await fetch(url, { redirect: "manual" });
      const callback = new URL(redirect.headers.get("location") ?? "");
      socket = connect({ port: Number(callback.port), host: "127.0.0.1" }, () =>
        socket?.write(`GET ${callback.pathname}${callback.search} HTTP/1.1\r\nHost: localhost\r\n\r\n`),
      );
      socket.on("error", () => {});
    };
    const result = await signIn([], { authBaseUrl: server.url, issuer: server.url, openBrowser, keychain });
    expect(result.code).toBe(0);
    expect(JSON.parse(keychain.entries.get("staging") ?? "")).toMatchObject({ accessToken: "tok-1" });
    expect(socket?.destroyed).toBe(true);
    const again = createServer();
    await new Promise<void>((resolve, reject) => again.once("error", reject).listen(port, "127.0.0.1", resolve));
    await new Promise<void>((resolve) => again.close(() => resolve()));
  });

  test.skipIf(!ipv6)("[AUTH-004] refuses a connection to [::1] and still completes on 127.0.0.1", async () => {
    const server = await authServer();
    const keychain = memoryKeychain();
    let refused: string | undefined;
    const browser = fakeBrowser({
      before: async (callback) => {
        refused = await connectError("::1", Number(callback.port));
      },
    });
    const result = await signIn([], { authBaseUrl: server.url, issuer: server.url, openBrowser: browser.openBrowser, keychain });
    expect(result.code).toBe(0);
    expect(refused).toBe("ECONNREFUSED");
    await browser.visited();
    expect(browser.pages[0]?.body).toContain("You're signed in");
    expect(JSON.parse(keychain.entries.get("staging") ?? "")).toMatchObject({ accessToken: "tok-1" });
  });

  const external = Object.values(networkInterfaces())
    .flat()
    .find((address) => address && address.family === "IPv4" && !address.internal)?.address;

  test.skipIf(external === undefined)("[AUTH-004] refuses a non-loopback address", async () => {
    const server = await authServer();
    let refused: string | undefined;
    const browser = fakeBrowser({
      before: async (callback) => {
        refused = await new Promise<string | undefined>((resolve) => {
          const socket = connect({ port: Number(callback.port), host: external ?? "", timeout: 500 });
          socket.once("timeout", () => {
            socket.destroy();
            resolve("ETIMEDOUT");
          });
          socket.once("connect", () => {
            socket.destroy();
            resolve(undefined);
          });
          socket.once("error", (error: NodeJS.ErrnoException) => resolve(error.code));
        });
      },
    });
    const result = await signIn([], { authBaseUrl: server.url, issuer: server.url, openBrowser: browser.openBrowser, loginTimeoutMs: 5_000 });
    expect(result.code).toBe(0);
    expect(refused).toMatch(/^(ECONNREFUSED|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH)$/);
  });
});

describe("callback checks", () => {
  async function failedSignIn(change: (callback: URL) => void, loginTimeoutMs?: number) {
    const server = await authServer();
    const keychain = memoryKeychain();
    const browser = fakeBrowser({ change });
    const result = await signIn([], {
      authBaseUrl: server.url,
      issuer: server.url,
      openBrowser: browser.openBrowser,
      keychain,
      ...(loginTimeoutMs !== undefined && { loginTimeoutMs }),
    });
    await browser.visited();
    const tokenRequests = server.requests.filter((request) => request.path === "/oauth2/token");
    return { result, keychain, browser, tokenRequests };
  }

  test("[AUTH-005] refuses a callback whose state doesn't match", async () => {
    const { result, keychain, browser, tokenRequests } = await failedSignIn((callback) => callback.searchParams.set("state", "forged"), 300);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("timed out");
    expect(result.stderr).not.toContain("forged");
    expect(tokenRequests).toHaveLength(0);
    expect(keychain.entries.size).toBe(0);
    expect(browser.pages[0]).toMatchObject({ status: 404 });
    expect(browser.pages[0]?.body).not.toContain("You're signed in");
  });

  test("[AUTH-005] says the sign-in was denied or cancelled when the callback has an error", async () => {
    const { result, keychain, tokenRequests } = await failedSignIn((callback) => {
      callback.searchParams.delete("code");
      callback.searchParams.set("error", "access_denied");
    });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("denied or cancelled");
    expect(tokenRequests).toHaveLength(0);
    expect(keychain.entries.size).toBe(0);
  });

  test("[AUTH-005] refuses a callback from another issuer", async () => {
    const { result, tokenRequests } = await failedSignIn((callback) => callback.searchParams.set("iss", "https://evil.example"));
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("issuer");
    expect(result.stderr).not.toContain("evil.example");
    expect(tokenRequests).toHaveLength(0);
  });

  test("[AUTH-005] goes on to the token request when the issuer matches", async () => {
    const server = await authServer();
    const browser = fakeBrowser({ change: (callback) => callback.searchParams.set("iss", server.url) });
    const result = await signIn([], { authBaseUrl: server.url, issuer: server.url, openBrowser: browser.openBrowser });
    expect(result.code).toBe(0);
    expect(server.requests.some((request) => request.path === "/oauth2/token")).toBe(true);
  });

  test("[AUTH-005] refuses a callback with no code", async () => {
    const { result, tokenRequests } = await failedSignIn((callback) => callback.searchParams.delete("code"));
    expect(result.code).toBe(1);
    expect(tokenRequests).toHaveLength(0);
  });

  test("[AUTH-005] stops listening and stores nothing on Ctrl+C", async () => {
    const keychain = memoryKeychain();
    let opened!: (url: string) => void;
    const waiting = new Promise<string>((resolve) => (opened = resolve));
    const run = startCli(["auth", "login", "--output", "json"], NO_WS, {
      auth: { openBrowser: async (url) => opened(url), keychain, loginTimeoutMs: 10_000 },
    });
    const port = redirectPort(await waiting);
    run.interrupt();
    expect(await run.done).toBe(1);
    expect(run.stderr()).toContain("cancelled");
    expect(keychain.entries.size).toBe(0);
    await expect(fetch(`http://127.0.0.1:${port}/deriv-trading-cli/callback`)).rejects.toThrow();
  });

  test("[AUTH-005] Ctrl+C while the token request is waiting cancels the sign-in and stores nothing", async () => {
    const server = await authServer(200, TOKEN_REPLY, () => {});
    const keychain = memoryKeychain();
    const browser = fakeBrowser();
    const run = startCli(["auth", "login", "--output", "json"], NO_WS, {
      auth: { authBaseUrl: server.url, issuer: server.url, openBrowser: browser.openBrowser, keychain },
      timeoutMs: 30_000,
    });
    while (!server.requests.some((request) => request.path === "/oauth2/token")) await new Promise((resolve) => setTimeout(resolve, 5));
    run.interrupt();
    expect(await run.done).toBe(1);
    expect(run.stderr()).toContain("Sign-in was cancelled.");
    expect(keychain.entries.size).toBe(0);
    await browser.visited();
    expect(browser.pages[0]?.body).toContain("Sign-in failed");
  });

  test("[AUTH-005] when storing the token fails, the browser gets the failure page and the CLI exits 1 with the storing error", async () => {
    const server = await authServer();
    const keychain = failingKeychain({ set: "error" });
    const browser = fakeBrowser();
    const result = await signIn([], { authBaseUrl: server.url, issuer: server.url, openBrowser: browser.openBrowser, keychain });
    await browser.visited();
    expect(result.code).toBe(1);
    expect(JSON.parse(result.stderr.trimEnd().split("\n").at(-1) ?? "").error).toMatchObject({
      message: "The OS keychain couldn't complete the request.",
      exitCode: 1,
    });
    expect(result.stdout).toBe("");
    expect(browser.pages[0]?.body).toContain("Sign-in failed");
    expect(browser.pages[0]?.body).not.toContain("You're signed in");
    expect(keychain.calls).toEqual(["get", "set"]);
    expect(keychain.entries.size).toBe(0);
    expect(existsSync(join(result.auth.configDir, "credentials.json"))).toBe(false);
  });

  test("[AUTH-005] when storing the token fails, revokes it before the failure page and exits with the storing error", async () => {
    const server = await authServer();
    const keychain = failingKeychain({ set: "error" });
    const browser = fakeBrowser();
    const result = await signIn([], { authBaseUrl: server.url, issuer: server.url, openBrowser: browser.openBrowser, keychain });
    await browser.visited();
    expect(result.code).toBe(1);
    const revokes = server.requests.filter((request) => request.path === "/oauth2/revoke");
    expect(revokes).toHaveLength(1);
    expect(revokes[0]?.method).toBe("POST");
    expect(Object.fromEntries(new URLSearchParams(revokes[0]?.body))).toEqual({ token: "tok-1", client_id: TEST_CLIENT_ID });
    expect(result.stderr).not.toContain("revoked");
    expect(JSON.parse(result.stderr.trimEnd().split("\n").at(-1) ?? "").error).toMatchObject({
      message: "The OS keychain couldn't complete the request.",
      exitCode: 1,
    });
    expect(result.stdout).toBe("");
    expect(browser.pages[0]?.body).toContain("Sign-in failed");
    expect(keychain.entries.size).toBe(0);
    expect(existsSync(join(result.auth.configDir, "credentials.json"))).toBe(false);
  });

  test("[AUTH-005] when storing the token fails and revoking it fails too, warns and still exits with the storing error", async () => {
    const server = await authServer(200, TOKEN_REPLY, undefined, 503);
    const keychain = failingKeychain({ set: "error" });
    const browser = fakeBrowser();
    const result = await signIn([], { authBaseUrl: server.url, issuer: server.url, openBrowser: browser.openBrowser, keychain });
    await browser.visited();
    expect(result.code).toBe(1);
    expect(server.requests.filter((request) => request.path === "/oauth2/revoke")).toHaveLength(1);
    expect(result.stderr).toContain(
      "Warning: your token couldn't be revoked on the Deriv sign-in server, so it works until it expires. It's still deleted from this computer.\n",
    );
    expect(result.stderr).not.toContain("tok-1");
    expect(JSON.parse(result.stderr.trimEnd().split("\n").at(-1) ?? "").error).toMatchObject({
      message: "The OS keychain couldn't complete the request.",
      exitCode: 1,
    });
    expect(browser.pages[0]?.body).toContain("Sign-in failed");
    expect(keychain.entries.size).toBe(0);
  });

  test("[AUTH-005] Ctrl+C during the revoke that follows a failed store ends it at once, warns and exits with the cancelled error", async () => {
    const server = await authServer(200, TOKEN_REPLY, undefined, 200, () => {});
    const keychain = failingKeychain({ set: "error" });
    const browser = fakeBrowser();
    const run = startCli(["auth", "login", "--output", "json"], NO_WS, {
      auth: { authBaseUrl: server.url, issuer: server.url, openBrowser: browser.openBrowser, keychain },
      timeoutMs: 30_000,
    });
    while (!server.requests.some((request) => request.path === "/oauth2/revoke")) await new Promise((resolve) => setTimeout(resolve, 5));
    const interrupted = Date.now();
    run.interrupt();
    expect(await run.done).toBe(1);
    expect(Date.now() - interrupted).toBeLessThan(5_000);
    expect(run.stderr()).toContain(
      "Warning: your token couldn't be revoked on the Deriv sign-in server, so it works until it expires. It's still deleted from this computer.\n",
    );
    expect(JSON.parse(run.stderr().trimEnd().split("\n").at(-1) ?? "").error).toMatchObject({ message: "Sign-in was cancelled.", exitCode: 1 });
    expect(run.stderr()).not.toContain("tok-1");
    expect(keychain.entries.size).toBe(0);
    await browser.visited();
    expect(browser.pages[0]?.body).toContain("Sign-in failed");
  });

  test("[AUTH-005] Ctrl+C while the token is being stored still revokes it when storing fails, and exits with the cancelled error", async () => {
    const server = await authServer();
    const keychain = memoryKeychain();
    let storing!: () => void;
    const setCalled = new Promise<void>((resolve) => (storing = resolve));
    let failStore!: () => void;
    keychain.set = () =>
      new Promise<void>((_resolve, reject) => {
        failStore = () => reject(new KeychainError());
        storing();
      });
    const browser = fakeBrowser();
    const run = startCli(["auth", "login", "--output", "json"], NO_WS, {
      auth: { authBaseUrl: server.url, issuer: server.url, openBrowser: browser.openBrowser, keychain },
      timeoutMs: 30_000,
    });
    await setCalled;
    run.interrupt();
    failStore();
    expect(await run.done).toBe(1);
    const revokes = server.requests.filter((request) => request.path === "/oauth2/revoke");
    expect(revokes).toHaveLength(1);
    expect(new URLSearchParams(revokes[0]?.body).get("token")).toBe("tok-1");
    expect(JSON.parse(run.stderr().trimEnd().split("\n").at(-1) ?? "").error).toMatchObject({ message: "Sign-in was cancelled.", exitCode: 1 });
    expect(run.stderr()).not.toContain("tok-1");
    expect(keychain.entries.size).toBe(0);
  });

  test("[AUTH-005] a second Ctrl+C ends the revoke that follows a Ctrl+C during a failed store, warns and exits with the cancelled error", async () => {
    const server = await authServer(200, TOKEN_REPLY, undefined, 200, () => {});
    const keychain = memoryKeychain();
    let storing!: () => void;
    const setCalled = new Promise<void>((resolve) => (storing = resolve));
    let failStore!: () => void;
    keychain.set = () =>
      new Promise<void>((_resolve, reject) => {
        failStore = () => reject(new KeychainError());
        storing();
      });
    const browser = fakeBrowser();
    const run = startCli(["auth", "login", "--output", "json"], NO_WS, {
      auth: { authBaseUrl: server.url, issuer: server.url, openBrowser: browser.openBrowser, keychain },
      timeoutMs: 30_000,
    });
    await setCalled;
    run.interrupt();
    failStore();
    while (!server.requests.some((request) => request.path === "/oauth2/revoke")) await new Promise((resolve) => setTimeout(resolve, 5));
    const interrupted = Date.now();
    run.interrupt();
    expect(await run.done).toBe(1);
    expect(Date.now() - interrupted).toBeLessThan(5_000);
    expect(run.stderr()).toContain(
      "Warning: your token couldn't be revoked on the Deriv sign-in server, so it works until it expires. It's still deleted from this computer.\n",
    );
    expect(JSON.parse(run.stderr().trimEnd().split("\n").at(-1) ?? "").error).toMatchObject({ message: "Sign-in was cancelled.", exitCode: 1 });
    expect(run.stderr()).not.toContain("tok-1");
    expect(keychain.entries.size).toBe(0);
    await browser.visited();
    expect(browser.pages[0]?.body).toContain("Sign-in failed");
  });

  test("[AUTH-005] [CRED-007] Ctrl+C while login waits for another process's credentials.lock cancels the sign-in and revokes the new token", async () => {
    const server = await authServer();
    const api = await gateway();
    const { configDir } = testAuth();
    const lock = join(configDir, "credentials.lock");
    writeFileSync(lock, JSON.stringify({ pid: process.pid, ownerId: "other-process", acquiredAt: Date.now() }), { mode: 0o600 });
    const keychain = memoryKeychain();
    const browser = fakeBrowser();
    const run = startCli(["auth", "login", "--output", "json"], NO_WS, {
      auth: { authBaseUrl: server.url, issuer: server.url, apiBaseUrl: api.url, openBrowser: browser.openBrowser, keychain, configDir },
      timeoutMs: 30_000,
    });
    while (api.requests.length === 0) await new Promise((resolve) => setTimeout(resolve, 5));
    await new Promise((resolve) => setTimeout(resolve, 200));
    const interrupted = Date.now();
    run.interrupt();
    expect(await run.done).toBe(1);
    expect(Date.now() - interrupted).toBeLessThan(5_000);
    expect(JSON.parse(run.stderr().trimEnd().split("\n").at(-1) ?? "").error).toMatchObject({ message: "Sign-in was cancelled.", exitCode: 1 });
    const revokes = server.requests.filter((request) => request.path === "/oauth2/revoke");
    expect(revokes.map((request) => new URLSearchParams(request.body).get("token"))).toEqual(["tok-1"]);
    expect(run.stderr()).not.toContain("tok-1");
    expect(keychain.calls).not.toContain("set");
    expect(JSON.parse(readFileSync(lock, "utf8"))).toMatchObject({ ownerId: "other-process" });
    await browser.visited();
    expect(browser.pages[0]?.body).toContain("Sign-in failed");
  });

  test("[AUTH-005] Ctrl+C while the token is being stored doesn't undo a store that succeeds: exits 0, keeps the token and shows the success page", async () => {
    const server = await authServer();
    const keychain = memoryKeychain();
    const store = keychain.set;
    let storing!: () => void;
    const setCalled = new Promise<void>((resolve) => (storing = resolve));
    let finishStore!: () => void;
    keychain.set = (account, value) =>
      new Promise<void>((resolve, reject) => {
        finishStore = () => store(account, value).then(resolve, reject);
        storing();
      });
    const browser = fakeBrowser();
    const run = startCli(["auth", "login", "--output", "json"], NO_WS, {
      auth: { authBaseUrl: server.url, issuer: server.url, openBrowser: browser.openBrowser, keychain },
      timeoutMs: 30_000,
    });
    await setCalled;
    run.interrupt();
    finishStore();
    expect(await run.done).toBe(0);
    expect(keychain.entries.size).toBe(1);
    expect(server.requests.filter((request) => request.path === "/oauth2/revoke")).toHaveLength(0);
    await browser.visited();
    expect(browser.pages[0]?.body).toContain("You're signed in");
  });

  test("[AUTH-005] the success page is HTML that holds no code, state or token", async () => {
    const server = await authServer();
    const browser = fakeBrowser();
    const result = await signIn([], { authBaseUrl: server.url, issuer: server.url, openBrowser: browser.openBrowser });
    expect(result.code).toBe(0);
    await browser.visited();
    const state = new URL(browser.opened[0] ?? "").searchParams.get("state") ?? "";
    const page = browser.pages[0];
    expect(page?.status).toBe(200);
    expect(page?.contentType).toContain("text/html");
    expect(page?.body).toContain("signed in");
    for (const value of ["code-1", state, "tok-1"]) expect(page?.body).not.toContain(value);
  });
});

describe("account list at sign-in", () => {
  const REVOKE_WARNING =
    "Warning: your token couldn't be revoked on the Deriv sign-in server, so it works until it expires. It's still deleted from this computer.\n";
  const UNAUTHORIZED = "Your sign-in isn't valid or has expired. Run `deriv auth login`.";
  const REFUSED = "The Deriv API refused the request (HTTP 403).";

  async function accountGateway(handler: HttpHandler): Promise<HttpStub> {
    const stub = await startHttpStub(handler);
    stubs.push(stub);
    return stub;
  }

  const replying =
    (status: number, headers: Record<string, string> = {}): HttpHandler =>
    (_request, response) =>
      json(response, status, { accounts: [] }, headers);

  const revokesOf = (server: HttpStub) => server.requests.filter((request) => request.path === "/oauth2/revoke");

  const lastError = (stderr: string) =>
    JSON.parse(stderr.trimEnd().split("\n").at(-1) ?? "").error as { code: string; message: string; exitCode: number };

  const keychains: [string, () => ReturnType<typeof memoryKeychain>][] = [
    ["a working keychain", () => memoryKeychain()],
    ["no keychain", () => unavailableKeychain()],
  ];

  const rejections: [string, number, Record<string, string>, number, string, string][] = [
    ["401", 401, {}, 3, "unauthorized", UNAUTHORIZED],
    [
      "403 missing trade",
      403,
      { "WWW-Authenticate": 'Bearer error="insufficient_scope", scope="trade"' },
      4,
      "forbidden",
      "Your token is missing the trade scope. Run `deriv auth login` to sign in again.",
    ],
    [
      "403 missing trade and account_manage",
      403,
      { "WWW-Authenticate": 'Bearer error="insufficient_scope", scope="trade account_manage"' },
      4,
      "forbidden",
      "Your token is missing the trade and account_manage scopes. Run `deriv auth login` to sign in again.",
    ],
    [
      "403 missing payments",
      403,
      { "WWW-Authenticate": 'Bearer error="insufficient_scope", scope="payments"' },
      4,
      "forbidden",
      "Your token is missing the payments scope.",
    ],
    ["403 with no header", 403, {}, 4, "forbidden", REFUSED],
    ["403 echoing the token", 403, { "WWW-Authenticate": 'Bearer error="insufficient_scope", scope="tok-1"' }, 4, "forbidden", REFUSED],
  ];

  test("[AUTH-022] a 401 or 403 account list stores nothing, revokes the token, shows the failure page and exits 3 or 4", async () => {
    for (const [name, status, headers, exitCode, code, message] of rejections) {
      for (const [keychainName, makeKeychain] of keychains) {
        for (const format of ["table", "json"]) {
          const label = `${name}, ${keychainName}, ${format}`;
          const server = await authServer();
          const api = await accountGateway(replying(status, headers));
          const keychain = makeKeychain();
          const browser = fakeBrowser();
          const run = startCli(["auth", "login", "--output", format], NO_WS, {
            auth: { authBaseUrl: server.url, issuer: server.url, apiBaseUrl: api.url, openBrowser: browser.openBrowser, keychain },
          });
          expect(await run.done, label).toBe(exitCode);
          await browser.visited();
          expect(run.stdout(), label).toBe("");
          expect(keychain.entries.size, label).toBe(0);
          expect(
            keychain.calls.filter((call) => call === "set"),
            label,
          ).toEqual([]);
          expect(existsSync(join(run.auth.configDir, "credentials.json")), label).toBe(false);
          expect(run.stderr(), label).not.toMatch(/no OS keychain|tok-1|revoked/);
          if (format === "json") expect(lastError(run.stderr()), label).toEqual({ code, message, exitCode });
          else expect(run.stderr().trimEnd().split("\n").at(-1), label).toBe(`Error: ${message}`);
          const revokes = revokesOf(server);
          expect(revokes, label).toHaveLength(1);
          expect(revokes[0]?.method, label).toBe("POST");
          expect(Object.fromEntries(new URLSearchParams(revokes[0]?.body)), label).toEqual({ token: "tok-1", client_id: TEST_CLIENT_ID });
          expect(
            api.requests.map((request) => [request.method, request.path, request.headers.authorization]),
            label,
          ).toEqual([["GET", "/trading/v1/options/accounts", "Bearer tok-1"]]);
          expect(browser.pages[0]?.body, label).toContain("Sign-in failed");
          expect(browser.pages[0]?.body, label).not.toContain("You're signed in");
        }
      }
    }
  });

  test("[AUTH-022] when revoking fails after a 401 or 403, warns without the token before the error and still exits 3 or 4", async () => {
    for (const [status, exitCode] of [
      [401, 3],
      [403, 4],
    ] as const) {
      const server = await authServer(200, TOKEN_REPLY, undefined, 503);
      const api = await accountGateway(replying(status));
      const keychain = memoryKeychain();
      const browser = fakeBrowser();
      const result = await signIn([], {
        authBaseUrl: server.url,
        issuer: server.url,
        apiBaseUrl: api.url,
        openBrowser: browser.openBrowser,
        keychain,
      });
      await browser.visited();
      expect(result.code, String(status)).toBe(exitCode);
      expect(result.stdout, String(status)).toBe("");
      expect(revokesOf(server), String(status)).toHaveLength(1);
      expect(result.stderr, String(status)).toContain(REVOKE_WARNING);
      expect(result.stderr.indexOf(REVOKE_WARNING), String(status)).toBeLessThan(result.stderr.indexOf('{"error"'));
      expect(result.stderr, String(status)).not.toContain("tok-1");
      expect(lastError(result.stderr).exitCode, String(status)).toBe(exitCode);
      expect(keychain.entries.size, String(status)).toBe(0);
      expect(browser.pages[0]?.body, String(status)).toContain("Sign-in failed");
    }
  });

  test("[AUTH-022] a 404, a 500 or an unreachable gateway still stores the token, shows the success page and exits 0", async () => {
    const unreachable = `http://127.0.0.1:${await freePort()}`;
    const cases: [string, () => Promise<string>, string][] = [
      ["404", async () => (await accountGateway(replying(404))).url, "  Options accounts:    none yet."],
      [
        "500",
        async () => (await accountGateway(replying(500))).url,
        "  Default account:     unknown. Run `deriv accounts list` to see your accounts.\n",
      ],
      ["unreachable", async () => unreachable, "  Default account:     unknown. Run `deriv accounts list` to see your accounts.\n"],
    ];
    for (const [name, apiBaseUrl, line] of cases) {
      for (const [keychainName, makeKeychain] of keychains) {
        const label = `${name}, ${keychainName}`;
        const server = await authServer();
        const keychain = makeKeychain();
        const browser = fakeBrowser();
        const run = startCli(["auth", "login", "--output", "table"], NO_WS, {
          auth: { authBaseUrl: server.url, issuer: server.url, apiBaseUrl: await apiBaseUrl(), openBrowser: browser.openBrowser, keychain },
        });
        expect(await run.done, label).toBe(0);
        await browser.visited();
        expect(run.stdout(), label).toContain(line);
        expect(revokesOf(server), label).toHaveLength(0);
        expect(browser.pages[0]?.body, label).toContain("You're signed in");
        if (keychainName === "a working keychain") expect(keychain.entries.has("staging"), label).toBe(true);
        else expect(existsSync(join(run.auth.configDir, "credentials.json")), label).toBe(true);
      }
    }
  });

  test("[AUTH-022] an account list that times out still stores the token, shows the success page and exits 0", async () => {
    for (const [keychainName, makeKeychain] of keychains) {
      const stalled: ServerResponse[] = [];
      const server = await authServer();
      const api = await accountGateway((_request, response) => void stalled.push(response));
      const keychain = makeKeychain();
      const browser = fakeBrowser();
      try {
        const run = startCli(["auth", "login", "--output", "table"], NO_WS, {
          auth: { authBaseUrl: server.url, issuer: server.url, apiBaseUrl: api.url, openBrowser: browser.openBrowser, keychain },
          timeoutMs: 200,
        });
        expect(await run.done, keychainName).toBe(0);
        await browser.visited();
        expect(api.requests, keychainName).toHaveLength(1);
        expect(run.stdout(), keychainName).toContain("  Default account:     unknown. Run `deriv accounts list` to see your accounts.\n");
        expect(revokesOf(server), keychainName).toHaveLength(0);
        expect(browser.pages[0]?.body, keychainName).toContain("You're signed in");
        if (keychainName === "a working keychain") expect(keychain.entries.has("staging"), keychainName).toBe(true);
        else expect(existsSync(join(run.auth.configDir, "credentials.json")), keychainName).toBe(true);
      } finally {
        for (const response of stalled) response.destroy();
      }
    }
  });

  test("[AUTH-022] Ctrl+C while the account list waits ends it at once, revokes the token, stores nothing and exits 1", async () => {
    const server = await authServer();
    const api = await accountGateway(() => {});
    const keychain = memoryKeychain();
    const browser = fakeBrowser();
    const run = startCli(["auth", "login", "--output", "json"], NO_WS, {
      auth: { authBaseUrl: server.url, issuer: server.url, apiBaseUrl: api.url, openBrowser: browser.openBrowser, keychain },
      timeoutMs: 30_000,
    });
    while (api.requests.length === 0) await new Promise((resolve) => setTimeout(resolve, 5));
    const interrupted = Date.now();
    run.interrupt();
    expect(await run.done).toBe(1);
    expect(Date.now() - interrupted).toBeLessThan(5_000);
    expect(lastError(run.stderr())).toMatchObject({ message: "Sign-in was cancelled.", exitCode: 1 });
    expect(run.stderr()).not.toContain("tok-1");
    const revokes = revokesOf(server);
    expect(revokes).toHaveLength(1);
    expect(new URLSearchParams(revokes[0]?.body).get("token")).toBe("tok-1");
    expect(keychain.entries.size).toBe(0);
    expect(existsSync(join(run.auth.configDir, "credentials.json"))).toBe(false);
    await browser.visited();
    expect(browser.pages[0]?.body).toContain("Sign-in failed");
  });

  test("[AUTH-022] Ctrl+C while the revoke after a 401 or 403 waits ends it at once, warns and exits 1", async () => {
    for (const status of [401, 403]) {
      const server = await authServer(200, TOKEN_REPLY, undefined, 200, () => {});
      const api = await accountGateway(replying(status));
      const keychain = memoryKeychain();
      const browser = fakeBrowser();
      const run = startCli(["auth", "login", "--output", "json"], NO_WS, {
        auth: { authBaseUrl: server.url, issuer: server.url, apiBaseUrl: api.url, openBrowser: browser.openBrowser, keychain },
        timeoutMs: 30_000,
      });
      while (revokesOf(server).length === 0) await new Promise((resolve) => setTimeout(resolve, 5));
      const interrupted = Date.now();
      run.interrupt();
      expect(await run.done, String(status)).toBe(1);
      expect(Date.now() - interrupted, String(status)).toBeLessThan(5_000);
      expect(run.stderr(), String(status)).toContain(REVOKE_WARNING);
      expect(run.stderr(), String(status)).not.toContain("tok-1");
      expect(lastError(run.stderr()), String(status)).toMatchObject({ message: "Sign-in was cancelled.", exitCode: 1 });
      expect(keychain.entries.size, String(status)).toBe(0);
      await browser.visited();
      expect(browser.pages[0]?.body, String(status)).toContain("Sign-in failed");
    }
  });
});

describe("callback pages", () => {
  const CSP = "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:";

  async function page(tokenStatus: number) {
    const server = await authServer(tokenStatus, tokenStatus === 200 ? TOKEN_REPLY : { error: "invalid_grant" });
    const browser = fakeBrowser();
    await signIn([], { authBaseUrl: server.url, issuer: server.url, openBrowser: browser.openBrowser });
    await browser.visited();
    const shown = browser.pages[0];
    if (shown === undefined) throw new Error("No page.");
    return shown;
  }

  /** The page's status icon: the `aria-hidden` SVG after the logo. */
  const icon = (html: string) => /<svg class="icon" viewBox="0 0 64 64" aria-hidden="true">.*?<\/svg>/.exec(html)?.[0] ?? "";

  test("[AUTH-016] the success page shows the Deriv logo, a design-system green check, and the success copy", async () => {
    const shown = await page(200);
    expect(text(shown.body)).toBe("Deriv CLI CLI You're signed in You can close this tab and go back to your terminal.");
    expect(icon(shown.body)).toContain('fill="#008832"');
    expect(icon(shown.body)).not.toContain("#4BB4B3");
    expect(icon(shown.body)).not.toContain("#FF444F");
  });

  test("[AUTH-016] the failure page shows the Deriv logo, a coral cross, and the failure copy", async () => {
    const shown = await page(400);
    expect(text(shown.body)).toBe("Deriv CLI CLI Sign-in failed You can close this tab. Your terminal shows what went wrong.");
    expect(icon(shown.body)).toContain('fill="#FF444F"');
    expect(icon(shown.body)).not.toContain("#008832");
  });

  test("[AUTH-016] both pages show the coral Deriv mark as inline SVG beside CLI, with no API wordmark", async () => {
    for (const shown of [await page(200), await page(400)]) {
      const logo = /<svg class="logo"[^>]*>.*?<\/svg>/.exec(shown.body)?.[0] ?? "";
      expect(logo).toMatch(/^<svg class="logo" role="img" aria-label="Deriv" width="73" height="24" viewBox="0 0 73 24"/);
      expect(logo).not.toContain("xmlns");
      expect(logo.match(/fill="#FF444F"/g)).toHaveLength(1);
      expect(logo).not.toContain("currentColor");
      expect(logo).not.toContain("#181C25");
      expect(logo).not.toMatch(/clip-?path/i);
      expect(text(shown.body)).not.toContain("API");
      expect(/<body>[\s\S]*<\/body>/.exec(shown.body)?.[0]).not.toContain("API");
      expect(shown.body).toContain(".logo{display:block;width:73px;height:24px}");
      expect(shown.body).toContain(".brand{display:flex;align-items:baseline;justify-content:center;gap:4px;");
      expect(shown.body).toContain(".product{font-size:28px;line-height:1;font-weight:400;letter-spacing:0;color:var(--text)}");
      expect(shown.body).toContain(`<div class="brand">${logo}<span class="product">CLI</span></div>`);
      expect(shown.body.indexOf(logo)).toBeLessThan(shown.body.indexOf('class="icon"'));
      expect(shown.body.match(/aria-hidden="true"/g)).toHaveLength(1);
    }
  });

  test("[AUTH-016] both pages use the Deriv colours, with a dark theme", async () => {
    for (const shown of [await page(200), await page(400)]) {
      const style = /<style>([\s\S]*?)<\/style>/.exec(shown.body)?.[1] ?? "";
      const [light, dark] = style.split("@media (prefers-color-scheme:dark)");
      expect(light).toMatch(/--bg:#fff;--text:#181C25;/);
      expect(dark).toMatch(/--bg:#0E0E0E;--text:#fff;/);
      expect(style).toContain('font-family:"Inter",system-ui,-apple-system,"Segoe UI",Roboto,"Helvetica Neue",Arial,sans-serif');
      expect(style).not.toMatch(/@font-face/);
    }
  });

  test("[AUTH-016] the message sits on the page background with no box", async () => {
    for (const shown of [await page(200), await page(400)]) {
      const style = /<style>([\s\S]*?)<\/style>/.exec(shown.body)?.[1] ?? "";
      expect(style).not.toContain("box-shadow");
      expect(style).not.toMatch(/(^|[{;\s])border:/);
      expect(style).not.toMatch(/--card|--border|--shadow/);
      const main = /(?:^|\n)main\{([^}]*)\}/.exec(style)?.[1] ?? "";
      expect(main).toContain("max-width:440px");
      expect(main).not.toMatch(/background(?!:var\(--bg\))/);
      expect(main).not.toContain("border-radius");
    }
  });

  test("[AUTH-016] both pages are self-contained, centred, and have light and dark themes", async () => {
    for (const shown of [await page(200), await page(400)]) {
      expect(shown.body).not.toMatch(/https?:\/\//);
      expect(shown.body).not.toMatch(/<(link|img|iframe)\b|<script[^>]*\bsrc=|@import|url\(/i);
      expect(shown.body).toContain("prefers-color-scheme:dark");
      expect(shown.body).toContain("system-ui");
      expect(shown.body).toContain('name="viewport"');
      expect(shown.body).toMatch(/align-items:center;justify-content:center/);
      expect(shown.body).toContain("text-align:center");
    }
  });

  test("[AUTH-016] both pages are sent with the CSP and no referrer", async () => {
    for (const shown of [await page(200), await page(400)]) {
      expect(shown.csp).toBe(CSP);
      expect(shown.referrerPolicy).toBe("no-referrer");
    }
  });

  test("[AUTH-016] both pages remove the query string from the address bar and history", async () => {
    for (const shown of [await page(200), await page(400)]) {
      expect(shown.url.search).toContain("code=");
      expect(replacedUrl(shown.body, shown.url)).toBe("/deriv-trading-cli/callback");
    }
  });
});

describe("opening the browser", () => {
  test("[AUTH-006] prints the URL to stderr when the browser can't open, and still completes", async () => {
    const server = await authServer();
    const browser = fakeBrowser();
    const run = startCli(["auth", "login", "--output", "json"], NO_WS, {
      auth: {
        authBaseUrl: server.url,
        issuer: server.url,
        openBrowser: async () => {
          throw new Error("no browser");
        },
      },
    });
    let url: string | undefined;
    while (url === undefined) {
      await new Promise((resolve) => setTimeout(resolve, 5));
      url = /^Open this URL in your browser to sign in:\n(\S+)$/m.exec(run.stderr())?.[1];
    }
    await browser.openBrowser(url);
    expect(await run.done).toBe(0);
    expect(url.startsWith(`${server.url}/oauth2/auth?`)).toBe(true);
    expect(run.stdout()).not.toContain(url);
    expect(run.stderr()).toBe(`${STAGING_HINT}Open this URL in your browser to sign in:\n${url}\n${RISK}`);
  });

  test("[AUTH-006] writes the waiting lines before the browser opens, so they never follow the sign-in", async () => {
    let stderrAtTokenRequest: string | undefined;
    const started: { run?: ReturnType<typeof startCli> } = {};
    const server = await authServer(200, TOKEN_REPLY, (_request, response) => {
      stderrAtTokenRequest = started.run?.stderr();
      json(response, 200, TOKEN_REPLY);
    });
    const browser = fakeBrowser();
    const run = (started.run = startCli(["auth", "login", "--output", "table"], NO_WS, {
      auth: {
        authBaseUrl: server.url,
        issuer: server.url,
        openBrowser: async (url) => {
          await browser.openBrowser(url);
          await browser.visited();
        },
      },
    }));
    expect(await run.done).toBe(0);
    expect(stderrAtTokenRequest).toBe(STAGING_HINT);
    expect(run.stderr()).toBe(STAGING_HINT);
    expect(run.stdout()).toMatch(/^Signed in/);
  });

  test("[AUTH-006] doesn't write the URL to stdout when the browser opens", async () => {
    const server = await authServer();
    const browser = fakeBrowser();
    const result = await signIn([], { authBaseUrl: server.url, issuer: server.url, openBrowser: browser.openBrowser });
    expect(result.code).toBe(0);
    expect(result.stdout).not.toContain("oauth2");
    expect(result.stderr).not.toContain("oauth2");
  });

  test("[AUTH-006] in a staging build, says it's waiting for the browser sign-in, how to cancel and what to check if the browser shows an error", async () => {
    const server = await authServer();
    const browser = fakeBrowser();
    const result = await signIn([], { authBaseUrl: server.url, issuer: server.url, openBrowser: browser.openBrowser });
    expect(result.code).toBe(0);
    expect(result.stderr).toBe(`${STAGING_HINT}${RISK}`);
  });

  test("[AUTH-006] in a production build, says only that it's waiting for the browser sign-in and how to cancel", async () => {
    const server = await authServer();
    const browser = fakeBrowser();
    const result = await signIn([], {
      environment: "production",
      authBaseUrl: server.url,
      issuer: server.url,
      openBrowser: browser.openBrowser,
    });
    expect(result.code).toBe(0);
    expect(result.stderr).toBe(`${WAITING}${RISK}`);
  });
});

describe("token destination", () => {
  test("[CRED-005] the auth server never gets the token, and the gateway gets it as a bearer header", async () => {
    const server = await authServer();
    const api = await gateway();
    const keychain = memoryKeychain();
    const browser = fakeBrowser();
    const auth = { authBaseUrl: server.url, issuer: server.url, apiBaseUrl: api.url, openBrowser: browser.openBrowser, keychain };
    expect((await signIn([], auth)).code).toBe(0);
    expect((await cli(["auth", "status", "--output", "json"], NO_WS, { auth })).code).toBe(0);
    for (const request of server.requests) {
      expect(JSON.stringify({ ...request, query: request.query.toString() })).not.toContain("tok-1");
    }
    expect(api.requests.map((request) => request.headers.authorization)).toEqual(["Bearer tok-1", "Bearer tok-1"]);
  });
});

describe("refresh tokens", () => {
  const WITH_REFRESH = {
    access_token: "tok-1",
    expires_in: 3600,
    refresh_token: "rt-1",
    scope: "trade account_manage offline_access",
    token_type: "Bearer",
  };
  const THIRTY_DAYS = 30 * 24 * 60 * 60 * 1000;

  test("[AUTH-002] stores the refresh token with a 30-day expiry when the reply gives none", async () => {
    const server = await authServer(200, WITH_REFRESH);
    const keychain = memoryKeychain();
    const result = await signIn([], { authBaseUrl: server.url, issuer: server.url, openBrowser: fakeBrowser().openBrowser, keychain });
    expect(result.code).toBe(0);
    expect(JSON.parse(keychain.entries.get("staging") ?? "")).toEqual({
      accessToken: "tok-1",
      expiresAt: new Date(TEST_NOW + 3_600_000).toISOString(),
      issuedAt: new Date(TEST_NOW).toISOString(),
      refreshToken: "rt-1",
      refreshExpiresAt: new Date(TEST_NOW + THIRTY_DAYS).toISOString(),
      scopes: ["trade", "account_manage", "offline_access"],
      environment: "staging",
    });
    expect(result.stdout).not.toContain("rt-1");
    expect(result.stderr).not.toContain("rt-1");
  });

  test("[AUTH-002] stores the refresh token's expiry from refresh_token_expires_in when it is given", async () => {
    const server = await authServer(200, { ...WITH_REFRESH, refresh_token_expires_in: 7200 });
    const keychain = memoryKeychain();
    const result = await signIn([], { authBaseUrl: server.url, issuer: server.url, openBrowser: fakeBrowser().openBrowser, keychain });
    expect(result.code).toBe(0);
    expect(JSON.parse(keychain.entries.get("staging") ?? "")).toMatchObject({
      refreshToken: "rt-1",
      refreshExpiresAt: new Date(TEST_NOW + 7_200_000).toISOString(),
    });
  });

  test("[AUTH-002] stores no refresh fields when the reply has no refresh token", async () => {
    const server = await authServer();
    const keychain = memoryKeychain();
    expect((await signIn([], { authBaseUrl: server.url, issuer: server.url, openBrowser: fakeBrowser().openBrowser, keychain })).code).toBe(0);
    const stored = JSON.parse(keychain.entries.get("staging") ?? "") as object;
    expect(stored).not.toHaveProperty("refreshToken");
    expect(stored).not.toHaveProperty("refreshExpiresAt");
  });

  const stored: Credential & { refreshToken: string } = {
    accessToken: "at-1",
    expiresAt: new Date(TEST_NOW - 1000).toISOString(),
    refreshToken: "rt-1",
    refreshExpiresAt: new Date(TEST_NOW + 1000).toISOString(),
    scopes: ["trade", "account_manage", "offline_access"],
    environment: "staging",
  };

  const grantServer = async (status: number, body: unknown, onToken?: HttpHandler) => authServer(status, body, onToken);

  const failure = async (promise: Promise<unknown>): Promise<CliError> => {
    const error = await promise.then(
      () => undefined,
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(CliError);
    return error as CliError;
  };

  test("[AUTH-030] refreshTokenGrant posts grant_type=refresh_token with the refresh token and client ID and returns the rotated credential", async () => {
    const server = await grantServer(200, {
      access_token: "at-2",
      expires_in: 3600,
      refresh_token: "rt-2",
      refresh_token_expires_in: 100,
      scope: "trade",
      token_type: "Bearer",
    });
    const next = await refreshTokenGrant(testAuth({ authBaseUrl: server.url }), stored, 2_000);
    const [request] = server.requests;
    expect(request?.method).toBe("POST");
    expect(request?.path).toBe("/oauth2/token");
    expect(request?.headers["content-type"]).toContain("application/x-www-form-urlencoded");
    expect(Object.fromEntries(new URLSearchParams(request?.body))).toEqual({
      grant_type: "refresh_token",
      refresh_token: "rt-1",
      client_id: TEST_CLIENT_ID,
    });
    expect(next).toEqual({
      accessToken: "at-2",
      expiresAt: new Date(TEST_NOW + 3_600_000).toISOString(),
      issuedAt: new Date(TEST_NOW).toISOString(),
      refreshToken: "rt-2",
      refreshExpiresAt: new Date(TEST_NOW + 100_000).toISOString(),
      scopes: ["trade"],
      environment: "staging",
    });
  });

  test("[AUTH-030] refreshTokenGrant keeps the stored refresh token and scopes when the reply omits them", async () => {
    const server = await grantServer(200, { access_token: "at-2", expires_in: 3600, token_type: "Bearer" });
    const next = await refreshTokenGrant(testAuth({ authBaseUrl: server.url }), stored, 2_000);
    expect(next).toEqual({
      accessToken: "at-2",
      expiresAt: new Date(TEST_NOW + 3_600_000).toISOString(),
      issuedAt: new Date(TEST_NOW).toISOString(),
      refreshToken: "rt-1",
      refreshExpiresAt: new Date(TEST_NOW + THIRTY_DAYS).toISOString(),
      scopes: stored.scopes,
      environment: "staging",
    });
  });

  test("[AUTH-030] refreshTokenGrant keeps only safe scope names from the reply", async () => {
    const scope = 'trade at-2 rt-2 prefix-rt-2 tok%2DSECRET%2D1 tok"1 account_manage';
    const server = await grantServer(200, { access_token: "at-2", expires_in: 3600, refresh_token: "rt-2", scope, token_type: "Bearer" });
    const next = await refreshTokenGrant(testAuth({ authBaseUrl: server.url }), stored, 2_000);
    expect(next.scopes).toEqual(["trade", "account_manage"]);
  });

  test("[AUTH-031] refreshTokenGrant exits 3 with the sign-in message when the auth server replies 400, 401 or 403", async () => {
    for (const status of [400, 401, 403]) {
      const server = await grantServer(status, { error: "invalid_grant", error_description: "rt-1 is spent" });
      const error = await failure(refreshTokenGrant(testAuth({ authBaseUrl: server.url }), stored, 2_000));
      expect(error.exitCode, String(status)).toBe(3);
      expect(error.message, String(status)).toBe("Your sign-in isn't valid or has expired. Run `deriv auth login`.");
    }
  });

  test("[AUTH-031] refreshTokenGrant exits 1 on a 5xx, a 429, an unreadable body, a missing access token or an empty refresh token", async () => {
    const replies: [string, number, unknown][] = [
      ["503", 503, { error: "temporarily_unavailable" }],
      ["500 with the token in the text", 500, "rt-1 failed"],
      ["429", 429, {}],
      ["no access_token", 200, { token_type: "Bearer" }],
      ["empty access_token", 200, { access_token: "" }],
      ["empty refresh_token", 200, { access_token: "at-2", refresh_token: "" }],
      ["non-string refresh_token", 200, { access_token: "at-2", refresh_token: 5 }],
      ["not JSON", 200, "<html>"],
    ];
    for (const [label, status, body] of replies) {
      const server = await grantServer(status, body);
      const error = await failure(refreshTokenGrant(testAuth({ authBaseUrl: server.url }), stored, 2_000));
      expect(error.exitCode, label).toBe(1);
      expect(error.message, label).not.toMatch(/rt-1|at-2/);
    }
  });

  test("[AUTH-031] refreshTokenGrant exits 1 when it can't connect or gets no reply in time", async () => {
    const down = await failure(refreshTokenGrant(testAuth({ authBaseUrl: "http://127.0.0.1:1" }), stored, 2_000));
    expect(down.exitCode).toBe(1);
    expect(down.message).toBe("Could not connect to the Deriv sign-in server at 127.0.0.1:1.");
    const silent = await grantServer(200, {}, () => {});
    const late = await failure(refreshTokenGrant(testAuth({ authBaseUrl: silent.url }), stored, 50));
    expect(late.exitCode).toBe(1);
    expect(late.message).toBe("No reply from the Deriv sign-in server within 0.05 seconds.");
  });

  test("[AUTH-030] refreshTokenGrant doesn't follow a redirect and exits 1 as if it couldn't connect", async () => {
    const elsewhere = await authServer();
    const server = await grantServer(200, {}, (_request, response) => response.writeHead(307, { Location: `${elsewhere.url}/oauth2/token` }).end());
    const error = await failure(refreshTokenGrant(testAuth({ authBaseUrl: server.url }), stored, 2_000));
    expect(error.exitCode).toBe(1);
    expect(error.message).toBe(`Could not connect to the Deriv sign-in server at ${new URL(server.url).host}.`);
    expect(elsewhere.requests).toHaveLength(0);
  });

  test("[AUTH-030] refreshTokenGrant returns the rotated credential when the abort fires after the auth server has replied", async () => {
    const controller = new AbortController();
    const server = await grantServer(200, {}, (_request, response) => {
      response.writeHead(200, { "Content-Type": "application/json" });
      response.flushHeaders();
      setTimeout(() => {
        controller.abort(new Error("stopped"));
        setTimeout(() => response.end(JSON.stringify({ access_token: "at-2", expires_in: 3600, refresh_token: "rt-2", token_type: "Bearer" })), 50);
      }, 50);
    });
    const next = await refreshTokenGrant(testAuth({ authBaseUrl: server.url }), stored, 2_000, controller.signal);
    expect(controller.signal.aborted).toBe(true);
    expect(next).toMatchObject({ accessToken: "at-2", refreshToken: "rt-2" });
  });

  test("[AUTH-030] refreshTokenGrant rejects with the abort's reason when the abort fires before the auth server replies", async () => {
    const server = await grantServer(200, {}, () => {});
    const controller = new AbortController();
    setTimeout(() => controller.abort(new Error("stopped")), 50);
    await expect(refreshTokenGrant(testAuth({ authBaseUrl: server.url }), stored, 2_000, controller.signal)).rejects.toThrow("stopped");
  });

  test("[AUTH-030] refreshTokenGrant exits 1 when the build has no client ID, sending nothing", async () => {
    const server = await grantServer(200, {});
    const error = await failure(refreshTokenGrant(testAuth({ authBaseUrl: server.url, clientId: undefined }), stored, 2_000));
    expect(error.exitCode).toBe(1);
    expect(error.message).toContain("DERIV_CLI_CLIENT_ID");
    expect(server.requests).toHaveLength(0);
  });

  test("[AUTH-028] a failed store revokes the access token and the refresh token", async () => {
    const server = await authServer(200, WITH_REFRESH);
    const keychain = failingKeychain({ set: "error" });
    const browser = fakeBrowser();
    const result = await signIn([], { authBaseUrl: server.url, issuer: server.url, openBrowser: browser.openBrowser, keychain });
    await browser.visited();
    expect(result.code).toBe(1);
    const revoked = server.requests
      .filter((request) => request.path === "/oauth2/revoke")
      .map((request) => Object.fromEntries(new URLSearchParams(request.body)));
    expect(revoked).toHaveLength(2);
    expect(revoked).toEqual(
      expect.arrayContaining([
        { token: "tok-1", client_id: TEST_CLIENT_ID },
        { token: "rt-1", client_id: TEST_CLIENT_ID },
      ]),
    );
    expect(result.stderr).not.toContain("rt-1");
  });

  test("[AUTH-028] a 401 or 403 account list revokes the access token and the refresh token and stores nothing", async () => {
    for (const [status, exitCode] of [
      [401, 3],
      [403, 4],
    ] as const) {
      const server = await authServer(200, WITH_REFRESH);
      const api = await startHttpStub((_request, response) => json(response, status, {}));
      stubs.push(api);
      const keychain = memoryKeychain();
      const browser = fakeBrowser();
      const result = await signIn([], {
        authBaseUrl: server.url,
        issuer: server.url,
        apiBaseUrl: api.url,
        openBrowser: browser.openBrowser,
        keychain,
      });
      await browser.visited();
      expect(result.code, String(status)).toBe(exitCode);
      expect(keychain.entries.size, String(status)).toBe(0);
      expect(api.requests, String(status)).toHaveLength(1);
      const tokens = server.requests
        .filter((request) => request.path === "/oauth2/revoke")
        .map((request) => new URLSearchParams(request.body).get("token"));
      expect(tokens.sort(), String(status)).toEqual(["rt-1", "tok-1"]);
    }
  });
});
