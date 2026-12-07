import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";

const chmodFailure = vi.hoisted(() => ({ path: undefined as string | undefined, refused: 0 }));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const chmodSync: typeof actual.chmodSync = (path, mode) => {
    if (chmodFailure.path !== undefined && String(path) === chmodFailure.path) {
      chmodFailure.refused++;
      throw Object.assign(new Error("EPERM: operation not permitted, chmod"), { code: "EPERM" });
    }
    actual.chmodSync(path, mode);
  };
  return { ...actual, chmodSync, default: { ...actual, chmodSync } };
});
import type { AuthContext } from "../src/context.js";
import { credentialsPath, readCredential, writeCredential, writeJsonFile, type Credential, type FoundCredential } from "../src/credentials.js";
import { CliError } from "../src/errors.js";
import { ensureFreshCredential, isExpiringSoon, lockPath, withCredentialLock } from "../src/token-refresh.js";
import { cli, TEST_CLIENT_ID, TEST_NOW, testAuth } from "./support/cli.js";
import { json, startHttpStub, type HttpHandler, type HttpStub } from "./support/http-stub.js";
import { failingKeychain, memoryKeychain, unavailableKeychain } from "./support/keychain.js";

const stubs: HttpStub[] = [];
const iso = (offsetMs: number) => new Date(TEST_NOW + offsetMs).toISOString();
const ROTATED = { access_token: "at-2", expires_in: 3600, refresh_token: "rt-2", token_type: "Bearer" };

const expired: Credential = {
  accessToken: "at-1",
  expiresAt: iso(-1000),
  refreshToken: "rt-1",
  refreshExpiresAt: iso(86_400_000),
  scopes: ["trade", "account_manage", "offline_access"],
  environment: "staging",
};

const found = (credential: Credential = expired): FoundCredential => ({ ...credential, source: "keychain" });

async function authServer(onToken?: HttpHandler): Promise<HttpStub> {
  const stub = await startHttpStub((request, response, incoming) => {
    if (request.path !== "/oauth2/token") return json(response, 404, {});
    if (onToken) onToken(request, response, incoming);
    else json(response, 200, ROTATED);
  });
  stubs.push(stub);
  return stub;
}

function setup(server: HttpStub, stored: Credential | undefined = expired) {
  const keychain = memoryKeychain(stored === undefined ? {} : { staging: JSON.stringify(stored) });
  const auth = testAuth({ authBaseUrl: server.url, issuer: server.url, keychain });
  const lock = join(auth.configDir, "credentials.lock");
  return { auth, keychain, lock, stored: () => JSON.parse(keychain.entries.get("staging") ?? "null") as Credential | null };
}

const tokenRequests = (server: HttpStub) => server.requests.filter((request) => request.path === "/oauth2/token");
const revokeRequests = (server: HttpStub) =>
  server.requests
    .filter((request) => request.path === "/oauth2/revoke")
    .map((request) => Object.fromEntries(new URLSearchParams(request.body)))
    .sort((a, b) => String(a.token).localeCompare(String(b.token)));
const sink = () => ({ write: () => {} });

function deadPid(): number {
  const child = spawnSync(process.execPath, ["-e", ""]);
  if (child.pid === undefined) throw new Error("No pid.");
  return child.pid;
}

function holdLock(lock: string, owner: object, ageMs = 0): void {
  writeFileSync(lock, JSON.stringify(owner), { mode: 0o600 });
  const old = new Date(Date.now() - ageMs);
  utimesSync(lock, old, old);
}

afterEach(async () => {
  for (const stub of stubs.splice(0)) await stub.close();
});

