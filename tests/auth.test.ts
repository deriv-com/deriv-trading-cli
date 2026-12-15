import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createContext, type AuthContext, type CliEnv } from "../src/context.js";
import type { Credential } from "../src/credentials.js";
import { KeychainError, osKeychain } from "../src/keychain.js";
import * as oauth from "../src/oauth.js";
import { TEST_CLIENT_ID, TEST_NOW, cli, freePort, testAuth } from "./support/cli.js";
import { json, startHttpStub, type HttpHandler, type HttpStub } from "./support/http-stub.js";
import { FORMATS, HOLDS_SECRET, TOKEN_LEAKS } from "./support/leaks.js";
import { failingKeychain, memoryKeychain, throwingKeyring, unavailableKeychain } from "./support/keychain.js";

const NO_WS = "ws://127.0.0.1:1";
const NOT_SIGNED_IN = '{"error":{"code":"unauthorized","message":"Not signed in. Run `deriv auth login`.","exitCode":3}}\n';
const UNREACHABLE_NOTE = "Note: couldn't reach the OS keychain, so a token stored there wasn't checked.\n";
const UNREACHABLE_WARNING = "Warning: couldn't reach the OS keychain. If you signed in from a desktop session, run `deriv auth logout` there too.\n";
const RISK =
  "You could lose all the money in your trading accounts. Only keep what you\n" +
  "can afford to lose. This is not investment advice.\n" +
  "Risk disclosure: https://deriv.com/terms-and-conditions/risk-disclosure\n";
const SIGNED_IN_NOTE =
  "You're signed in, but the Deriv API's reply holds a secret, so the CLI won't print the sign-in summary. Run `deriv auth status` to see it.\n";
const stubs: HttpStub[] = [];

const browserCredential: Credential = {
  accessToken: "tok-1",
  expiresAt: "2026-11-03T13:00:00.000Z",
  scopes: ["trade", "account_manage"],
  environment: "staging",
};

async function stub(handler?: HttpHandler): Promise<HttpStub> {
  const started = await startHttpStub(handler);
  stubs.push(started);
  return started;
}

/** A gateway that replies `status` to every request, and an auth server that replies `200` to every request. */
async function servers(status = 200, headers: Record<string, string> = {}) {
  const gateway = await stub((_request, response) => json(response, status, { accounts: [] }, headers));
  const authServer = await stub();
  return { gateway, authServer, auth: { apiBaseUrl: gateway.url, authBaseUrl: authServer.url } };
}

/** Records every opener and stdin call, so a test can check none happened. */
function spies(stdin = "") {
  const calls = { opened: 0, stdinReads: 0 };
  const overrides: Partial<AuthContext> = {
    openBrowser: async () => void calls.opened++,
    readStdin: async () => {
      calls.stdinReads++;
      return stdin;
    },
  };
  return { calls, overrides };
}

/** An auth server that grants `tok-1` with the sign-in scopes, and a browser that approves at once; `opened` counts the URLs opened. */
async function browserSignIn(
  tokenReply: Record<string, unknown> = { access_token: "tok-1", expires_in: 3600, scope: "trade account_manage", token_type: "Bearer" },
) {
  const authServer = await stub((request, response) => json(response, 200, request.path === "/oauth2/token" ? tokenReply : {}));
  const calls = { opened: 0 };
  const openBrowser = async (url: string) => {
    calls.opened++;
    const opened = new URL(url);
    const callback = new URL(opened.searchParams.get("redirect_uri") ?? "");
    callback.hostname = "127.0.0.1";
    callback.search = new URLSearchParams({ code: "code-1", state: opened.searchParams.get("state") ?? "" }).toString();
    void fetch(callback).then((page) => page.text());
  };
  return { authServer, calls, auth: { authBaseUrl: authServer.url, issuer: authServer.url, openBrowser } satisfies Partial<AuthContext> };
}

/** The sign-in context the entry point builds from the process environment, with offline servers, storage and browser. */
function fromProcess(overrides: Partial<AuthContext>): Partial<AuthContext> {
  return { ...createContext({ ...process.env } as CliEnv, "linux").auth, ...testAuth(), ...overrides } as Partial<AuthContext>;
}

afterEach(async () => {
  for (const started of stubs.splice(0)) await started.close();
});

describe("deriv auth login is browser only", () => {
  test("[AUTH-020] --with-token, --with-token=<value> and --web are unknown options that read nothing and touch nothing", async () => {
    const { gateway, authServer, auth } = await servers();
    for (const option of ["--with-token", "--with-token=pat-1", "--web"]) {
      for (const format of ["table", "json"]) {
        const keychain = memoryKeychain();
        const { calls, overrides } = spies("pat-1\n");
        const result = await cli(["auth", "login", option, "--output", format], NO_WS, { auth: { ...auth, ...overrides, keychain } });
        expect(result.code, option).toBe(2);
        expect(result.stderr, option).toContain("Unknown option.");
        expect(result.stdout + result.stderr, option).not.toContain("pat-1");
        expect(calls, option).toEqual({ opened: 0, stdinReads: 0 });
        expect(keychain.calls, option).toEqual([]);
      }
    }
    expect(gateway.requests).toHaveLength(0);
    expect(authServer.requests).toHaveLength(0);
  });

  test("[AUTH-020] a token as an argument exits 2 with Too many arguments and no hint", async () => {
    const { gateway, authServer, auth } = await servers();
    const keychain = memoryKeychain();
    const { calls, overrides } = spies("pat-1");
    const result = await cli(["auth", "login", "pat-1", "--output", "json"], NO_WS, { auth: { ...auth, ...overrides, keychain } });
    expect(result.code).toBe(2);
    expect(JSON.parse(result.stderr).error.message).toBe("Too many arguments.");
    expect(result.stderr).not.toMatch(/pat-1|--with-token/);
    expect(calls).toEqual({ opened: 0, stdinReads: 0 });
    expect(keychain.calls).toEqual([]);
    expect(gateway.requests).toHaveLength(0);
    expect(authServer.requests).toHaveLength(0);
  });

  test("[AUTH-020] in a terminal, asks nothing and signs in through the browser", async () => {
    const browser = await browserSignIn();
    const keychain = memoryKeychain();
    const unexpected = async (): Promise<never> => {
      throw new Error("Unexpected prompt.");
    };
    const result = await cli(["auth", "login", "--output", "json"], NO_WS, {
      auth: {
        ...browser.auth,
        keychain,
        terminal: { stdin: true, stderr: true },
        prompts: { confirmTrade: unexpected, confirmTradeLive: unexpected },
      },
    });
    expect(result.code).toBe(0);
    expect(browser.calls.opened).toBe(1);
    expect(JSON.parse(keychain.entries.get("staging") ?? "")).toMatchObject({ accessToken: "tok-1", scopes: ["trade", "account_manage"] });
  });

  test.each(FORMATS)("[AUTH-026] [CRED-006] deriv auth login drops scope names that hold the token and prints --output %s", async (format) => {
    const browser = await browserSignIn({
      access_token: "tok-SECRET-1",
      expires_in: 3600,
      scope: 'trade tok-SECRET-1 prefix-tok-SECRET-1 tok%2DSECRET%2D1 tok"1 offline_access',
      token_type: "Bearer",
    });
    const keychain = memoryKeychain();
    const result = await cli(["auth", "login", "--output", format], NO_WS, { auth: { ...browser.auth, keychain } });
    expect(result.code).toBe(0);
    expect(JSON.parse(keychain.entries.get("staging") ?? "").scopes).toEqual(["trade", "offline_access"]);
    if (format === "table") expect(result.stdout).not.toContain("SECRET");
    else expect(JSON.parse(format === "json" ? result.stdout : (result.stdout.split("\n")[0] ?? "")).scopes).toEqual(["trade", "offline_access"]);
    expect(result.stdout + result.stderr).not.toContain("tok-SECRET-1");
    expect(result.stdout + result.stderr).not.toContain("tok%2DSECRET%2D1");
  });

  test("[AUTH-020] the help of deriv auth and deriv auth login names browser sign-in only", async () => {
    for (const argv of [
      ["auth", "--help"],
      ["auth", "login", "--help"],
    ]) {
      const result = await cli([...argv, "--output", "table"], NO_WS);
      const help = result.stdout + result.stderr;
      expect(help, argv.join(" ")).toContain("browser");
      expect(help, argv.join(" ")).not.toMatch(/personal access token|--web|--with-token/);
    }
  });
});

describe("deriv auth", () => {
  test("[AUTH-001] help lists login, status and logout", async () => {
    const result = await cli(["auth", "--help", "--output", "json"], NO_WS);
    expect(result.code).toBe(0);
    const help = JSON.parse(result.stdout) as { commands: { name: string }[] };
    expect(help.commands.map(({ name }) => name.split(" ")[0]).filter((name) => name !== "help")).toEqual(["login", "status", "logout"]);
  });

  test("[LRT-001] [AUTH-028] logout help says it revokes the access and refresh tokens and a revoked token may keep working until it expires", async () => {
    const result = await cli(["auth", "logout", "--help", "--output", "json"], NO_WS);
    expect(result.code).toBe(0);
    const help = JSON.parse(result.stdout) as { description: string };
    expect(help.description).toBe(
      "Revoke your access token and refresh token on the Deriv sign-in server, then delete them from this computer. A revoked token may keep working until it expires.",
    );
  });

  test("[AUTH-009] status help says it shows when the sign-in expires", async () => {
    const result = await cli(["auth", "status", "--help", "--output", "json"], NO_WS);
    expect(result.code).toBe(0);
    const help = JSON.parse(result.stdout) as { description: string };
    expect(help.description).toBe("Check that you're signed in, and show where your token is stored, its scopes, and when your sign-in expires.");
  });

  test("[LRT-005] deriv auth --help lists logout with its one-line summary", async () => {
    const result = await cli(["auth", "--help", "--output", "json"], NO_WS);
    expect(result.code).toBe(0);
    const help = JSON.parse(result.stdout) as { commands: { name: string; description: string }[] };
    const logout = help.commands.find(({ name }) => name.split(" ")[0] === "logout");
    expect(logout?.description).toBe("Sign out of Deriv on this computer.");
  });

  test("[AUTH-001] an unknown subcommand or extra argument is a usage error that contacts no server", async () => {
    const { gateway, authServer, auth } = await servers();
    const keychain = memoryKeychain({ staging: JSON.stringify(browserCredential) });
    for (const argv of [["auth", "nosuch"], ["auth", "logout", "extra"], ["auth"]]) {
      const { calls, overrides } = spies();
      const result = await cli(argv, NO_WS, { auth: { ...auth, ...overrides, keychain } });
      expect(result.code, argv.join(" ")).toBe(2);
      expect(result.stderr).not.toMatch(/nosuch|extra/);
      expect(calls.opened).toBe(0);
    }
    const bare = await cli(["auth", "--output", "json"], NO_WS, { auth: { ...auth, keychain } });
    expect((JSON.parse(bare.stderr) as { commands: unknown[] }).commands.length).toBeGreaterThan(0);
    expect(gateway.requests).toHaveLength(0);
    expect(authServer.requests).toHaveLength(0);
    expect(keychain.entries.has("staging")).toBe(true);
  });

  test("[CLE-004] [AUTH-001] auth usage errors use the fixed messages, never repeat what was typed, and touch nothing", async () => {
    const { gateway, authServer, auth } = await servers();
    const cases: [string[], string][] = [
      [["auth", "pat_X"], "Unknown command."],
      [["auth", "--with-token=pat_X"], "Unknown option."],
      [["auth", "login", "pat_X"], "Too many arguments."],
      [["auth", "status", "pat_X"], "Too many arguments."],
      [["auth", "nosuch"], "Unknown command."],
      [["auth", "logout", "extra"], "Too many arguments."],
      [["auth", "status", "--nosuch"], "Unknown option."],
    ];
    for (const [argv, message] of cases) {
      const name = argv.join(" ");
      const keychain = memoryKeychain({ staging: JSON.stringify(browserCredential) });
      const { calls, overrides } = spies("pat_X");
      const json = await cli([...argv, "--output", "json"], NO_WS, { auth: { ...auth, ...overrides, keychain } });
      expect(json.code, name).toBe(2);
      expect(JSON.parse(json.stderr).error.message, name).toBe(message);
      const table = await cli([...argv, "--output", "table"], NO_WS, { auth: { ...auth, ...overrides, keychain } });
      expect(table.code, name).toBe(2);
      expect(table.stderr, name).toBe(`Error: ${message}\nRun \`deriv --help\` to see the commands and options.\n`);
      expect(json.stderr + table.stderr, name).not.toContain("pat_X");
      expect(calls, name).toEqual({ opened: 0, stdinReads: 0 });
      expect(keychain.calls, name).toEqual([]);
    }
    expect(gateway.requests).toHaveLength(0);
    expect(authServer.requests).toHaveLength(0);
  });
});

describe("deriv auth login --scope", () => {
  test("[AUTH-003] --scope is an unknown option: exit 2, the value isn't repeated, and no browser opens", async () => {
    for (const value of ["account_manage", "pat-1"]) {
      const { calls, overrides } = spies();
      const result = await cli(["auth", "login", "--scope", value, "--output", "json"], NO_WS, { auth: overrides });
      expect(result.code, value).toBe(2);
      expect(result.stderr).not.toContain(value);
      expect(calls.opened).toBe(0);
    }
  });
});

describe("a build with no client ID", () => {
  test("[AUTH-008] can't sign in, and says so before opening a browser or contacting a server", async () => {
    const { gateway, authServer, auth } = await servers();
    const { calls, overrides } = spies("pat-1");
    const result = await cli(["auth", "login", "--output", "json"], NO_WS, { auth: { ...auth, ...overrides, clientId: undefined } });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("DERIV_CLI_CLIENT_ID");
    expect(calls).toEqual({ opened: 0, stdinReads: 0 });
    const withToken = await cli(["auth", "login", "--with-token", "--output", "json"], NO_WS, {
      auth: { ...auth, ...overrides, clientId: undefined },
    });
    expect(withToken.code).toBe(2);
    expect(JSON.parse(withToken.stderr).error.message).toBe("Unknown option.");
    expect(calls).toEqual({ opened: 0, stdinReads: 0 });
    expect(gateway.requests).toHaveLength(0);
    expect(authServer.requests).toHaveLength(0);
  });
});

describe("deriv auth status", () => {
  test("[AUTH-009] exits 3 with Not signed in and contacts no server when signed out", async () => {
    const { gateway, auth } = await servers();
    const json = await cli(["auth", "status", "--output", "json"], NO_WS, { auth });
    expect(json).toMatchObject({ code: 3, stdout: "", stderr: NOT_SIGNED_IN });
    const table = await cli(["auth", "status", "--output", "table"], NO_WS, { auth });
    expect(table).toMatchObject({ code: 3, stdout: "", stderr: "Error: Not signed in. Run `deriv auth login`.\n" });
    expect(gateway.requests).toHaveLength(0);
  });

  test("[AUTH-009] reports a browser sign-in from the keychain", async () => {
    const { gateway, auth } = await servers(200);
    const keychain = memoryKeychain({ staging: JSON.stringify(browserCredential) });
    const result = await cli(["auth", "status", "--output", "json"], NO_WS, { auth: { ...auth, keychain } });
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      signedIn: true,
      environment: "staging",
      source: "keychain",
      scopes: ["trade", "account_manage"],
      expiresAt: "2026-11-03T13:00:00.000Z",
    });
    expect(gateway.requests[0]?.headers.authorization).toBe("Bearer tok-1");
  });

  test("[AUTH-009] [CRED-001] a keychain entry with null scopes, as an earlier build stored a PAT, can't be read and isn't sent", async () => {
    const { gateway, auth } = await servers(200);
    const pat = { accessToken: "pat-1", expiresAt: null, scopes: null, environment: "staging" };
    const keychain = memoryKeychain({ staging: JSON.stringify(pat) });
    const result = await cli(["auth", "status", "--output", "json"], NO_WS, { auth: { ...auth, keychain } });
    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    expect(JSON.parse(result.stderr).error.message).toBe(
      "The sign-in stored in the OS keychain can't be read. Run `deriv auth logout`, then sign in again.",
    );
    expect(result.stderr).not.toContain("pat-1");
    expect(gateway.requests).toHaveLength(0);
  });

  test("[CRED-001] a credentials file entry with null scopes can't be read and isn't sent", async () => {
    const { gateway, auth } = await servers(200);
    const configDir = fileWith({ staging: { accessToken: "pat-1", expiresAt: null, scopes: null, environment: "staging" } });
    const result = await cli(["auth", "status", "--output", "json"], NO_WS, { auth: { ...auth, keychain: memoryKeychain(), configDir } });
    expect(result.code).toBe(1);
    expect(JSON.parse(result.stderr).error.message).toBe(
      `The credentials file ${join(configDir, "credentials.json")} can't be read. Run \`deriv auth logout\`, then sign in again.`,
    );
    expect(gateway.requests).toHaveLength(0);
  });

  test("[AUTH-009] exits 3 when the gateway rejects the stored token", async () => {
    const { auth } = await servers(401);
    const keychain = memoryKeychain({ staging: JSON.stringify(browserCredential) });
    const result = await cli(["auth", "status", "--output", "json"], NO_WS, { auth: { ...auth, keychain } });
    expect(result.code).toBe(3);
    expect(result.stdout).toBe("");
    expect(JSON.parse(result.stderr).error.message).toContain("deriv auth login");
  });

  test("[AUTH-009] exits 3 with Not signed in and a note when the keychain can't be reached and the file has no token", async () => {
    const { gateway, auth } = await servers();
    const json = await cli(["auth", "status", "--output", "json"], NO_WS, { auth: { ...auth, keychain: unavailableKeychain() } });
    expect(json).toMatchObject({ code: 3, stdout: "", stderr: `${UNREACHABLE_NOTE}${NOT_SIGNED_IN}` });
    const table = await cli(["auth", "status", "--output", "table"], NO_WS, { auth: { ...auth, keychain: unavailableKeychain() } });
    expect(table).toMatchObject({ code: 3, stdout: "", stderr: `${UNREACHABLE_NOTE}Error: Not signed in. Run \`deriv auth login\`.\n` });
    expect(gateway.requests).toHaveLength(0);
  });

  test("[AUTH-009] [AUTH-011] with the Linux keychain unreachable, status, a browser sign-in to the file and logout report signed-out states with the usual exit codes", async () => {
    const { gateway } = await servers(200);
    const browser = await browserSignIn();
    const keychain = unavailableKeychain();
    const configDir = testAuth().configDir;
    const file = join(configDir, "credentials.json");
    const context = { ...browser.auth, apiBaseUrl: gateway.url, keychain, configDir };
    const run = (argv: string[]) => cli([...argv, "--output", "table"], NO_WS, { auth: context });
    const outputs: string[] = [];

    const before = await run(["auth", "status"]);
    outputs.push(before.stdout);
    expect(before.code).toBe(3);
    expect(before.stderr).toBe(`${UNREACHABLE_NOTE}Error: Not signed in. Run \`deriv auth login\`.\n`);

    const login = await run(["auth", "login"]);
    outputs.push(login.stdout);
    expect(login.code).toBe(0);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
      staging: {
        accessToken: "tok-1",
        expiresAt: "2026-11-03T13:00:00.000Z",
        issuedAt: "2026-11-03T12:00:00.000Z",
        scopes: ["trade", "account_manage"],
        environment: "staging",
      },
    });

    const signedIn = await run(["auth", "status"]);
    outputs.push(signedIn.stdout);
    expect(signedIn.code).toBe(0);
    expect(signedIn.stdout).toContain(`Stored in  ${file}\n`);

    const logout = await run(["auth", "logout"]);
    outputs.push(logout.stdout);
    expect(logout.code).toBe(0);
    expect(logout.stdout).toBe(`✓ Signed out of Deriv (staging). Deleted the token from ${file}.\n`);
    expect(logout.stderr).toBe(UNREACHABLE_WARNING);
    expect(existsSync(file)).toBe(false);

    const after = await run(["auth", "status"]);
    outputs.push(after.stdout);
    expect(after.code).toBe(3);
    expect(after.stderr).toContain("Not signed in");

    const again = await run(["auth", "logout"]);
    outputs.push(again.stdout);
    expect(again.code).toBe(0);
    expect(again.stdout).toBe("✓ Signed out of Deriv (staging).\n");
    expect(again.stderr).toBe(UNREACHABLE_WARNING);

    for (const stdout of outputs) expect(stdout).not.toContain("can't tell");
  });

  test("[AUTH-022] a 401 or 403 account list at sign-in leaves nothing for status to find, with the keychain or the file fallback", async () => {
    for (const [status, exitCode] of [
      [401, 3],
      [403, 4],
    ] as const) {
      for (const keychain of [memoryKeychain(), unavailableKeychain()]) {
        const { gateway, auth } = await servers(status);
        const browser = await browserSignIn();
        const configDir = testAuth().configDir;
        const context = { ...browser.auth, apiBaseUrl: auth.apiBaseUrl, keychain, configDir };
        const login = await cli(["auth", "login", "--output", "json"], NO_WS, { auth: context });
        expect(login.code, String(status)).toBe(exitCode);
        expect(login.stdout, String(status)).toBe("");
        expect(login.stderr, String(status)).not.toMatch(/tok-1|no OS keychain/);
        expect(existsSync(join(configDir, "credentials.json")), String(status)).toBe(false);
        expect(keychain.entries.size, String(status)).toBe(0);
        const revokes = browser.authServer.requests.filter((request) => request.path === "/oauth2/revoke");
        expect(revokes, String(status)).toHaveLength(1);
        expect(Object.fromEntries(new URLSearchParams(revokes[0]?.body)), String(status)).toEqual({ token: "tok-1", client_id: TEST_CLIENT_ID });
        const next = await cli(["auth", "status", "--output", "json"], NO_WS, { auth: context });
        expect(next.code, String(status)).toBe(3);
        expect(
          gateway.requests.map((request) => request.path),
          String(status),
        ).toEqual(["/trading/v1/options/accounts"]);
      }
    }
  });

  test("[CRED-002] reports source file for a token kept in the credentials file", async () => {
    const { auth } = await servers(200);
    const result = await cli(["auth", "status", "--output", "json"], NO_WS, {
      auth: { ...auth, keychain: unavailableKeychain(), configDir: fileWith({ staging: browserCredential }) },
    });
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ signedIn: true, source: "file" });
  });

  test("[CLX-001] exits 3 with the unauthorized code when no token is found", async () => {
    const result = await cli(["auth", "status", "--output", "json"], NO_WS);
    expect(result.code).toBe(3);
    expect(JSON.parse(result.stderr).error.code).toBe("unauthorized");
  });
});