describe("expiry window", () => {
  test("[AUTH-030] an access token is expiring when it is expired or within 60 seconds of expiry", () => {
    expect(isExpiringSoon(iso(-1), TEST_NOW)).toBe(true);
    expect(isExpiringSoon(iso(60_000), TEST_NOW)).toBe(true);
    expect(isExpiringSoon(iso(60_001), TEST_NOW)).toBe(false);
    expect(isExpiringSoon(null, TEST_NOW)).toBe(false);
    expect(isExpiringSoon("not a time", TEST_NOW)).toBe(false);
  });

  test("[AUTH-030] an access token is expiring within half its lifetime when that is under 60 seconds", () => {
    const issued = iso(0);
    expect(isExpiringSoon(iso(30_000), TEST_NOW, issued)).toBe(false);
    expect(isExpiringSoon(iso(30_000), TEST_NOW + 14_999, issued)).toBe(false);
    expect(isExpiringSoon(iso(30_000), TEST_NOW + 15_000, issued)).toBe(true);
    expect(isExpiringSoon(iso(3_600_000), TEST_NOW + 3_539_999, issued)).toBe(false);
    expect(isExpiringSoon(iso(3_600_000), TEST_NOW + 3_540_000, issued)).toBe(true);
    expect(isExpiringSoon(iso(30_000), TEST_NOW, "not a time")).toBe(true);
  });
});