describe("deriv auth logout", () => {
  test("[AUTH-011] deletes the stored token, after which status exits 3", async () => {
    const { gateway, auth } = await servers(200);
    const keychain = memoryKeychain({ staging: JSON.stringify(browserCredential) });
    const logout = await cli(["auth", "logout", "--output", "json"], NO_WS, { auth: { ...auth, keychain } });
    expect(logout.code).toBe(0);
    expect(JSON.parse(logout.stdout)).toEqual({ signedIn: false, environment: "staging" });
    expect(keychain.entries.has("staging")).toBe(false);
    const status = await cli(["auth", "status", "--output", "json"], NO_WS, { auth: { ...auth, keychain } });
    expect(status.code).toBe(3);
    expect(status.stderr).toContain("Not signed in");
    expect(gateway.requests).toHaveLength(0);
  });

  test("[AUTH-011] revokes a browser sign-in token on the auth server, then deletes it", async () => {
    const { gateway, authServer, auth } = await servers();
    const keychain = memoryKeychain({ staging: JSON.stringify(browserCredential) });
    const result = await cli(["auth", "logout", "--output", "json"], NO_WS, { auth: { ...auth, keychain } });
    expect(result).toMatchObject({ code: 0, stderr: "" });
    expect(authServer.requests).toHaveLength(1);
    const [revoke] = authServer.requests;
    expect(revoke?.method).toBe("POST");
    expect(revoke?.path).toBe("/oauth2/revoke");
    expect(revoke?.headers["content-type"]).toContain("application/x-www-form-urlencoded");
    expect(Object.fromEntries(new URLSearchParams(revoke?.body))).toEqual({ token: "tok-1", client_id: TEST_CLIENT_ID });
    expect(gateway.requests).toHaveLength(0);
    expect(keychain.entries.has("staging")).toBe(false);
  });

  test("[AUTH-011] warns without the token, still deletes it and exits 0 when revocation fails", async () => {
    const unreachable = `http://127.0.0.1:${await freePort()}`;
    const revoker = await stub();
    const failures: [string, Partial<AuthContext>, number?][] = [
      ["404", { authBaseUrl: (await stub((_request, response) => json(response, 404, { token: "tok-1" }))).url }],
      ["503", { authBaseUrl: (await stub((_request, response) => json(response, 503, {}))).url }],
      ["no connection", { authBaseUrl: unreachable }],
      ["no reply", { authBaseUrl: (await stub(() => {})).url }, 50],
      [
        "redirect",
        { authBaseUrl: (await stub((_request, response) => response.writeHead(307, { Location: `${revoker.url}/oauth2/revoke` }).end())).url },
      ],
    ];
    for (const [name, overrides, timeoutMs] of failures) {
      for (const format of ["table", "json"]) {
        const keychain = memoryKeychain({ staging: JSON.stringify(browserCredential) });
        const result = await cli(["auth", "logout", "--output", format], NO_WS, { auth: { ...overrides, keychain }, timeoutMs });
        expect(result.code, name).toBe(0);
        expect(result.stderr, name).toMatch(/^Warning: [^\n]*revoked[^\n]*\n$/);
        expect(result.stderr, name).not.toContain("tok-1");
        expect(keychain.entries.has("staging"), name).toBe(false);
        if (format === "json") expect(JSON.parse(result.stdout), name).toEqual({ signedIn: false, environment: "staging" });
      }
    }
    expect(revoker.requests).toHaveLength(0);
  });

  test("[AUTH-011] when the keychain can't be read, says a token may remain there, still deletes the file entry and exits 1", async () => {
    const production = { ...browserCredential, accessToken: "tok-prod", environment: "production" };
    for (const format of ["table", "json"]) {
      const configDir = fileWith({ staging: browserCredential, production });
      const keychain = failingKeychain({ get: true }, { staging: JSON.stringify(browserCredential) });
      const result = await cli(["auth", "logout", "--output", format], NO_WS, { auth: { keychain, configDir } });
      expect(result.code, format).toBe(1);
      expect(result.stderr, format).toContain("Couldn't read the OS keychain, so a token stored there may remain.");
      expect(result.stdout, format).toBe("");
      expect(result.stdout + result.stderr, format).not.toMatch(/Signed out|Deleted the token/);
      expect(keychain.calls, format).toEqual(["get"]);
      expect(JSON.parse(readFileSync(join(configDir, "credentials.json"), "utf8")), format).toEqual({ production });
    }
  });

  test("[AUTH-011] a token found in the keychain, or a null-scope entry an earlier build stored, takes one read and one delete", async () => {
    const { auth } = await servers();
    for (const stored of [browserCredential, { ...browserCredential, accessToken: "pat-1", scopes: null }]) {
      const keychain = memoryKeychain({ staging: JSON.stringify(stored) });
      const result = await cli(["auth", "logout", "--output", "table"], NO_WS, { auth: { ...auth, keychain } });
      expect(result).toMatchObject({ code: 0, stdout: "✓ Signed out of Deriv (staging). Deleted the token from the OS keychain.\n" });
      expect(keychain.calls).toEqual(["get", "delete"]);
      expect(keychain.entries.has("staging")).toBe(false);
    }
  });

  test("[AUTH-011] an empty keychain isn't deleted from and only the file entry is removed", async () => {
    const { authServer, auth } = await servers();
    const keychain = memoryKeychain();
    const configDir = fileWith({ staging: browserCredential });
    const result = await cli(["auth", "logout", "--output", "table"], NO_WS, { auth: { ...auth, keychain, configDir } });
    expect(result).toMatchObject({
      code: 0,
      stderr: "",
      stdout: `✓ Signed out of Deriv (staging). Deleted the token from ${join(configDir, "credentials.json")}.\n`,
    });
    expect(keychain.calls).toEqual(["get"]);
    expect(authServer.requests.map((request) => request.path)).toEqual(["/oauth2/revoke"]);
  });

  test("[AUTH-011] a keychain that refuses on Linux or can't load revokes and removes the file token, prints no sign-out line and exits 1", async () => {
    for (const [name, keychain] of unusableKeychains()) {
      const { authServer, auth } = await servers();
      const configDir = fileWith({ staging: browserCredential });
      const result = await cli(["auth", "logout", "--output", "table"], NO_WS, { auth: { ...auth, keychain, configDir } });
      expect(result.code, name).toBe(1);
      expect(result.stdout, name).toBe("");
      expect(result.stderr, name).toContain("Couldn't read the OS keychain, so a token stored there may remain.");
      expect(result.stdout + result.stderr, name).not.toMatch(/Signed out|Deleted the token/);
      expect(revokedTokens(authServer), name).toEqual(["tok-1"]);
      expect(existsSync(join(configDir, "credentials.json")), name).toBe(false);
    }
  });

  test("[AUTH-011] with the keychain unreachable and a file entry, deletes the file entry, names the file and exits 0", async () => {
    const { auth } = await servers();
    const configDir = fileWith({ staging: browserCredential });
    const keychain = unavailableKeychain();
    const result = await cli(["auth", "logout", "--output", "table"], NO_WS, { auth: { ...auth, keychain, configDir } });
    expect(result.code).toBe(0);
    expect(result.stdout).toBe(`✓ Signed out of Deriv (staging). Deleted the token from ${join(configDir, "credentials.json")}.\n`);
    expect(result.stderr).toContain(UNREACHABLE_WARNING);
    expect(keychain.calls).toEqual(["get"]);
    expect(existsSync(join(configDir, "credentials.json"))).toBe(false);
  });

  test("[AUTH-011] with the keychain unreachable and no file entry, warns that a desktop session may still hold a token and exits 0", async () => {
    for (const format of ["table", "json"]) {
      const keychain = unavailableKeychain();
      const result = await cli(["auth", "logout", "--output", format], NO_WS, { auth: { keychain } });
      expect(result.code, format).toBe(0);
      expect(result.stderr, format).toBe(UNREACHABLE_WARNING);
      if (format === "table") expect(result.stdout).toBe("✓ Signed out of Deriv (staging).\n");
      else expect(JSON.parse(result.stdout)).toEqual({ signedIn: false, environment: "staging" });
      expect(keychain.calls, format).toEqual(["get"]);
    }
  });

  test("[AUTH-011] when the keychain delete fails, exits 1 without saying it signed out or deleted the token", async () => {
    for (const format of ["table", "json"]) {
      const keychain = failingKeychain({ delete: true }, { staging: JSON.stringify(browserCredential) });
      const result = await cli(["auth", "logout", "--output", format], NO_WS, { auth: { keychain } });
      expect(result.code, format).toBe(1);
      expect(result.stderr, format).toContain("Couldn't delete the token from the OS keychain.");
      expect(result.stdout, format).toBe("");
      expect(result.stdout + result.stderr, format).not.toMatch(/Signed out|Deleted the token/);
      expect(keychain.entries.has("staging"), format).toBe(true);
      expect(keychain.calls, format).toEqual(["get", "delete"]);
    }
  });

  test("[AUTH-011] a corrupt credentials file doesn't hide a failed keychain delete", async () => {
    for (const format of ["table", "json"]) {
      const keychain = failingKeychain({ delete: true }, { staging: JSON.stringify(browserCredential) });
      const configDir = testAuth().configDir;
      const file = join(configDir, "credentials.json");
      writeFileSync(file, "[]");
      const result = await cli(["auth", "logout", "--output", format], NO_WS, { auth: { keychain, configDir } });
      expect(result.code, format).toBe(1);
      expect(result.stdout, format).toBe("");
      expect(result.stderr, format).toContain(
        `Couldn't delete the token from the OS keychain. The credentials file ${file} can't be read. Delete it.`,
      );
      expect(result.stderr, format).not.toContain("sign in again");
    }
  });

  test("[AUTH-011] revokes a browser token in the keychain and another in the file, deletes both and names both stores", async () => {
    const { authServer, auth } = await servers();
    const keychain = memoryKeychain({ staging: JSON.stringify(browserCredential) });
    const configDir = fileWith({ staging: { ...browserCredential, accessToken: "tok-2" } });
    const file = join(configDir, "credentials.json");
    const result = await cli(["auth", "logout", "--output", "table"], NO_WS, { auth: { ...auth, keychain, configDir } });
    expect(result).toMatchObject({
      code: 0,
      stderr: "",
      stdout: `✓ Signed out of Deriv (staging). Deleted the tokens from the OS keychain and ${file}.\n`,
    });
    expect(revokedTokens(authServer)).toEqual(["tok-1", "tok-2"]);
    expect(keychain.calls).toEqual(["get", "delete"]);
    expect(keychain.entries.has("staging")).toBe(false);
    expect(existsSync(file)).toBe(false);
  });

  test("[AUTH-011] a corrupt keychain entry doesn't stop the file's browser token being revoked, and both are deleted", async () => {
    const { authServer, auth } = await servers();
    const keychain = memoryKeychain({ staging: "{not json" });
    const configDir = fileWith({ staging: { ...browserCredential, accessToken: "tok-2" } });
    const file = join(configDir, "credentials.json");
    const result = await cli(["auth", "logout", "--output", "table"], NO_WS, { auth: { ...auth, keychain, configDir } });
    expect(result).toMatchObject({
      code: 0,
      stderr: "",
      stdout: `✓ Signed out of Deriv (staging). Deleted the tokens from the OS keychain and ${file}.\n`,
    });
    expect(revokedTokens(authServer)).toEqual(["tok-2"]);
    expect(keychain.entries.has("staging")).toBe(false);
    expect(existsSync(file)).toBe(false);
  });

  test("[AUTH-011] the same token in the keychain and the file is revoked once", async () => {
    const { authServer, auth } = await servers();
    const keychain = memoryKeychain({ staging: JSON.stringify(browserCredential) });
    const configDir = fileWith({ staging: browserCredential });
    const result = await cli(["auth", "logout", "--output", "json"], NO_WS, { auth: { ...auth, keychain, configDir } });
    expect(result).toMatchObject({ code: 0, stderr: "" });
    expect(revokedTokens(authServer)).toEqual(["tok-1"]);
  });

  test("[AUTH-011] with a null-scope entry in the keychain and a browser token in the file, revokes only the file's token", async () => {
    const { authServer, auth } = await servers();
    const keychain = memoryKeychain({ staging: JSON.stringify({ ...browserCredential, accessToken: "pat-1", scopes: null }) });
    const configDir = fileWith({ staging: { ...browserCredential, accessToken: "tok-2" } });
    const result = await cli(["auth", "logout", "--output", "json"], NO_WS, { auth: { ...auth, keychain, configDir } });
    expect(result).toMatchObject({ code: 0, stderr: "" });
    expect(revokedTokens(authServer)).toEqual(["tok-2"]);
    expect(keychain.entries.has("staging")).toBe(false);
  });

  test("[AUTH-011] when one of two revokes fails, warns once and exits 0", async () => {
    const authServer = await stub((request, response) => json(response, request.body.includes("tok-2") ? 503 : 200, {}));
    const keychain = memoryKeychain({ staging: JSON.stringify(browserCredential) });
    const configDir = fileWith({ staging: { ...browserCredential, accessToken: "tok-2" } });
    const result = await cli(["auth", "logout", "--output", "json"], NO_WS, { auth: { authBaseUrl: authServer.url, keychain, configDir } });
    expect(result.code).toBe(0);
    expect(result.stderr).toMatch(/^Warning: [^\n]*revoked[^\n]*\n$/);
    expect(result.stderr).not.toMatch(/tok-/);
    expect(authServer.requests).toHaveLength(2);
    expect(keychain.entries.has("staging")).toBe(false);
    expect(existsSync(join(configDir, "credentials.json"))).toBe(false);
  });

  test("[CLS-009] logout writes its success line green in a terminal and plain when piped", async () => {
    const { auth } = await servers();
    const pat = { accessToken: "pat-1", expiresAt: null, scopes: null, environment: "staging" };
    const colored = await cli(["auth", "logout"], NO_WS, {
      isTTY: true,
      styling: { env: {} },
      auth: { ...auth, keychain: memoryKeychain({ staging: JSON.stringify(pat) }) },
    });
    expect(colored.stdout).toBe("\x1b[32m✓ Signed out of Deriv (staging). Deleted the token from the OS keychain.\x1b[39m\n");
    const piped = await cli(["auth", "logout", "--output", "table"], NO_WS, {
      auth: { ...auth, keychain: memoryKeychain({ staging: JSON.stringify(pat) }) },
    });
    expect(piped.stdout).toBe("✓ Signed out of Deriv (staging). Deleted the token from the OS keychain.\n");
  });

  test("[AUTH-011] deletes a null-scope keychain entry, as an earlier build stored a PAT, without contacting any server", async () => {
    const { gateway, authServer, auth } = await servers();
    const pat = { accessToken: "pat-1", expiresAt: null, scopes: null, environment: "staging" };
    const keychain = memoryKeychain({ staging: JSON.stringify(pat) });
    const result = await cli(["auth", "logout"], NO_WS, { auth: { ...auth, keychain } });
    expect(result).toMatchObject({ code: 0, stderr: "" });
    expect(keychain.entries.has("staging")).toBe(false);
    expect(authServer.requests).toHaveLength(0);
    expect(gateway.requests).toHaveLength(0);
  });

  test("[AUTH-011] deletes a null-scope credentials file entry without contacting any server, keeping the other environment's entry", async () => {
    const { gateway, authServer, auth } = await servers();
    const production = { ...browserCredential, accessToken: "tok-prod", environment: "production" };
    const pat = { accessToken: "pat-1", expiresAt: null, scopes: null, environment: "staging" };
    for (const keychain of [memoryKeychain(), unavailableKeychain()]) {
      const configDir = fileWith({ staging: pat, production });
      const result = await cli(["auth", "logout"], NO_WS, { auth: { ...auth, keychain, configDir } });
      expect(result.code).toBe(0);
      expect(JSON.parse(readFileSync(join(configDir, "credentials.json"), "utf8"))).toEqual({ production });
    }
    expect(authServer.requests).toHaveLength(0);
    expect(gateway.requests).toHaveLength(0);
  });

  test("[AUTH-011] keeps the other environment's file entry", async () => {
    const production = { ...browserCredential, accessToken: "tok-prod", environment: "production" };
    const configDir = fileWith({ staging: browserCredential, production });
    const result = await cli(["auth", "logout"], NO_WS, { auth: { keychain: unavailableKeychain(), configDir } });
    expect(result.code).toBe(0);
    expect(JSON.parse(readFileSync(join(configDir, "credentials.json"), "utf8"))).toEqual({ production });
  });

  test("[AUTH-011] succeeds with nothing stored", async () => {
    const result = await cli(["auth", "logout", "--output", "json"], NO_WS);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ signedIn: false, environment: "staging" });
  });
});

describe("DERIV_TOKEN", () => {
  let previous: string | undefined;

  beforeEach(() => {
    previous = process.env.DERIV_TOKEN;
    process.env.DERIV_TOKEN = "env-tok";
  });

  afterEach(() => {
    if (previous === undefined) delete process.env.DERIV_TOKEN;
    else process.env.DERIV_TOKEN = previous;
  });

  test("[CRED-003] status sends the stored token and reports where it's stored", async () => {
    const { gateway, auth } = await servers(200);
    const keychain = memoryKeychain({ staging: JSON.stringify(browserCredential) });
    const result = await cli(["auth", "status", "--output", "json"], NO_WS, { auth: fromProcess({ ...auth, keychain }) });
    expect(result.code).toBe(0);
    expect(gateway.requests.map((request) => request.headers.authorization)).toEqual(["Bearer tok-1"]);
    expect(JSON.parse(result.stdout)).toMatchObject({ signedIn: true, source: "keychain", scopes: ["trade", "account_manage"] });
  });

  test("[CRED-003] with nothing stored, a command that needs a sign-in exits 3 and contacts no server", async () => {
    const { gateway, auth } = await servers(200);
    const result = await cli(["balance", "--output", "json"], NO_WS, { auth: fromProcess(auth) });
    expect(result.code).toBe(3);
    expect(result.stderr).toContain("Not signed in");
    expect(gateway.requests).toHaveLength(0);
  });

  test("[CRED-003] a 401 says to run deriv auth login and never names DERIV_TOKEN", async () => {
    const { auth } = await servers(401);
    for (const format of ["table", "json"]) {
      const keychain = memoryKeychain({ staging: JSON.stringify(browserCredential) });
      const result = await cli(["auth", "status", "--output", format], NO_WS, { auth: fromProcess({ ...auth, keychain }) });
      expect(result.code, format).toBe(3);
      expect(result.stderr, format).toContain("deriv auth login");
      expect(result.stderr, format).not.toMatch(/DERIV_TOKEN|env-tok/);
    }
  });

  test("[AUTH-011] logout revokes only the stored token, never the DERIV_TOKEN value", async () => {
    const { gateway, authServer, auth } = await servers();
    const keychain = memoryKeychain({ staging: JSON.stringify(browserCredential) });
    const result = await cli(["auth", "logout", "--output", "table"], NO_WS, { auth: fromProcess({ ...auth, keychain }) });
    expect(result).toMatchObject({ code: 0, stderr: "" });
    expect(revokedTokens(authServer)).toEqual(["tok-1"]);
    expect(authServer.requests.map((request) => request.body).join("")).not.toContain("env-tok");
    expect(gateway.requests).toHaveLength(0);
    expect(keychain.entries.has("staging")).toBe(false);
  });

  test("[CRED-003] deriv auth login runs browser sign-in", async () => {
    const browser = await browserSignIn();
    const keychain = memoryKeychain();
    const result = await cli(["auth", "login", "--output", "json"], NO_WS, { auth: fromProcess({ ...browser.auth, keychain }) });
    expect(result.code).toBe(0);
    expect(browser.calls.opened).toBe(1);
    expect(JSON.parse(keychain.entries.get("staging") ?? "")).toMatchObject({ accessToken: "tok-1" });
    expect(result.stdout + result.stderr).not.toMatch(/DERIV_TOKEN|env-tok/);
  });
});

describe("table output", () => {
  test.each([
    ["production", "Signed in to Deriv\n"],
    ["staging", "Signed in to Deriv (staging)\n"],
  ] as const)("[AUTH-017] %s login uses the product label on the first line", async (environment, heading) => {
    const login = vi
      .spyOn(oauth, "browserLogin")
      .mockImplementation((_context, _open, store) => store({ ...browserCredential, environment }, new AbortController().signal));
    const accounts = '{"data":[{"account_id":"DOT90000001","account_type":"demo","status":"active","currency":"USD"}]}';
    const fetch = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async (_url, init) => (init?.method === "GET" ? new Response(accounts) : new Response(null, { status: 204 })));
    try {
      const auth = testAuth({ environment, keychain: unavailableKeychain() });
      const result = await cli(["auth", "login", "--output", "table"], NO_WS, { auth });
      expect(result.code).toBe(0);
      expect(result.stdout.match(/^[^\n]*\n/)?.[0]).toBe(heading);
      expect(result.stdout).toContain("  Default account:     DOT90000001 (demo)\n");
      expect(result.stdout).not.toMatch(/Stored in|Scopes|Expires|personal access token/);
      expect(result.stdout.endsWith(RISK)).toBe(true);
      expect(fetch).toHaveBeenCalledExactlyOnceWith(
        new URL("/trading/v1/options/accounts", auth.apiBaseUrl),
        expect.objectContaining({ method: "GET", headers: expect.objectContaining({ Authorization: "Bearer tok-1" }) }),
      );

      const product = environment === "staging" ? "Deriv (staging)" : "Deriv";
      const status = await cli(["auth", "status", "--output", "table"], NO_WS, { auth });
      expect(status.stdout.match(/^[^\n]*\n/)?.[0]).toBe(`${product} sign-in\n`);
      const logout = await cli(["auth", "logout", "--output", "table"], NO_WS, { auth });
      expect(logout.stdout).toContain(`✓ Signed out of ${product}. Deleted the token from `);

      for (const format of ["json", "ndjson"]) {
        const structured = await cli(["auth", "login", "--output", format], NO_WS, { auth });
        expect(structured.code).toBe(0);
        expect(JSON.parse(structured.stdout)).toEqual({
          signedIn: true,
          environment,
          source: "file",
          scopes: browserCredential.scopes,
          expiresAt: browserCredential.expiresAt,
          default_account: "DOT90000001",
          real_trading: false,
          allow_real_with_yes: true,
          max_stake: 500,
        });
        expect(structured.stderr.endsWith(RISK)).toBe(true);
      }
    } finally {
      login.mockRestore();
      fetch.mockRestore();
    }
  });

  test("[AUTH-017] status prints Signed in, where the token is stored, its scopes and its expiry", async () => {
    const { auth } = await servers(200);
    const keychain = memoryKeychain({ staging: JSON.stringify(browserCredential) });
    const browser = await cli(["auth", "status", "--output", "table"], NO_WS, { auth: { ...auth, keychain } });
    expect(browser.code).toBe(0);
    expect(browser.stdout).toBe(
      "Deriv (staging) sign-in\n" +
        "Signed in  yes\n" +
        "Stored in  OS keychain\n" +
        "Scopes     trade, account_manage\n" +
        "Expires    3 Nov 2026, 13:00 UTC\n",
    );
    const unknownExpiry = memoryKeychain({ staging: JSON.stringify({ ...browserCredential, expiresAt: null }) });
    const noExpiry = await cli(["auth", "status", "--output", "table"], NO_WS, { auth: { ...auth, keychain: unknownExpiry } });
    expect(noExpiry.stdout).toBe("Deriv (staging) sign-in\nSigned in  yes\nStored in  OS keychain\nScopes     trade, account_manage\n");
    const previous = process.env.DERIV_TOKEN;
    process.env.DERIV_TOKEN = "env-tok";
    try {
      const configDir = fileWith({ production: { ...browserCredential, environment: "production" } });
      const file = await cli(["auth", "status", "--output", "table"], NO_WS, {
        auth: fromProcess({ ...auth, keychain: unavailableKeychain(), configDir, environment: "production" }),
      });
      expect(file.stdout).toMatch(/^Deriv sign-in\n/);
      expect(file.stdout).toContain(`Stored in  ${join(configDir, "credentials.json")}\n`);
      expect(file.stdout + file.stderr).not.toMatch(/DERIV_TOKEN|env-tok/);
    } finally {
      if (previous === undefined) delete process.env.DERIV_TOKEN;
      else process.env.DERIV_TOKEN = previous;
    }
  });

  test("[AUTH-017] status shows the expiry in the local time zone", async () => {
    const { auth } = await servers(200);
    const keychain = memoryKeychain({ staging: JSON.stringify(browserCredential) });
    const dubai = await cli(["auth", "status", "--output", "table"], NO_WS, { auth: { ...auth, keychain, timeZone: "Asia/Dubai" } });
    expect(dubai.stdout).toContain("Expires    3 Nov 2026, 17:00 GST\n");
    const tbilisi = await cli(["auth", "status", "--output", "table"], NO_WS, { auth: { ...auth, keychain, timeZone: "Asia/Tbilisi" } });
    expect(tbilisi.stdout).toContain("Expires    3 Nov 2026, 17:00 GMT+4\n");
    const summer = memoryKeychain({ staging: JSON.stringify({ ...browserCredential, expiresAt: "2026-07-15T09:30:00.000Z" }) });
    const london = await cli(["auth", "status", "--output", "table"], NO_WS, { auth: { ...auth, keychain: summer, timeZone: "Europe/London" } });
    expect(london.stdout).toContain("Expires    15 Jul 2026, 10:30 BST\n");
    const json = await cli(["auth", "status", "--output", "json"], NO_WS, { auth: { ...auth, keychain, timeZone: "Asia/Dubai" } });
    expect(JSON.parse(json.stdout).expiresAt).toBe("2026-11-03T13:00:00.000Z");
  });

  test("[AUTH-017] shows the expiry in UTC when the local time zone can't be resolved", async () => {
    const { auth } = await servers(200);
    const keychain = memoryKeychain({ staging: JSON.stringify(browserCredential) });
    const result = await cli(["auth", "status", "--output", "table"], NO_WS, { auth: { ...auth, keychain, timeZone: "Etc/Unknown" } });
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("Expires    3 Nov 2026, 13:00 UTC\n");
  });

  test("[AUTH-017] json keeps the full record with the environment in a production build", async () => {
    const { auth } = await servers(200);
    const keychain = memoryKeychain({ production: JSON.stringify({ ...browserCredential, environment: "production" }) });
    const status = await cli(["auth", "status", "--output", "json"], NO_WS, { auth: { ...auth, keychain, environment: "production" } });
    expect(JSON.parse(status.stdout)).toEqual({
      signedIn: true,
      environment: "production",
      source: "keychain",
      scopes: ["trade", "account_manage"],
      expiresAt: "2026-11-03T13:00:00.000Z",
    });
    const logout = await cli(["auth", "logout", "--output", "ndjson"], NO_WS, { auth: { ...auth, keychain, environment: "production" } });
    expect(logout.stdout).toBe('{"signedIn":false,"environment":"production"}\n');
  });

  test("[AUTH-017] logout says it signed out and where it deleted the token from", async () => {
    const { auth } = await servers();
    const keychain = memoryKeychain({ staging: JSON.stringify(browserCredential) });
    const fromKeychain = await cli(["auth", "logout", "--output", "table"], NO_WS, { auth: { ...auth, keychain } });
    expect(fromKeychain).toMatchObject({ code: 0, stderr: "", stdout: "✓ Signed out of Deriv (staging). Deleted the token from the OS keychain.\n" });
    const configDir = fileWith({ production: { ...browserCredential, environment: "production" } });
    const fromFile = await cli(["auth", "logout", "--output", "table"], NO_WS, {
      auth: { ...auth, keychain: unavailableKeychain(), configDir, environment: "production" },
    });
    expect(fromFile.stdout).toBe(`✓ Signed out of Deriv. Deleted the token from ${join(configDir, "credentials.json")}.\n`);
    const nothing = await cli(["auth", "logout", "--output", "table"], NO_WS);
    expect(nothing.stdout).toBe("✓ Signed out of Deriv (staging).\n");
  });

  test("[AUTH-017] logout writes its warnings to stderr and the sign-out line to stdout", async () => {
    const keychain = memoryKeychain({ staging: JSON.stringify(browserCredential) });
    const result = await cli(["auth", "logout", "--output", "table"], NO_WS, { auth: { keychain } });
    expect(result.code).toBe(0);
    expect(result.stderr).toMatch(/^Warning: [^\n]*revoked[^\n]*\n$/);
    expect(result.stdout).toBe("✓ Signed out of Deriv (staging). Deleted the token from the OS keychain.\n");
  });
});