describe("refresh coordinator", () => {
  test("[CRED-007] holds a 0600 credentials.lock in the 0700 config folder with no token in it, and removes it afterwards", async () => {
    let seen: { text: string; fileMode: number; dirMode: number } | undefined;
    let lock = "";
    const server = await authServer((_request, response) => {
      seen = { text: readFileSync(lock, "utf8"), fileMode: statSync(lock).mode & 0o777, dirMode: statSync(join(lock, "..")).mode & 0o777 };
      json(response, 200, ROTATED);
    });
    const context = setup(server);
    lock = context.lock;
    const result = await ensureFreshCredential(context.auth, found(), 2_000);
    expect(result.accessToken).toBe("at-2");
    const owner = JSON.parse(seen?.text ?? "") as Record<string, unknown>;
    expect(Object.keys(owner).sort()).toEqual(["acquiredAt", "ownerId", "pid"]);
    expect(owner.pid).toBe(process.pid);
    expect(seen?.text).not.toMatch(/at-1|rt-1|at-2|rt-2/);
    if (process.platform !== "win32") {
      expect(seen?.fileMode).toBe(0o600);
      expect(seen?.dirMode).toBe(0o700);
    }
    expect(existsSync(lock)).toBe(false);
  });

  test("[CRED-007] concurrent refreshes in one process send the refresh token once and share the rotated tokens", async () => {
    const server = await authServer((_request, response) => void setTimeout(() => json(response, 200, ROTATED), 60));
    const { auth, stored } = setup(server);
    const results = await Promise.all([1, 2, 3].map(() => ensureFreshCredential(auth, found(), 2_000)));
    expect(tokenRequests(server)).toHaveLength(1);
    expect(results.map((result) => [result.accessToken, result.refreshToken])).toEqual([
      ["at-2", "rt-2"],
      ["at-2", "rt-2"],
      ["at-2", "rt-2"],
    ]);
    expect(stored()).toMatchObject({ accessToken: "at-2", refreshToken: "rt-2" });
  });

  test("[CRED-007] a waiting process re-reads the credentials another process stored and doesn't send the consumed refresh token", async () => {
    const server = await authServer();
    const { auth, keychain, lock } = setup(server);
    holdLock(lock, { pid: process.pid, ownerId: "other-process", acquiredAt: Date.now() });
    const waiting = ensureFreshCredential(auth, found(), 2_000);
    await new Promise((resolve) => setTimeout(resolve, 100));
    const rotated: Credential = { ...expired, accessToken: "at-2", expiresAt: iso(3_600_000), refreshToken: "rt-2" };
    keychain.entries.set("staging", JSON.stringify(rotated));
    rmSync(lock);
    const result = await waiting;
    expect(result).toMatchObject({ accessToken: "at-2", refreshToken: "rt-2" });
    expect(tokenRequests(server)).toHaveLength(0);
    expect(existsSync(lock)).toBe(false);
  });

  test("[CRED-007] a lock left by a dead process is replaced", async () => {
    const server = await authServer();
    const { auth, lock, stored } = setup(server);
    holdLock(lock, { pid: deadPid(), ownerId: "gone", acquiredAt: Date.now() });
    const result = await ensureFreshCredential(auth, found(), 2_000);
    expect(result.accessToken).toBe("at-2");
    expect(tokenRequests(server)).toHaveLength(1);
    expect(stored()).toMatchObject({ refreshToken: "rt-2" });
    expect(existsSync(lock)).toBe(false);
  });

  test("[CRED-007] a lock held for over 5 minutes is replaced even when its process is alive", async () => {
    const server = await authServer();
    const { auth, lock } = setup(server);
    holdLock(lock, { pid: process.pid, ownerId: "slow", acquiredAt: Date.now() - 360_000 }, 360_000);
    expect((await ensureFreshCredential(auth, found(), 2_000)).accessToken).toBe("at-2");
    expect(existsSync(lock)).toBe(false);
  });

  test("[CRED-007] a lock held for 90 seconds by a live process isn't broken, and a dead process's lock of the same age is", async () => {
    const server = await authServer();
    const { auth, lock } = setup(server);
    holdLock(lock, { pid: process.pid, ownerId: "slow", acquiredAt: Date.now() - 90_000 }, 90_000);
    const controller = new AbortController();
    setTimeout(() => controller.abort(new Error("stopped")), 300);
    await expect(ensureFreshCredential(auth, found(), 2_000, { signal: controller.signal })).rejects.toThrow("stopped");
    expect(JSON.parse(readFileSync(lock, "utf8"))).toMatchObject({ ownerId: "slow" });
    expect(tokenRequests(server)).toHaveLength(0);

    holdLock(lock, { pid: deadPid(), ownerId: "gone", acquiredAt: Date.now() - 90_000 }, 90_000);
    expect((await ensureFreshCredential(auth, found(), 2_000)).accessToken).toBe("at-2");
    expect(existsSync(lock)).toBe(false);
  });

  test("[CRED-007] an unreadable lock file older than 5 seconds is replaced", async () => {
    const server = await authServer();
    const { auth, lock } = setup(server);
    holdLock(lock, {}, 10_000);
    expect((await ensureFreshCredential(auth, found(), 2_000)).accessToken).toBe("at-2");
    expect(existsSync(lock)).toBe(false);
  });

  test("[CRED-007] removes the lock and keeps the stored tokens when the refresh fails", async () => {
    const server = await authServer((_request, response) => json(response, 503, {}));
    const { auth, lock, stored } = setup(server);
    const error = await ensureFreshCredential(auth, found(), 2_000).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(CliError);
    expect((error as CliError).exitCode).toBe(1);
    expect(existsSync(lock)).toBe(false);
    expect(stored()).toEqual(expired);
  });

  test("[CRED-007] stores the rotated tokens before returning them, and returns nothing when storing fails", async () => {
    const server = await authServer();
    const { auth, stored, lock } = setup(server);
    const result = await ensureFreshCredential(auth, found(), 2_000);
    expect(stored()).toMatchObject({ accessToken: result.accessToken, refreshToken: result.refreshToken, expiresAt: result.expiresAt });
    expect(result.source).toBe("keychain");
    expect(existsSync(lock)).toBe(false);

    const failing = await authServer();
    const keychain = failingKeychain({ set: "error" }, { staging: JSON.stringify(expired) });
    const failingAuth = testAuth({ authBaseUrl: failing.url, issuer: failing.url, keychain });
    await expect(ensureFreshCredential(failingAuth, found(), 2_000)).rejects.toThrow();
    expect(existsSync(join(failingAuth.configDir, "credentials.lock"))).toBe(false);
  });

  test("[CRED-007] a waiting caller stops at once when its signal aborts, and leaves the other holder's lock alone", async () => {
    const server = await authServer();
    const { auth, lock } = setup(server);
    holdLock(lock, { pid: process.pid, ownerId: "other-process", acquiredAt: Date.now() });
    const controller = new AbortController();
    const waiting = ensureFreshCredential(auth, found(), 2_000, { signal: controller.signal });
    setTimeout(() => controller.abort(new Error("stopped")), 50);
    await expect(waiting).rejects.toThrow("stopped");
    expect(existsSync(lock)).toBe(true);
    expect(tokenRequests(server)).toHaveLength(0);
  });

  test("[CRED-007] withCredentialLock runs callers one after another", async () => {
    const server = await authServer();
    const { auth } = setup(server);
    const order: string[] = [];
    const run = (name: string, ms: number) =>
      withCredentialLock(auth, 2_000, undefined, async () => {
        order.push(`${name} start`);
        await new Promise((resolve) => setTimeout(resolve, ms));
        order.push(`${name} end`);
      });
    await Promise.all([run("a", 40), run("b", 0)]);
    expect(order).toEqual(["a start", "a end", "b start", "b end"]);
  });

  test("[CRED-007] withCredentialLock fails with exit 1 when the config folder can't be created", async () => {
    const server = await authServer();
    const { auth } = setup(server);
    writeFileSync(join(auth.configDir, "file"), "");
    const blocked: AuthContext = { ...auth, configDir: join(auth.configDir, "file", "deriv") };
    const error = await withCredentialLock(blocked, 2_000, undefined, async () => 1).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(CliError);
    expect((error as CliError).exitCode).toBe(1);
    expect((error as CliError).message).toBe(`Couldn't lock your stored sign-in because ${blocked.configDir} can't be written.`);
  });

  test("[CRED-007] a config folder whose mode can't be changed doesn't stop the lock, which is still created 0600", async () => {
    let lockMode: number | undefined;
    let lock = "";
    const server = await authServer((_request, response) => {
      lockMode = statSync(lock).mode & 0o777;
      json(response, 200, ROTATED);
    });
    const context = setup(server);
    lock = context.lock;
    chmodFailure.path = context.auth.configDir;
    try {
      expect(await withCredentialLock(context.auth, 2_000, undefined, async () => "held")).toBe("held");
      expect((await ensureFreshCredential(context.auth, found(), 2_000)).accessToken).toBe("at-2");
    } finally {
      chmodFailure.path = undefined;
    }
    if (process.platform !== "win32") {
      expect(chmodFailure.refused).toBeGreaterThan(0);
      expect(lockMode).toBe(0o600);
    }
    expect(context.stored()).toMatchObject({ accessToken: "at-2", refreshToken: "rt-2" });
    expect(existsSync(lock)).toBe(false);
  });

  test("[AUTH-030] returns the credential untouched, with no lock and no request, while the access token is not expiring", async () => {
    const server = await authServer();
    const { auth, lock } = setup(server);
    const fresh = found({ ...expired, expiresAt: iso(3_600_000) });
    expect(await ensureFreshCredential(auth, fresh, 2_000)).toBe(fresh);
    expect(tokenRequests(server)).toHaveLength(0);
    expect(existsSync(lock)).toBe(false);
  });

  test("[AUTH-030] a credential without a refresh token is returned as it is, and a refused one exits 3 without a request", async () => {
    const server = await authServer();
    const plain: Credential = { accessToken: "at-1", expiresAt: iso(-1000), scopes: ["trade"], environment: "staging" };
    const { auth } = setup(server, plain);
    const credential = found(plain);
    expect(await ensureFreshCredential(auth, credential, 2_000)).toBe(credential);
    const error = await ensureFreshCredential(auth, credential, 2_000, { staleAccessToken: "at-1" }).catch((caught: unknown) => caught);
    expect((error as CliError).exitCode).toBe(3);
    expect((error as CliError).message).toBe("Your sign-in isn't valid or has expired. Run `deriv auth login`.");
    expect(tokenRequests(server)).toHaveLength(0);
  });

  test("[AUTH-030] a refused access token is refreshed even when it hasn't expired, and a token another caller already replaced is reused", async () => {
    const server = await authServer();
    const live: Credential = { ...expired, expiresAt: iso(3_600_000) };
    const { auth, keychain } = setup(server, live);
    const refreshed = await ensureFreshCredential(auth, found(live), 2_000, { staleAccessToken: "at-1" });
    expect(refreshed).toMatchObject({ accessToken: "at-2", refreshToken: "rt-2" });
    expect(tokenRequests(server)).toHaveLength(1);
    const reused = await ensureFreshCredential(auth, found(live), 2_000, { staleAccessToken: "at-1" });
    expect(reused.accessToken).toBe("at-2");
    expect(tokenRequests(server)).toHaveLength(1);
    expect(JSON.parse(keychain.entries.get("staging") ?? "")).toMatchObject({ accessToken: "at-2" });
  });

  test("[CRED-002] refreshing a file-backed credential updates the file without the fallback warning", async () => {
    const server = await authServer();
    const auth = testAuth({ authBaseUrl: server.url, issuer: server.url, keychain: unavailableKeychain() });
    await writeCredential(auth, expired, sink());
    let stderr = "";
    const result = await ensureFreshCredential(auth, { ...expired, source: "file" }, 2_000, { stderr: { write: (text) => void (stderr += text) } });
    expect(result).toMatchObject({ accessToken: "at-2", source: "file" });
    expect(stderr).toBe("");
    const file = JSON.parse(readFileSync(join(auth.configDir, "credentials.json"), "utf8")) as { staging: Credential };
    expect(file.staging).toMatchObject({ accessToken: "at-2", refreshToken: "rt-2" });
    if (process.platform !== "win32") expect(statSync(join(auth.configDir, "credentials.json")).mode & 0o777).toBe(0o600);
  });

  const production: Credential = { ...expired, accessToken: "at-prod", refreshToken: "rt-prod", environment: "production" };

  function fileSetup(server: HttpStub) {
    const keychain = memoryKeychain();
    const auth = testAuth({ authBaseUrl: server.url, issuer: server.url, keychain });
    writeJsonFile(auth.configDir, credentialsPath(auth), { staging: expired, production });
    return { auth, keychain, path: credentialsPath(auth) };
  }

  test("[CRED-007] a credential read from the file is refreshed into the file, keeping the other environment's entry, while the keychain works", async () => {
    const server = await authServer();
    const { auth, keychain, path } = fileSetup(server);
    let stderr = "";
    const current = await readCredential(auth);
    expect(current?.source).toBe("file");
    const result = await ensureFreshCredential(auth, current as FoundCredential, 2_000, { stderr: { write: (text) => void (stderr += text) } });
    expect(result).toMatchObject({ accessToken: "at-2", refreshToken: "rt-2", source: "file" });
    expect(stderr).toBe("");
    const file = JSON.parse(readFileSync(path, "utf8")) as { staging: Credential; production: Credential };
    expect(file.staging).toMatchObject({ accessToken: "at-2", refreshToken: "rt-2" });
    expect(file.production).toEqual(production);
    expect(keychain.calls).not.toContain("set");
    expect(keychain.entries.size).toBe(0);
    if (process.platform !== "win32") expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(await readCredential(auth)).toMatchObject({ accessToken: "at-2", refreshToken: "rt-2", source: "file" });
  });

  test("[CRED-007] fails with exit 1 and the save message when the file entry can't be written, revoking the new tokens and keeping the old entry", async () => {
    let blocked: () => void = () => {};
    const server = await authServer((_request, response) => {
      blocked();
      json(response, 200, ROTATED);
    });
    const { auth, keychain, path } = fileSetup(server);
    blocked = () => writeFileSync(`${path}.${process.pid}.tmp`, "");
    let output = "";
    const sinkToOutput = { write: (text: string) => void (output += text) };
    const current = (await readCredential(auth)) as FoundCredential;
    const error = await ensureFreshCredential(auth, current, 2_000, { stderr: sinkToOutput }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(CliError);
    expect((error as CliError).exitCode).toBe(1);
    expect((error as CliError).message).toBe("Couldn't save your sign-in. Run `deriv auth login` to sign in again.");
    for (const token of ["at-1", "rt-1", "at-2", "rt-2", "at-prod", "rt-prod"]) {
      expect(`${(error as CliError).message}${output}`).not.toContain(token);
    }
    expect(keychain.calls).not.toContain("set");
    expect(keychain.entries.size).toBe(0);
    const file = JSON.parse(readFileSync(path, "utf8")) as { staging: Credential; production: Credential };
    expect(file.staging).toEqual(expired);
    expect(file.production).toEqual(production);
    expect(revokeRequests(server).map((request) => request.token)).toEqual(["at-2", "rt-2"]);
    expect(existsSync(lockPath(auth))).toBe(false);
  });

  test("[AUTH-030] an abort after the auth server has replied still stores the rotated tokens, then ends as interrupted", async () => {
    const controller = new AbortController();
    const server = await authServer((_request, response) => {
      response.writeHead(200, { "Content-Type": "application/json" });
      response.flushHeaders();
      setTimeout(() => {
        controller.abort(new Error("stopped"));
        setTimeout(() => response.end(JSON.stringify(ROTATED)), 50);
      }, 50);
    });
    const { auth, stored } = setup(server);
    const handed: FoundCredential[] = [];
    const refresh = ensureFreshCredential(auth, found(), 2_000, {
      signal: controller.signal,
      onStored: (credential) => void handed.push(credential),
    });
    await expect(refresh).rejects.toThrow("stopped");
    expect(stored()).toMatchObject({ accessToken: "at-2", refreshToken: "rt-2" });
    expect(handed).toHaveLength(1);
    expect(handed[0]).toMatchObject({ accessToken: "at-2", refreshToken: "rt-2", source: "keychain" });
    expect(existsSync(lockPath(auth))).toBe(false);
  });

  test("[AUTH-030] an abort before the auth server replies rejects and stores nothing", async () => {
    const server = await authServer(() => {});
    const { auth, stored } = setup(server);
    const controller = new AbortController();
    setTimeout(() => controller.abort(new Error("stopped")), 50);
    await expect(ensureFreshCredential(auth, found(), 2_000, { signal: controller.signal })).rejects.toThrow("stopped");
    expect(tokenRequests(server)).toHaveLength(1);
    expect(stored()).toEqual(expired);
  });

  test("[CRED-007] a store that fails after the refresh revokes the rotated tokens, and fails with the store's error", async () => {
    const keychainServer = await authServer();
    const keychain = failingKeychain({ set: "error" }, { staging: JSON.stringify(expired) });
    const keychainAuth = testAuth({ authBaseUrl: keychainServer.url, issuer: keychainServer.url, keychain });
    let blocked: () => void = () => {};
    const fileServer = await authServer((_request, response) => {
      blocked();
      json(response, 200, ROTATED);
    });
    const { auth: fileAuth, path } = fileSetup(fileServer);
    blocked = () => writeFileSync(`${path}.${process.pid}.tmp`, "");
    const cases = [
      ["keychain", keychainAuth, keychainServer, found(), "The OS keychain couldn't complete the request."],
      [
        "file",
        fileAuth,
        fileServer,
        (await readCredential(fileAuth)) as FoundCredential,
        "Couldn't save your sign-in. Run `deriv auth login` to sign in again.",
      ],
    ] as const;
    for (const [name, auth, server, current, message] of cases) {
      let output = "";
      const error = await ensureFreshCredential(auth, current, 2_000, { stderr: { write: (text) => void (output += text) } }).catch(
        (caught: unknown) => caught,
      );
      expect((error as Error).message, name).toBe(message);
      expect(revokeRequests(server), name).toEqual([
        { token: "at-2", client_id: TEST_CLIENT_ID },
        { token: "rt-2", client_id: TEST_CLIENT_ID },
      ]);
      for (const token of ["at-1", "rt-1", "at-2", "rt-2"]) expect(`${(error as Error).message}${output}`, name).not.toContain(token);
      expect(existsSync(lockPath(auth)), name).toBe(false);
    }
  });

  const grantedTokens = (server: HttpStub) => tokenRequests(server).map((request) => new URLSearchParams(request.body).get("refresh_token"));

  const REFUSED_MESSAGE = "Your sign-in isn't valid or has expired. Run `deriv auth login`.";

  test("[CRED-002] after a failed store, the old entry stays and the next command's refresh is refused with exit 3", async () => {
    const rotateOnce = (beforeReply: () => void = () => {}): HttpHandler => {
      let granted = 0;
      return (_request, response) => {
        beforeReply();
        if (granted++ === 0) json(response, 200, ROTATED);
        else json(response, 400, { error: "invalid_grant" });
      };
    };
    const keychainServer = await authServer(rotateOnce());
    const keychain = failingKeychain({ set: "error" }, { staging: JSON.stringify(expired) });
    const keychainAuth = testAuth({ authBaseUrl: keychainServer.url, issuer: keychainServer.url, keychain });
    let blocked: () => void = () => {};
    const fileServer = await authServer(rotateOnce(() => blocked()));
    const { auth: fileAuth, path } = fileSetup(fileServer);
    blocked = () => writeFileSync(`${path}.${process.pid}.tmp`, "");
    for (const [name, auth, server, message] of [
      ["keychain", keychainAuth, keychainServer, "The OS keychain couldn't complete the request."],
      ["file", fileAuth, fileServer, "Couldn't save your sign-in. Run `deriv auth login` to sign in again."],
    ] as const) {
      const first = await cli(["auth", "status", "--output", "table"], "ws://127.0.0.1:1", { auth });
      expect(first.code, name).toBe(1);
      expect(first.stderr, name).toBe(`Error: ${message}\n`);
      expect(grantedTokens(server), name).toEqual(["rt-1"]);
      const second = await cli(["auth", "status", "--output", "table"], "ws://127.0.0.1:1", { auth });
      expect(second.code, name).toBe(3);
      expect(second.stderr, name).toBe(`Error: ${REFUSED_MESSAGE}\n`);
      expect(grantedTokens(server), name).toEqual(["rt-1", "rt-1"]);
      expect(
        revokeRequests(server).map((request) => request.token),
        name,
      ).toEqual(["at-2", "rt-2"]);
      expect(existsSync(lockPath(auth)), name).toBe(false);
    }
    expect(JSON.parse(keychain.entries.get("staging") ?? "")).toEqual(expired);
    expect(keychain.calls).not.toContain("delete");
    const file = JSON.parse(readFileSync(path, "utf8")) as { staging: Credential; production: Credential };
    expect(file.staging).toEqual(expired);
    expect(file.production).toEqual(production);
  });

  test("[CRED-002] a failed store reports the store's error, with nothing else on stderr and no token, even when the keychain is unreachable", async () => {
    const keychainServer = await authServer();
    const keychain = failingKeychain({ set: "error" }, { staging: JSON.stringify(expired) });
    const keychainAuth = testAuth({ authBaseUrl: keychainServer.url, issuer: keychainServer.url, keychain });
    let blocked: () => void = () => {};
    const fileServer = await authServer((_request, response) => {
      blocked();
      json(response, 200, ROTATED);
    });
    const unreachable = unavailableKeychain();
    const fileAuth = testAuth({ authBaseUrl: fileServer.url, issuer: fileServer.url, keychain: unreachable });
    writeJsonFile(fileAuth.configDir, credentialsPath(fileAuth), { staging: expired });
    blocked = () => writeFileSync(`${credentialsPath(fileAuth)}.${process.pid}.tmp`, "");
    for (const [name, auth, server, message] of [
      ["keychain", keychainAuth, keychainServer, "The OS keychain couldn't complete the request."],
      ["file", fileAuth, fileServer, "Couldn't save your sign-in. Run `deriv auth login` to sign in again."],
    ] as const) {
      const run = await cli(["auth", "status", "--output", "table"], "ws://127.0.0.1:1", { auth });
      expect(run.code, name).toBe(1);
      expect(run.stderr, name).toBe(`Error: ${message}\n`);
      expect(run.stdout, name).toBe("");
      for (const token of ["at-1", "rt-1", "at-2", "rt-2"]) expect(`${run.stdout}${run.stderr}`, name).not.toContain(token);
      expect(
        revokeRequests(server).map((request) => request.token),
        name,
      ).toEqual(["at-2", "rt-2"]);
    }
    expect(keychain.calls).not.toContain("delete");
  });

  test("[CRED-007] a holder whose lock is taken over before the grant sends no grant with the old refresh token and re-reads the credential", async () => {
    const server = await authServer();
    const { auth, keychain, lock } = setup(server);
    const rotated: Credential = { ...expired, accessToken: "at-2", expiresAt: iso(3_600_000), refreshToken: "rt-2" };
    const get = keychain.get;
    let takenOver = false;
    keychain.get = async (account) => {
      if (!takenOver) {
        takenOver = true;
        writeFileSync(lock, JSON.stringify({ pid: process.pid, ownerId: "newer-holder", acquiredAt: Date.now() }), { mode: 0o600 });
        setTimeout(() => {
          keychain.entries.set("staging", JSON.stringify(rotated));
          rmSync(lock);
        }, 100);
      }
      return get(account);
    };
    const result = await ensureFreshCredential(auth, found(), 2_000);
    expect(result).toMatchObject({ accessToken: "at-2", refreshToken: "rt-2" });
    expect(tokenRequests(server)).toHaveLength(0);
    expect(existsSync(lock)).toBe(false);
  });

  test("[CRED-007] a holder whose lock is taken over on every attempt gives up with exit 1 and sends no grant", async () => {
    const server = await authServer();
    const { auth, keychain, lock } = setup(server);
    const get = keychain.get;
    keychain.get = async (account) => {
      writeFileSync(lock, JSON.stringify({ pid: process.pid, ownerId: "newer-holder", acquiredAt: Date.now() }), { mode: 0o600 });
      setTimeout(() => rmSync(lock, { force: true }), 30);
      return get(account);
    };
    const error = await ensureFreshCredential(auth, found(), 2_000).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(CliError);
    expect((error as CliError).exitCode).toBe(1);
    expect((error as CliError).message).toBe("Another Deriv CLI process is using your stored sign-in. Try again in a moment.");
    expect(tokenRequests(server)).toHaveLength(0);
  });

  test("[AUTH-031] a refresh token past its stored expiry exits 3 without being sent", async () => {
    const server = await authServer();
    const lapsed: Credential = { ...expired, refreshExpiresAt: iso(-1) };
    const { auth, stored } = setup(server, lapsed);
    const error = await ensureFreshCredential(auth, found(lapsed), 2_000).catch((caught: unknown) => caught);
    expect((error as CliError).exitCode).toBe(3);
    expect((error as CliError).message).toBe("Your sign-in isn't valid or has expired. Run `deriv auth login`.");
    expect(tokenRequests(server)).toHaveLength(0);
    expect(stored()).toEqual(lapsed);
  });

  test("[AUTH-030] a refreshed 30-second access token isn't refreshed again until half its lifetime is left", async () => {
    const server = await authServer((_request, response) => json(response, 200, { ...ROTATED, expires_in: 30 }));
    const { auth, stored } = setup(server);
    const first = await ensureFreshCredential(auth, found(), 2_000);
    expect(stored()).toMatchObject({ accessToken: "at-2", issuedAt: iso(0), expiresAt: iso(30_000) });
    expect(await ensureFreshCredential(auth, first, 2_000)).toBe(first);
    expect(tokenRequests(server)).toHaveLength(1);
  });

  test("[CRED-007] a credential read from the keychain is still refreshed into the keychain, and no file is written", async () => {
    const server = await authServer();
    const { auth, stored } = setup(server);
    const current = (await readCredential(auth)) as FoundCredential;
    expect(current.source).toBe("keychain");
    const result = await ensureFreshCredential(auth, current, 2_000);
    expect(result).toMatchObject({ accessToken: "at-2", source: "keychain" });
    expect(stored()).toMatchObject({ accessToken: "at-2", refreshToken: "rt-2" });
    expect(existsSync(credentialsPath(auth))).toBe(false);
  });
});