describe("the sign-in summary", () => {
  const ACCOUNTS = readFileSync(new URL("./fixtures/accounts.json", import.meta.url), "utf8");

  /** Signs in through the browser against a gateway whose account list replies `status` with `body`, in `format`, with `config` as the config file. */
  async function browserLogin(options: { format?: string; config?: string; body?: string; status?: number; auth?: Partial<AuthContext> } = {}) {
    const gateway = await stub((_request, response) => json(response, options.status ?? 200, options.body ?? ACCOUNTS));
    const browser = await browserSignIn();
    const keychain = memoryKeychain();
    const configDir = testAuth().configDir;
    const configFile = join(configDir, "config.staging.json");
    if (options.config !== undefined) writeFileSync(configFile, options.config);
    const result = await cli(["auth", "login", "--output", options.format ?? "table"], NO_WS, {
      auth: { ...browser.auth, apiBaseUrl: gateway.url, keychain, configDir, ...options.auth },
    });
    return { ...result, gateway, keychain, configDir, configFile };
  }

  test("[AUTH-018] a browser sign-in with the defaults prints the summary and the risk lines", async () => {
    const result = await browserLogin();
    expect(result.code).toBe(0);
    expect(result.stdout).toBe(
      "Signed in to Deriv (staging)\n" +
        "This CLI can trade on your accounts, including real money.\n" +
        "  Default account:     DOT90000001 (demo)\n" +
        `  Real-money trading:  off   (turn on in ${result.configFile})\n` +
        "  Trades with --yes:   on for all real accounts\n" +
        "  Real stake limit:    500.00 USD per trade\n" +
        RISK,
    );
    expect(result.stdout).not.toContain("tok-1");
  });

  test("[AUTH-018] deriv auth login --with-token prints no summary", async () => {
    const result = await cli(["auth", "login", "--with-token", "--output", "table"], NO_WS, { auth: spies("pat-1").overrides });
    expect(result.code).toBe(2);
    expect(result.stdout).toBe("");
    expect(result.stdout + result.stderr).not.toMatch(/Signed in to|You could lose/);
  });

  test("[AUTH-018] settings written for some or all real accounts show as the defaults after the reset", async () => {
    for (const config of [
      '{"real_trading":["ROT90000002","ROT90000003"],"allow_real_with_yes":["ROT90000002"]}',
      '{"real_trading":true,"allow_real_with_yes":false}',
    ]) {
      const result = await browserLogin({ config });
      expect(result.stdout, config).toContain(`  Real-money trading:  off   (turn on in ${result.configFile})\n`);
      expect(result.stdout, config).toContain("  Trades with --yes:   on for all real accounts\n");
      expect(result.stdout, config).not.toMatch(/on for .+ only\n/);
    }
  });

  test("[AUTH-018] a stake limit in the file shows as the default after the reset, and no shared currency", async () => {
    for (const config of ['{"max_stake":1000.00}', '{"max_stake":false}', '{"max_stake":"lots"}']) {
      const result = await browserLogin({ config });
      expect(result.stdout, config).toContain("  Real stake limit:    500.00 USD per trade\n");
    }
    const mixed = await browserLogin({
      body: ACCOUNTS.replace('"currency":"USD","group":"row","balance":25.50', '"currency":"EUR","group":"row","balance":25.50'),
    });
    expect(mixed.stdout).toContain("  Real stake limit:    500.00 per trade, in each account's currency\n");
  });

  test("[AUTH-018] a saved real account is the default, and no account that can be chosen says so", async () => {
    const saved = await browserLogin({ config: '{"default_account":"ROT90000002"}' });
    expect(saved.stdout).toContain("  Default account:     DOT90000001 (demo)\n");
    const realOnly = await browserLogin({ body: ACCOUNTS.replace('"account_type":"demo"', '"account_type":"real"') });
    expect(realOnly.stdout).toContain("  Default account:     none chosen. Run `deriv accounts use <id>` to choose one.\n");
  });

  test("[AUTH-018] JSON output adds the settings to the record and writes the risk lines to stderr", async () => {
    const result = await browserLogin({ format: "json", config: '{"real_trading":["ROT90000002"]}' });
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      signedIn: true,
      default_account: "DOT90000001",
      real_trading: false,
      allow_real_with_yes: true,
    });
    expect(result.stdout).toContain('"max_stake": 500.00');
    expect(result.stdout).not.toContain("You could lose");
    expect(result.stderr.endsWith(RISK)).toBe(true);
    expect(result.stderr.split(RISK)).toHaveLength(2);
  });

  test("[AUTH-018] a config file that can't be replaced stops the sign-in before the browser opens", async () => {
    const configDir = testAuth().configDir;
    const configFile = join(configDir, "config.staging.json");
    mkdirSync(configFile);
    for (const format of ["table", "json"]) {
      const opened = { count: 0 };
      const result = await browserLogin({ format, auth: { configDir, openBrowser: async () => void opened.count++ } });
      expect(result.code, format).toBe(1);
      expect(opened.count, format).toBe(0);
      expect(result.keychain.calls, format).toEqual([]);
      expect(result.stdout, format).toBe("");
      expect(result.stderr, format).toContain(
        `Couldn't reset your settings in ${configFile}, so you weren't signed in. Delete the file, or make its folder writable, then run \`deriv auth login\` again.`,
      );
      expect(result.stderr, format).not.toContain("unknown: fix the config file");
    }
  });
});

describe("a user with no Options accounts", () => {
  const notFound = async () => stub((_request, response) => json(response, 404, "Not Found"));

  test("[AUTH-019] a browser sign-in with a 404 account list stores the token and says there are no accounts yet", async () => {
    const gateway = await notFound();
    const browser = await browserSignIn();
    const keychain = memoryKeychain();
    const auth = { ...browser.auth, apiBaseUrl: gateway.url, keychain };
    const table = await cli(["auth", "login", "--output", "table"], NO_WS, { auth });
    expect(table.code).toBe(0);
    expect(keychain.entries.has("staging")).toBe(true);
    expect(table.stdout).toContain("  Options accounts:    none yet. Create a demo one with `deriv accounts create --type demo`.\n");
    expect(table.stdout).not.toContain("Default account");
    const json = await cli(["auth", "login", "--output", "json"], NO_WS, { auth });
    expect(JSON.parse(json.stdout)).toMatchObject({ signedIn: true, default_account: null });
  });

  test("[AUTH-019] a PAT piped to --with-token exits 2, stores nothing and sends no request", async () => {
    const gateway = await notFound();
    const keychain = memoryKeychain();
    const result = await cli(["auth", "login", "--with-token", "--output", "json"], NO_WS, {
      auth: { apiBaseUrl: gateway.url, keychain, ...spies("pat-1").overrides },
    });
    expect(result.code).toBe(2);
    expect(JSON.parse(result.stderr).error.message).toBe("Unknown option.");
    expect(keychain.entries.size).toBe(0);
    expect(gateway.requests).toHaveLength(0);
  });

  test("[AUTH-019] status with no accounts adds the Options accounts row, and JSON is unchanged", async () => {
    const gateway = await notFound();
    const keychain = memoryKeychain({ staging: JSON.stringify(browserCredential) });
    const table = await cli(["auth", "status", "--output", "table"], NO_WS, { auth: { apiBaseUrl: gateway.url, keychain } });
    expect(table.code).toBe(0);
    expect(table.stdout).toContain(
      "Signed in         yes\nOptions accounts  none yet. Create a demo one with `deriv accounts create --type demo`.\n",
    );
    const json = await cli(["auth", "status", "--output", "json"], NO_WS, { auth: { apiBaseUrl: gateway.url, keychain } });
    expect(Object.keys(JSON.parse(json.stdout))).toEqual(["signedIn", "environment", "source", "scopes", "expiresAt"]);
  });

  test("[AUTH-019] status with accounts has no Options accounts row", async () => {
    const accounts = '{"data":[{"account_id":"DOT90000001","account_type":"demo","status":"active","currency":"USD"}]}';
    const gateway = await stub((_request, response) => json(response, 200, accounts));
    const keychain = memoryKeychain({ staging: JSON.stringify(browserCredential) });
    const result = await cli(["auth", "status", "--output", "table"], NO_WS, { auth: { apiBaseUrl: gateway.url, keychain } });
    expect(result.code).toBe(0);
    expect(result.stdout).not.toContain("Options accounts");
  });

  test("[AUTH-019] a 401 on the account list during deriv auth status exits 3 and says to run deriv auth login", async () => {
    const { auth } = await servers(401);
    const keychain = memoryKeychain({ staging: JSON.stringify(browserCredential) });
    const result = await cli(["auth", "status", "--output", "json"], NO_WS, { auth: { ...auth, keychain } });
    expect(result.code).toBe(3);
    expect(JSON.parse(result.stderr).error.message).toContain("deriv auth login");
  });
});

describe("per-environment storage", () => {
  test("[CRED-001] a staging build doesn't use the production keychain entry", async () => {
    const { gateway, auth } = await servers(200);
    const keychain = memoryKeychain({ production: JSON.stringify({ ...browserCredential, environment: "production" }) });
    const result = await cli(["auth", "status", "--output", "json"], NO_WS, { auth: { ...auth, keychain } });
    expect(result.code).toBe(3);
    expect(result.stderr).toContain("Not signed in");
    expect(gateway.requests).toHaveLength(0);
  });

  test("[CRED-001] a macOS keychain that refuses fails the sign-in and writes no credentials file", async () => {
    const { gateway } = await servers(200);
    const browser = await browserSignIn();
    const configDir = testAuth().configDir;
    const refusing = osKeychain("darwin", throwingKeyring("Platform failure: User interaction is not allowed."));
    const result = await cli(["auth", "login", "--output", "json"], NO_WS, {
      auth: { ...browser.auth, apiBaseUrl: gateway.url, keychain: refusing, configDir },
    });
    expect(result.code).toBe(1);
    expect(JSON.parse(result.stderr.trimEnd().split("\n").at(-1) ?? "").error.message).toBe(
      "The OS keychain refused access. Unlock it or allow access, then try again. In an SSH session, run `security unlock-keychain` first.",
    );
    expect(result.stdout).toBe("");
    expect(existsSync(join(configDir, "credentials.json"))).toBe(false);
  });

  test("[CRED-001] [AUTH-011] a Linux keychain that refuses, or a native module that can't load, fails status with exit 1 and no gateway request", async () => {
    const { gateway, auth } = await servers(200);
    for (const [name, keychain, message] of unusableKeychains()) {
      const result = await cli(["auth", "status", "--output", "json"], NO_WS, { auth: { ...auth, keychain } });
      expect(result.code, name).toBe(1);
      expect(result.stdout, name).toBe("");
      expect(JSON.parse(result.stderr).error.message, name).toBe(message);
    }
    expect(gateway.requests).toHaveLength(0);
  });

  test("[CRED-001] [CRED-002] a keychain that refuses or can't load still uses a file token for status, and exits 0", async () => {
    const { gateway, auth } = await servers(200);
    const darwin = osKeychain("darwin", throwingKeyring("Platform failure: User interaction is not allowed."));
    const keychains: [string, ReturnType<typeof osKeychain>][] = [
      ...unusableKeychains().map(([name, keychain]): [string, ReturnType<typeof osKeychain>] => [name, keychain]),
      ["darwin refused", darwin],
    ];
    for (const [name, keychain] of keychains) {
      const configDir = fileWith({ staging: browserCredential });
      const result = await cli(["auth", "status", "--output", "json"], NO_WS, { auth: { ...auth, keychain, configDir } });
      expect(result.code, name).toBe(0);
      expect(JSON.parse(result.stdout), name).toMatchObject({ source: "file" });
    }
    expect(gateway.requests.map((request) => request.headers.authorization)).toEqual(Array(3).fill("Bearer tok-1"));
  });

  test("[CRED-001] [AUTH-005] a Linux keychain that refuses, or a native module that can't load, fails the sign-in, writes no file and revokes the token", async () => {
    const { gateway } = await servers(200);
    for (const [name, keychain, message] of unusableKeychains()) {
      const browser = await browserSignIn();
      const configDir = testAuth().configDir;
      const result = await cli(["auth", "login", "--output", "json"], NO_WS, {
        auth: { ...browser.auth, apiBaseUrl: gateway.url, keychain, configDir },
      });
      expect(result.code, name).toBe(1);
      expect(result.stdout, name).toBe("");
      expect(JSON.parse(result.stderr.trimEnd().split("\n").at(-1) ?? "").error.message, name).toBe(message);
      expect(existsSync(join(configDir, "credentials.json")), name).toBe(false);
      expect(revokedTokens(browser.authServer), name).toEqual(["tok-1"]);
    }
  });

  test("[CRED-001] [AUTH-005] a keychain write refused on Linux fails the sign-in, writes no file and revokes the token", async () => {
    const { gateway } = await servers(200);
    const browser = await browserSignIn();
    const configDir = testAuth().configDir;
    const refusal = "The OS keychain refused access. Unlock it or allow access, then try again.";
    const keychain = failingKeychain({ set: new KeychainError(refusal) });
    const result = await cli(["auth", "login", "--output", "json"], NO_WS, {
      auth: { ...browser.auth, apiBaseUrl: gateway.url, keychain, configDir },
    });
    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    expect(JSON.parse(result.stderr.trimEnd().split("\n").at(-1) ?? "").error.message).toBe(refusal);
    expect(keychain.calls).toEqual(["get", "set"]);
    expect(existsSync(join(configDir, "credentials.json"))).toBe(false);
    expect(revokedTokens(browser.authServer)).toEqual(["tok-1"]);
  });

  test("[CRED-001] a file entry written while the keychain was unreachable wins over an older keychain entry, and logout removes both", async () => {
    const { gateway, auth } = await servers(200);
    const stored = (accessToken: string) => ({ ...browserCredential, accessToken });
    const keychain = memoryKeychain({ staging: JSON.stringify(stored("old")) });
    const configDir = fileWith({ staging: stored("new") });
    const status = await cli(["auth", "status", "--output", "json"], NO_WS, { auth: { ...auth, keychain, configDir } });
    expect(status.code).toBe(0);
    expect(JSON.parse(status.stdout)).toMatchObject({ source: "file" });
    expect(gateway.requests.map((request) => request.headers.authorization)).toEqual(["Bearer new"]);
    const logout = await cli(["auth", "logout", "--output", "json"], NO_WS, { auth: { ...auth, keychain, configDir } });
    expect(logout.code).toBe(0);
    expect(keychain.entries.has("staging")).toBe(false);
    expect(existsSync(join(configDir, "credentials.json"))).toBe(false);
  });

  test("[CRED-001] a file entry that isn't a credential can't be read, and no token is sent", async () => {
    const { gateway, auth } = await servers(200);
    const noToken = { expiresAt: browserCredential.expiresAt, scopes: browserCredential.scopes, environment: "staging" };
    for (const entry of ["abc", noToken, { ...browserCredential, accessToken: 7 }, { ...browserCredential, scopes: "trade" }]) {
      const configDir = fileWith({ staging: entry });
      const result = await cli(["auth", "status", "--output", "table"], NO_WS, { auth: { ...auth, keychain: memoryKeychain(), configDir } });
      expect(result.code, JSON.stringify(entry)).toBe(1);
      expect(result.stderr).toContain(
        `The credentials file ${join(configDir, "credentials.json")} can't be read. Run \`deriv auth logout\`, then sign in again.`,
      );
    }
    expect(gateway.requests).toHaveLength(0);
  });

  test("[CRED-001] a corrupt credentials file doesn't fail a sign-in stored in the keychain, and warns once", async () => {
    const { gateway } = await servers(200);
    const browser = await browserSignIn();
    const keychain = memoryKeychain();
    const configDir = testAuth().configDir;
    const file = join(configDir, "credentials.json");
    writeFileSync(file, "{not json");
    const result = await cli(["auth", "login", "--output", "json"], NO_WS, {
      auth: { ...browser.auth, apiBaseUrl: gateway.url, keychain, configDir },
    });
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ signedIn: true, source: "keychain" });
    expect(JSON.parse(keychain.entries.get("staging") ?? "")).toMatchObject({ accessToken: "tok-1" });
    expectWarnedOnce(result.stderr, `Warning: couldn't update ${file}; delete it.\n`);
  });

  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "[CRED-001] [AUTH-028] a readable file entry that can't be removed after a keychain write warns that the CLI keeps using it, and isn't revoked",
    async () => {
      const { gateway } = await servers(200);
      const browser = await browserSignIn();
      const keychain = memoryKeychain();
      const configDir = fileWith({ staging: { ...browserCredential, accessToken: "at-0" } });
      const file = join(configDir, "credentials.json");
      const set = keychain.set;
      const get = keychain.get;
      keychain.set = async (account, value) => {
        await set(account, value);
        chmodSync(configDir, 0o500);
      };
      keychain.get = async (account) => {
        chmodSync(configDir, 0o700);
        return get(account);
      };
      try {
        const result = await cli(["auth", "login", "--output", "json"], NO_WS, {
          auth: { ...browser.auth, apiBaseUrl: gateway.url, keychain, configDir },
        });
        expect(result.code).toBe(0);
        expect(JSON.parse(result.stdout)).toMatchObject({ signedIn: true, source: "keychain" });
        expect(JSON.parse(keychain.entries.get("staging") ?? "")).toMatchObject({ accessToken: "tok-1" });
        expectWarnedOnce(
          result.stderr,
          `Warning: couldn't remove the old token from ${file}. The CLI keeps using that token until you delete the file.\n`,
        );
        expect(revokedTokens(browser.authServer)).toEqual([]);
      } finally {
        chmodSync(configDir, 0o700);
      }
    },
  );

  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "[CRED-001] an unreadable credentials file after a keychain write warns to delete it",
    async () => {
      const { gateway } = await servers(200);
      const browser = await browserSignIn();
      const keychain = memoryKeychain();
      const configDir = fileWith({ staging: { ...browserCredential, accessToken: "old" } });
      const file = join(configDir, "credentials.json");
      chmodSync(file, 0o000);
      try {
        const result = await cli(["auth", "login", "--output", "json"], NO_WS, {
          auth: { ...browser.auth, apiBaseUrl: gateway.url, keychain, configDir },
        });
        expect(result.code).toBe(0);
        expect(JSON.parse(result.stdout)).toMatchObject({ signedIn: true, source: "keychain" });
        expectWarnedOnce(result.stderr, `Warning: couldn't update ${file}; delete it.\n`);
      } finally {
        chmodSync(file, 0o600);
      }
    },
  );
});

/** Linux keychains that fail closed, as a name, the keychain and the message a command prints. */
function unusableKeychains(): [string, ReturnType<typeof osKeychain>, string][] {
  const refusing = osKeychain("linux", throwingKeyring("Couldn't access platform storage: Secret Service: unlock prompt was dismissed"));
  const unloadable = osKeychain("linux", () => Promise.reject(new Error("Cannot find native binding")));
  return [
    ["refused", refusing, "The OS keychain refused access. Unlock it or allow access, then try again."],
    ["not loaded", unloadable, "The OS keychain couldn't be loaded."],
  ];
}

/** The tokens the auth server was asked to revoke, sorted. */
function revokedTokens(server: HttpStub): (string | null)[] {
  return server.requests
    .filter((request) => request.path === "/oauth2/revoke")
    .map((request) => new URLSearchParams(request.body).get("token"))
    .sort();
}

/** A browser sign-in's stderr: the waiting lines, then `warning` once, then the risk lines. */
function expectWarnedOnce(stderr: string, warning: string): void {
  expect(stderr.endsWith(`${warning}${RISK}`)).toBe(true);
  expect(stderr.split(warning)).toHaveLength(2);
}

function fileWith(entries: Record<string, unknown>): string {
  const { configDir } = testAuth();
  writeFileSync(join(configDir, "credentials.json"), JSON.stringify(entries));
  return configDir;
}

describe("sign-in and sign-out reset the settings", () => {
  const ALL_FOUR = { default_account: "ROT90000002", real_trading: ["ROT90000002"], allow_real_with_yes: false, max_stake: "1000.00" };
  const ACCOUNT_LIST = readFileSync(new URL("./fixtures/accounts.json", import.meta.url), "utf8");

  async function login(configDir: string) {
    const gateway = await stub((_request, response) => json(response, 200, ACCOUNT_LIST));
    const browser = await browserSignIn();
    return cli(["auth", "login", "--output", "json"], NO_WS, {
      auth: { ...browser.auth, apiBaseUrl: gateway.url, keychain: memoryKeychain(), configDir },
    });
  }

  async function logout(configDir: string, stored = true) {
    const { auth } = await servers();
    const keychain = memoryKeychain(stored ? { staging: JSON.stringify(browserCredential) } : {});
    return cli(["auth", "logout", "--output", "json"], NO_WS, { auth: { ...auth, keychain, configDir } });
  }

  const commands = [
    ["login", (configDir: string) => login(configDir)],
    ["logout", (configDir: string) => logout(configDir)],
    ["logout with nothing stored", (configDir: string) => logout(configDir, false)],
  ] as const;

  for (const [name, command] of commands) {
    test(`[AUTH-021] ${name} resets a file with all four settings to {}`, async () => {
      const configDir = testAuth().configDir;
      const configFile = join(configDir, "config.staging.json");
      const production = join(configDir, "config.json");
      const warned = join(configDir, "yes-warned.staging.json");
      writeFileSync(configFile, JSON.stringify(ALL_FOUR));
      writeFileSync(production, JSON.stringify(ALL_FOUR));
      const productionWarned = join(configDir, "yes-warned.json");
      writeFileSync(warned, '{"accounts":["ROT90000002"],"all":true}');
      writeFileSync(productionWarned, '{"accounts":["ROT90000002"],"all":true}');
      const result = await command(configDir);
      expect(result.code).toBe(0);
      expect(readFileSync(configFile, "utf8")).toBe("{}\n");
      expect(JSON.parse(readFileSync(production, "utf8"))).toEqual(ALL_FOUR);
      expect(existsSync(warned)).toBe(false);
      expect(readFileSync(productionWarned, "utf8")).toBe('{"accounts":["ROT90000002"],"all":true}');
      expect(result.stderr).not.toContain("reset your settings");
    });

    test(`[AUTH-021] ${name} with no config file creates none`, async () => {
      const configDir = testAuth().configDir;
      const result = await command(configDir);
      expect(result.code).toBe(0);
      expect(existsSync(join(configDir, "config.staging.json"))).toBe(false);
    });

    test(`[AUTH-021] ${name} resets a file that isn't valid JSON and still succeeds`, async () => {
      const configDir = testAuth().configDir;
      const configFile = join(configDir, "config.staging.json");
      writeFileSync(configFile, "{not json");
      const result = await command(configDir);
      expect(result.code).toBe(0);
      expect(readFileSync(configFile, "utf8")).toBe("{}\n");
    });
  }

  test("[AUTH-021] the sign-in summary after the reset shows the defaults", async () => {
    const configDir = testAuth().configDir;
    writeFileSync(join(configDir, "config.staging.json"), JSON.stringify(ALL_FOUR));
    const result = await login(configDir);
    expect(JSON.parse(result.stdout)).toMatchObject({ default_account: "DOT90000001", real_trading: false, allow_real_with_yes: true });
    expect(result.stdout).toContain('"max_stake": 500.00');
  });

  test.skipIf(process.platform === "win32")(
    "[AUTH-021] a readable config file that can't be replaced stops login and only warns at logout",
    async () => {
      const configDir = testAuth().configDir;
      const configFile = join(configDir, "config.staging.json");
      writeFileSync(configFile, JSON.stringify({ real_trading: true }));
      // A folder at the temporary path makes the replace fail while the file stays readable.
      mkdirSync(`${configFile}.${process.pid}.tmp`);
      const browser = await browserSignIn();
      const keychain = memoryKeychain();
      const signIn = await cli(["auth", "login", "--output", "json"], NO_WS, { auth: { ...browser.auth, keychain, configDir } });
      expect(signIn.code).toBe(1);
      expect(browser.calls.opened).toBe(0);
      expect(keychain.calls).toEqual([]);
      expect(JSON.parse(signIn.stderr).error.message).toBe(
        `Couldn't reset your settings in ${configFile}, so you weren't signed in. Delete the file, or make its folder writable, then run \`deriv auth login\` again.`,
      );
      expect(JSON.parse(readFileSync(configFile, "utf8"))).toEqual({ real_trading: true });
      const signOut = await logout(configDir);
      expect(signOut.code).toBe(0);
      expect(signOut.stderr).toContain(`Warning: couldn't reset your settings in ${configFile}. Delete the file to go back to the defaults.\n`);
    },
  );

  test("[AUTH-021] a yes-warned file that can't be deleted stops login and only warns at logout", async () => {
    const configDir = testAuth().configDir;
    const warned = join(configDir, "yes-warned.staging.json");
    mkdirSync(join(warned, "inside"), { recursive: true });
    const browser = await browserSignIn();
    const keychain = memoryKeychain();
    const signIn = await cli(["auth", "login", "--output", "json"], NO_WS, { auth: { ...browser.auth, keychain, configDir } });
    expect(signIn.code).toBe(1);
    expect(browser.calls.opened).toBe(0);
    expect(keychain.calls).toEqual([]);
    expect(JSON.parse(signIn.stderr).error.message).toContain(`Couldn't reset your settings in ${warned}, so you weren't signed in.`);
    const signOut = await logout(configDir);
    expect(signOut.code).toBe(0);
    expect(signOut.stderr).toContain(`Warning: couldn't reset your settings in ${warned}. Delete the file to go back to the defaults.\n`);
  });

  test("[AUTH-021] a sign-in cancelled after the reset leaves the settings reset", async () => {
    const configDir = testAuth().configDir;
    const configFile = join(configDir, "config.staging.json");
    writeFileSync(configFile, JSON.stringify(ALL_FOUR));
    const keychain = memoryKeychain();
    const openBrowser = async (url: string) => {
      const opened = new URL(url);
      const callback = new URL(opened.searchParams.get("redirect_uri") ?? "");
      callback.hostname = "127.0.0.1";
      callback.search = new URLSearchParams({ error: "access_denied", state: opened.searchParams.get("state") ?? "" }).toString();
      void fetch(callback).then((page) => page.text());
    };
    const result = await cli(["auth", "login", "--output", "json"], NO_WS, { auth: { openBrowser, keychain, configDir } });
    expect(result.code).toBe(1);
    expect(keychain.entries.has("staging")).toBe(false);
    expect(readFileSync(configFile, "utf8")).toBe("{}\n");
  });

  test("[AUTH-021] a failed sign-in leaves the config file as it is", async () => {
    const configDir = testAuth().configDir;
    const configFile = join(configDir, "config.staging.json");
    writeFileSync(configFile, JSON.stringify(ALL_FOUR));
    const result = await cli(["auth", "login", "--output", "json"], NO_WS, { auth: { clientId: undefined, configDir } });
    expect(result.code).not.toBe(0);
    expect(JSON.parse(readFileSync(configFile, "utf8"))).toEqual(ALL_FOUR);
  });
});

describe("refresh tokens in auth commands", () => {
  const iso = (offsetMs: number) => new Date(TEST_NOW + offsetMs).toISOString();
  const refreshable = (extra: object = {}): Credential => ({
    accessToken: "at-1",
    expiresAt: iso(-1000),
    refreshToken: "rt-1",
    refreshExpiresAt: iso(10 * 86_400_000),
    scopes: ["trade", "account_manage", "offline_access"],
    environment: "staging",
    ...extra,
  });
  const ROTATED = { access_token: "at-2", expires_in: 3600, refresh_token: "rt-2", refresh_token_expires_in: 86_400, token_type: "Bearer" };
  const isRoot = process.platform === "win32" || process.getuid?.() === 0;

  async function refreshing(tokenStatus = 200, tokenBody: unknown = ROTATED) {
    const gateway = await stub((_request, response) => json(response, 200, { data: [{ account_id: "DOT1" }] }));
    const authServer = await stub((request, response) =>
      request.path === "/oauth2/token" ? json(response, tokenStatus, tokenBody) : json(response, 200, {}),
    );
    return { gateway, authServer, auth: { apiBaseUrl: gateway.url, authBaseUrl: authServer.url, issuer: authServer.url } };
  }

  test("[AUTH-009] [AUTH-030] status refreshes an expired access token before the account check and reports the rotated refresh expiry", async () => {
    const { gateway, authServer, auth } = await refreshing();
    const keychain = memoryKeychain({ staging: JSON.stringify(refreshable()) });
    const result = await cli(["auth", "status", "--output", "json"], NO_WS, { auth: { ...auth, keychain } });
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      signedIn: true,
      environment: "staging",
      source: "keychain",
      scopes: ["trade", "account_manage", "offline_access"],
      expiresAt: iso(86_400_000),
    });
    expect(authServer.requests.map((request) => request.path)).toEqual(["/oauth2/token"]);
    expect(gateway.requests.map((request) => request.headers.authorization)).toEqual(["Bearer at-2"]);
    expect(JSON.parse(keychain.entries.get("staging") ?? "")).toMatchObject({
      accessToken: "at-2",
      refreshToken: "rt-2",
      refreshExpiresAt: iso(86_400_000),
    });
    expect(result.stdout + result.stderr).not.toMatch(/at-1|rt-1|at-2|rt-2/);
  });

  test("[AUTH-009] [AUTH-017] status shows the refresh token's expiry as Expires when a refresh token is stored", async () => {
    const { auth } = await refreshing();
    const live = refreshable({ expiresAt: iso(3_600_000), refreshExpiresAt: "2026-12-03T10:07:00.000Z" });
    const keychain = memoryKeychain({ staging: JSON.stringify(live) });
    const table = await cli(["auth", "status", "--output", "table"], NO_WS, { auth: { ...auth, keychain } });
    expect(table.stdout).toBe(
      "Deriv (staging) sign-in\nSigned in  yes\nStored in  OS keychain\nScopes     trade, account_manage, offline_access\nExpires    3 Dec 2026, 10:07 UTC\n",
    );
    const asJson = await cli(["auth", "status", "--output", "json"], NO_WS, { auth: { ...auth, keychain } });
    expect(JSON.parse(asJson.stdout).expiresAt).toBe("2026-12-03T10:07:00.000Z");
  });

  test("[AUTH-009] [AUTH-017] status leaves Expires out and reports null when the refresh expiry is unknown", async () => {
    const { auth } = await refreshing();
    const keychain = memoryKeychain({ staging: JSON.stringify(refreshable({ expiresAt: iso(3_600_000), refreshExpiresAt: null })) });
    const table = await cli(["auth", "status", "--output", "table"], NO_WS, { auth: { ...auth, keychain } });
    expect(table.stdout).not.toContain("Expires");
    const asJson = await cli(["auth", "status", "--output", "json"], NO_WS, { auth: { ...auth, keychain } });
    expect(JSON.parse(asJson.stdout).expiresAt).toBeNull();
  });

  test("[AUTH-009] status keeps reporting the access token's expiry when no refresh token is stored", async () => {
    const { auth, authServer } = await refreshing();
    const plain = { accessToken: "at-1", expiresAt: iso(3_600_000), scopes: ["trade"], environment: "staging" };
    const keychain = memoryKeychain({ staging: JSON.stringify(plain) });
    const result = await cli(["auth", "status", "--output", "json"], NO_WS, { auth: { ...auth, keychain } });
    expect(JSON.parse(result.stdout).expiresAt).toBe(iso(3_600_000));
    expect(authServer.requests).toHaveLength(0);
  });

  test("[AUTH-009] [AUTH-031] status exits 3 when the refresh is refused, and 1 when the auth server fails, sending no gateway request", async () => {
    for (const [status, code] of [
      [400, 3],
      [503, 1],
    ] as const) {
      const { gateway, auth } = await refreshing(status, { error: "invalid_grant" });
      const keychain = memoryKeychain({ staging: JSON.stringify(refreshable()) });
      const result = await cli(["auth", "status", "--output", "json"], NO_WS, { auth: { ...auth, keychain } });
      expect(result.code, String(status)).toBe(code);
      expect(result.stdout, String(status)).toBe("");
      expect(gateway.requests, String(status)).toHaveLength(0);
      expect(JSON.parse(keychain.entries.get("staging") ?? "")).toMatchObject({ accessToken: "at-1", refreshToken: "rt-1" });
    }
    const { auth } = await refreshing(400, {});
    const refused = await cli(["auth", "status", "--output", "json"], NO_WS, {
      auth: { ...auth, keychain: memoryKeychain({ staging: JSON.stringify(refreshable()) }) },
    });
    expect(JSON.parse(refused.stderr).error.message).toBe("Your sign-in isn't valid or has expired. Run `deriv auth login`.");
  });

  test("[AUTH-002] [AUTH-017] a sign-in with a refresh token prints the refresh token's expiry as expiresAt", async () => {
    const authServer = await stub((request, response) =>
      json(
        response,
        200,
        request.path === "/oauth2/token"
          ? { access_token: "tok-1", expires_in: 3600, refresh_token: "rt-1", scope: "trade account_manage offline_access", token_type: "Bearer" }
          : {},
      ),
    );
    const browser = await browserSignIn();
    const keychain = memoryKeychain();
    const result = await cli(["auth", "login", "--output", "json"], NO_WS, {
      auth: { ...browser.auth, authBaseUrl: authServer.url, issuer: authServer.url, keychain },
    });
    const stored = JSON.parse(keychain.entries.get("staging") ?? "") as Credential;
    expect(result.code).toBe(0);
    expect(stored.refreshToken).toBe("rt-1");
    expect(JSON.parse(result.stdout).expiresAt).toBe(stored.refreshExpiresAt);
    expect(stored.refreshExpiresAt).toBe(iso(30 * 86_400_000));
    expect(result.stdout + result.stderr).not.toContain("rt-1");
  });

  test("[AUTH-011] [AUTH-028] logout revokes the access token and the refresh token, then deletes both", async () => {
    const { authServer, auth } = await servers();
    const keychain = memoryKeychain({ staging: JSON.stringify(refreshable()) });
    const result = await cli(["auth", "logout", "--output", "json"], NO_WS, { auth: { ...auth, keychain } });
    expect(result).toMatchObject({ code: 0, stderr: "" });
    expect(revokedTokens(authServer)).toEqual(["at-1", "rt-1"]);
    for (const request of authServer.requests) expect(new URLSearchParams(request.body).get("client_id")).toBe(TEST_CLIENT_ID);
    expect(keychain.entries.has("staging")).toBe(false);
  });

  test("[AUTH-011] [AUTH-028] logout revokes every distinct access and refresh token across the keychain and the file", async () => {
    const { authServer, auth } = await servers();
    const keychain = memoryKeychain({ staging: JSON.stringify(refreshable()) });
    const configDir = fileWith({ staging: refreshable({ accessToken: "at-1", refreshToken: "rt-3" }) });
    const result = await cli(["auth", "logout", "--output", "json"], NO_WS, { auth: { ...auth, keychain, configDir } });
    expect(result).toMatchObject({ code: 0, stderr: "" });
    expect(revokedTokens(authServer)).toEqual(["at-1", "rt-1", "rt-3"]);
    expect(keychain.entries.has("staging")).toBe(false);
    expect(existsSync(join(configDir, "credentials.json"))).toBe(false);
  });

  test("[AUTH-011] logout holds credentials.lock while it revokes and deletes, and releases it", async () => {
    const gateway = await stub();
    const { configDir } = testAuth();
    let lockDuringRevoke: boolean | undefined;
    const authServer = await stub((_request, response) => {
      lockDuringRevoke = existsSync(join(configDir, "credentials.lock"));
      json(response, 200, {});
    });
    const keychain = memoryKeychain({ staging: JSON.stringify(refreshable()) });
    const result = await cli(["auth", "logout", "--output", "json"], NO_WS, {
      auth: { apiBaseUrl: gateway.url, authBaseUrl: authServer.url, keychain, configDir },
    });
    expect(result.code).toBe(0);
    expect(lockDuringRevoke).toBe(true);
    expect(existsSync(join(configDir, "credentials.lock"))).toBe(false);
  });

  test("[CRED-007] login holds credentials.lock while it stores the token, and releases it", async () => {
    const gateway = await stub((_request, response) => json(response, 200, { data: [] }));
    const browser = await browserSignIn();
    const { configDir } = testAuth();
    const keychain = memoryKeychain();
    const set = keychain.set;
    let lockWhileStoring: boolean | undefined;
    keychain.set = async (account, value) => {
      lockWhileStoring = existsSync(join(configDir, "credentials.lock"));
      return set(account, value);
    };
    const result = await cli(["auth", "login", "--output", "json"], NO_WS, {
      auth: { ...browser.auth, apiBaseUrl: gateway.url, keychain, configDir },
    });
    expect(result.code).toBe(0);
    expect(lockWhileStoring).toBe(true);
    expect(existsSync(join(configDir, "credentials.lock"))).toBe(false);
  });

  test("[CRED-007] login creates a missing config folder with mode 0700 and holds credentials.lock while it stores the token", async () => {
    const gateway = await stub((_request, response) => json(response, 200, { data: [] }));
    const browser = await browserSignIn();
    const configDir = join(testAuth().configDir, "missing", "deriv");
    const keychain = memoryKeychain();
    const set = keychain.set;
    let lockWhileStoring: boolean | undefined;
    keychain.set = async (account, value) => {
      lockWhileStoring = existsSync(join(configDir, "credentials.lock"));
      return set(account, value);
    };
    const result = await cli(["auth", "login", "--output", "json"], NO_WS, {
      auth: { ...browser.auth, apiBaseUrl: gateway.url, keychain, configDir },
    });
    expect(result.code).toBe(0);
    expect(lockWhileStoring).toBe(true);
    expect(statSync(configDir).isDirectory()).toBe(true);
    if (process.platform !== "win32") expect(statSync(configDir).mode & 0o777).toBe(0o700);
    expect(existsSync(join(configDir, "credentials.lock"))).toBe(false);
    expect(existsSync(join(configDir, "credentials.json"))).toBe(false);
    expect(JSON.parse(keychain.entries.get("staging") ?? "")).toMatchObject({ accessToken: "tok-1" });
  });

  test.skipIf(isRoot)("[CRED-007] [AUTH-005] a login that can't create the config folder fails with exit 1 and revokes the new tokens", async () => {
    const gateway = await stub((_request, response) => json(response, 200, { data: [] }));
    const browser = await browserSignIn();
    const parent = testAuth().configDir;
    const configDir = join(parent, "deriv");
    const keychain = memoryKeychain();
    chmodSync(parent, 0o500);
    try {
      const result = await cli(["auth", "login", "--output", "json"], NO_WS, {
        auth: { ...browser.auth, apiBaseUrl: gateway.url, keychain, configDir },
      });
      expect(result.code).toBe(1);
      expect(result.stdout).toBe("");
      expect(JSON.parse(result.stderr.trimEnd().split("\n").at(-1) ?? "").error.message).toBe(
        `Couldn't lock your stored sign-in because ${configDir} can't be written.`,
      );
      expect(keychain.entries.has("staging")).toBe(false);
      expect(revokedTokens(browser.authServer)).toEqual(["tok-1"]);
      expect(result.stdout + result.stderr).not.toMatch(/tok-1/);
    } finally {
      chmodSync(parent, 0o700);
    }
  });

  const SECOND_SIGN_IN = {
    access_token: "tok-2",
    expires_in: 3600,
    refresh_token: "rt-2",
    scope: "trade account_manage offline_access",
    token_type: "Bearer",
  };

  test("[AUTH-028] a second sign-in revokes the first sign-in's access and refresh tokens and stores the new ones", async () => {
    const gateway = await stub((_request, response) => json(response, 200, { data: [] }));
    const browser = await browserSignIn(SECOND_SIGN_IN);
    const keychain = memoryKeychain({ staging: JSON.stringify(refreshable({ expiresAt: iso(3_600_000) })) });
    const result = await cli(["auth", "login", "--output", "json"], NO_WS, { auth: { ...browser.auth, apiBaseUrl: gateway.url, keychain } });
    expect(result.code).toBe(0);
    expect(revokedTokens(browser.authServer)).toEqual(["at-1", "rt-1"]);
    for (const request of browser.authServer.requests.filter((each) => each.path === "/oauth2/revoke")) {
      expect(new URLSearchParams(request.body).get("client_id")).toBe(TEST_CLIENT_ID);
    }
    expect(JSON.parse(keychain.entries.get("staging") ?? "")).toMatchObject({ accessToken: "tok-2", refreshToken: "rt-2" });
    expect(result.stdout + result.stderr).not.toMatch(/at-1|rt-1|tok-2|rt-2/);
  });

  test("[AUTH-028] a second sign-in whose revoke of the earlier tokens fails still signs in and prints no token", async () => {
    const gateway = await stub((_request, response) => json(response, 200, { data: [] }));
    const browser = await browserSignIn();
    const authServer = await stub((request, response) =>
      request.path === "/oauth2/token" ? json(response, 200, SECOND_SIGN_IN) : json(response, 503, { error: "temporarily_unavailable" }),
    );
    const keychain = memoryKeychain({ staging: JSON.stringify(refreshable({ expiresAt: iso(3_600_000) })) });
    const result = await cli(["auth", "login", "--output", "json"], NO_WS, {
      auth: { ...browser.auth, authBaseUrl: authServer.url, issuer: authServer.url, apiBaseUrl: gateway.url, keychain },
    });
    expect(result.code).toBe(0);
    expect(revokedTokens(authServer)).toEqual(["at-1", "rt-1"]);
    expect(JSON.parse(keychain.entries.get("staging") ?? "")).toMatchObject({ accessToken: "tok-2", refreshToken: "rt-2" });
    expect(result.stdout + result.stderr).not.toMatch(/at-1|rt-1|tok-2|rt-2/);
  });

  test("[CRED-002] [AUTH-009] status that refreshes a keychain sign-in while the keychain can't be reached writes the file with the one-line warning", async () => {
    const { auth } = await refreshing();
    const { configDir } = testAuth();
    const keychain = failingKeychain({ set: "unreachable" }, { staging: JSON.stringify(refreshable()) });
    const result = await cli(["auth", "status", "--output", "json"], NO_WS, { auth: { ...auth, keychain, configDir } });
    expect(result.code).toBe(0);
    const path = join(configDir, "credentials.json");
    expect(result.stderr).toBe(`Warning: no OS keychain is available, so your token is stored in ${path}.\n`);
    expect((JSON.parse(readFileSync(path, "utf8")) as { staging: Credential }).staging).toMatchObject({ accessToken: "at-2", refreshToken: "rt-2" });
  });

  test("[AUTH-011] logout still works when the config folder doesn't exist", async () => {
    const { authServer, auth } = await servers();
    const configDir = join(testAuth().configDir, "missing", "deriv");
    const keychain = memoryKeychain({ staging: JSON.stringify(refreshable()) });
    const result = await cli(["auth", "logout", "--output", "json"], NO_WS, { auth: { ...auth, keychain, configDir } });
    expect(result.code).toBe(0);
    expect(revokedTokens(authServer)).toEqual(["at-1", "rt-1"]);
    expect(keychain.entries.has("staging")).toBe(false);
    expect(existsSync(join(configDir, "credentials.lock"))).toBe(false);
  });

  test.skipIf(isRoot)("[AUTH-011] logout still works when the config folder is read-only", async () => {
    const { authServer, auth } = await servers();
    const { configDir } = testAuth();
    chmodSync(configDir, 0o500);
    try {
      const keychain = memoryKeychain({ staging: JSON.stringify(refreshable()) });
      const result = await cli(["auth", "logout", "--output", "json"], NO_WS, { auth: { ...auth, keychain, configDir } });
      expect(result.code).toBe(0);
      expect(revokedTokens(authServer)).toEqual(["at-1", "rt-1"]);
      expect(keychain.entries.has("staging")).toBe(false);
    } finally {
      chmodSync(configDir, 0o700);
    }
  });
});

describe("secrets in auth output", () => {
  const TOKEN = "tok-SECRET-1";
  const QUOTED_TOKEN = 'tok"SECRET"1';
  const stored = (accessToken: string, scopes: string[]) =>
    memoryKeychain({ staging: JSON.stringify({ ...browserCredential, accessToken, scopes }) });
  const failingGateway = (code: string, message = "bad") => stub((_request, response) => json(response, 400, { errors: [{ code, message }] }));

  // Sign-in scopes and gateway error codes can hold only a token form: these runs open no session, so no OTP or session URL is registered.

  test.each([
    ["the token", TOKEN, ["trade", TOKEN]],
    ["the JSON-escaped token", QUOTED_TOKEN, ["trade", QUOTED_TOKEN]],
    ["the percent-encoded token", TOKEN, ["trade", "tok%2DSECRET%2D1"]],
    ["the percent-encoded token beside a stray percent sign", TOKEN, ["trade", "50% tok%2DSECRET%2D1"]],
  ])("[CRED-006] [AUTH-026] auth status writes nothing when the stored scopes hold %s", async (_label, token, scopes) => {
    const { auth } = await servers(200);
    for (const format of FORMATS) {
      const result = await cli(["auth", "status", "--output", format], NO_WS, { auth: { ...auth, keychain: stored(token, scopes) } });
      expect(result.code, format).toBe(1);
      expect(result.stdout, format).toBe("");
      expect(result.stderr, format).toContain(HOLDS_SECRET);
      expect(result.stderr, format).not.toContain(token);
      expect(result.stderr, format).not.toContain("tok%2DSECRET%2D1");
    }
  });

  test("[CRED-006] auth status prints stored scopes with a stray percent sign unchanged", async () => {
    const { auth } = await servers(200);
    for (const format of FORMATS) {
      const result = await cli(["auth", "status", "--output", format], NO_WS, { auth: { ...auth, keychain: stored(TOKEN, ["trade", "50%"]) } });
      expect(result.code, format).toBe(0);
      expect(result.stdout, format).toContain("50%");
    }
  });

  test.each([
    ["the token", TOKEN, TOKEN],
    ["the JSON-escaped token", QUOTED_TOKEN, QUOTED_TOKEN],
    ["the percent-encoded token", TOKEN, "tok%2DSECRET%2D1"],
  ])("[CRED-006] [ASES-005] auth status refuses an API error whose code is %s", async (_label, token, code) => {
    const gateway = await failingGateway(code);
    for (const format of FORMATS) {
      const result = await cli(["auth", "status", "--output", format], NO_WS, {
        auth: { apiBaseUrl: gateway.url, keychain: stored(token, ["trade"]) },
      });
      expect(result.code, format).toBe(1);
      expect(result.stdout, format).toBe("");
      expect(result.stderr, format).toContain(HOLDS_SECRET);
      expect(result.stderr, format).not.toContain(code);
    }
  });

  test("[CRED-006] [ASES-005] auth status keeps a clean API error code and masks a message holding the percent-encoded token", async () => {
    const gateway = await failingGateway("InvalidToken", "bad tok%2DSECRET%2D1");
    const result = await cli(["auth", "status", "--output", "json"], NO_WS, {
      auth: { apiBaseUrl: gateway.url, keychain: stored(TOKEN, ["trade"]) },
    });
    expect(result.code).toBe(1);
    expect(JSON.parse(result.stderr).error).toMatchObject({
      code: "api_error",
      apiCode: "InvalidToken",
      message: "The Deriv API returned an error.",
    });
  });

  test.each([TOKEN, "tok%2DSECRET%2D1", "50% tok%2DSECRET%2D1"])(
    "[CRED-006] [ASES-005] auth login prints nothing of an account list error whose code is %j",
    async (code) => {
      const browser = await browserSignIn({ access_token: TOKEN, expires_in: 3600, scope: "trade account_manage", token_type: "Bearer" });
      const gateway = await failingGateway(code);
      for (const format of FORMATS) {
        const result = await cli(["auth", "login", "--output", format], NO_WS, {
          auth: { ...browser.auth, apiBaseUrl: gateway.url, keychain: memoryKeychain() },
        });
        expect(result.code, format).toBe(0);
        expect(result.stdout + result.stderr, format).not.toContain(TOKEN);
        expect(result.stdout + result.stderr, format).not.toContain("tok%2DSECRET%2D1");
      }
    },
  );

  test.each(TOKEN_LEAKS.map((leak) => [leak.label, leak.text("")] as const))(
    "[CRED-006] [AUTH-018] deriv auth login exits 0, prints no summary and still ends with the risk lines when an account ID holds %s",
    async (_label, accountId) => {
      const browser = await browserSignIn({ access_token: TOKEN, expires_in: 3600, scope: "trade account_manage", token_type: "Bearer" });
      const gateway = await stub((_request, response) =>
        json(response, 200, { data: [{ account_id: accountId, account_type: "demo", status: "active", currency: "USD" }] }),
      );
      for (const format of FORMATS) {
        const keychain = memoryKeychain();
        const result = await cli(["auth", "login", "--output", format], NO_WS, { auth: { ...browser.auth, apiBaseUrl: gateway.url, keychain } });
        expect(result.code, format).toBe(0);
        expect(result.stdout, format).toBe("");
        expect(result.stderr.endsWith(`${SIGNED_IN_NOTE}${RISK}`), format).toBe(true);
        expect(result.stderr, format).not.toContain(HOLDS_SECRET);
        for (const form of [TOKEN, "tok%2DSECRET%2D1", "tok\\u002dSECRET\\u002d1", accountId])
          expect(result.stdout + result.stderr, format).not.toContain(form);
        expect(JSON.parse(keychain.entries.get("staging") ?? "")).toMatchObject({ accessToken: TOKEN });
      }
    },
  );
});
