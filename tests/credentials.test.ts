import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { deleteCredential, readCredential, writeCredential, type Credential } from "../src/credentials.js";
import { createContext, type CliEnv } from "../src/context.js";
import { CliError } from "../src/errors.js";
import { KeychainError, osKeychain } from "../src/keychain.js";
import { failingKeychain, memoryKeychain, throwingKeyring, unavailableKeychain } from "./support/keychain.js";
import { testAuth } from "./support/cli.js";

const credential: Credential = {
  accessToken: "tok-1",
  expiresAt: "2026-11-03T13:00:00.000Z",
  scopes: ["trade"],
  environment: "staging",
};

function sink() {
  let text = "";
  return { write: (chunk: string) => (text += chunk), text: () => text };
}

const mode = (path: string) => statSync(path).mode & 0o777;
const posixModes = process.platform !== "win32";

describe("keychain", () => {
  test("[CRED-001] stores the token, expiry, scopes and environment under deriv-trading-cli/<environment>", async () => {
    const keychain = memoryKeychain();
    const auth = testAuth({ keychain });
    const stderr = sink();
    expect(await writeCredential(auth, credential, stderr)).toBe("keychain");
    expect(JSON.parse(keychain.entries.get("staging") ?? "")).toEqual(credential);
    expect(existsSync(join(auth.configDir, "credentials.json"))).toBe(false);
    expect(stderr.text()).toBe("");
  });

  test("[CRED-001] after a keychain write, removes this environment's entry from the credentials file", async () => {
    const production = { ...credential, accessToken: "tok-prod", environment: "production" };
    const keychain = memoryKeychain();
    const auth = testAuth({ keychain });
    const file = join(auth.configDir, "credentials.json");
    writeFileSync(file, JSON.stringify({ staging: { ...credential, accessToken: "tok-old" }, production }));
    expect(await writeCredential(auth, credential, sink())).toBe("keychain");
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ production });
    writeFileSync(file, JSON.stringify({ staging: { ...credential, accessToken: "tok-old" } }));
    await writeCredential(auth, credential, sink());
    expect(existsSync(file)).toBe(false);
    expect(await readCredential(auth)).toEqual({ ...credential, source: "keychain" });
  });

  test("[CRED-001] a staging context does not read the production entry", async () => {
    const keychain = memoryKeychain({ production: JSON.stringify({ ...credential, environment: "production" }) });
    expect(await readCredential(testAuth({ keychain }))).toBeUndefined();
  });
});

describe("keychain failures", () => {
  test("[CRED-001] a keychain that refuses or can't load fails a read and a write, and no file is written", async () => {
    const auth = testAuth({ keychain: failingKeychain({ get: "error", set: "error" }) });
    await expect(readCredential(auth)).rejects.toBeInstanceOf(KeychainError);
    await expect(writeCredential(auth, credential, sink())).rejects.toBeInstanceOf(KeychainError);
    expect(existsSync(join(auth.configDir, "credentials.json"))).toBe(false);
  });

  test("[CRED-001] [CRED-002] a keychain that refuses or can't load still reads the file entry when there is one", async () => {
    const keychains = [
      osKeychain("linux", throwingKeyring("Couldn't access platform storage: Secret Service: unlock prompt was dismissed")),
      osKeychain("darwin", throwingKeyring("Platform failure: User interaction is not allowed.")),
      osKeychain("linux", () => Promise.reject(new Error("Cannot find native binding"))),
    ];
    for (const keychain of keychains) {
      const auth = testAuth({ keychain });
      writeFileSync(join(auth.configDir, "credentials.json"), JSON.stringify({ staging: credential }));
      expect(await readCredential(auth)).toEqual({ ...credential, source: "file" });
    }
  });

  test("[CRED-001] a keychain that refuses or can't load reports its own error when the file entry is malformed", async () => {
    const keychains = [
      osKeychain("linux", throwingKeyring("Couldn't access platform storage: Secret Service: unlock prompt was dismissed")),
      osKeychain("linux", () => Promise.reject(new Error("Cannot find native binding"))),
    ];
    const messages = ["The OS keychain refused access. Unlock it or allow access, then try again.", "The OS keychain couldn't be loaded."];
    for (const [index, keychain] of keychains.entries()) {
      const auth = testAuth({ keychain });
      writeFileSync(join(auth.configDir, "credentials.json"), JSON.stringify({ staging: { ...credential, scopes: null } }));
      const error = await readCredential(auth).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(KeychainError);
      expect((error as KeychainError).message).toBe(messages[index]);
    }
  });

  test("[CRED-001] an unreachable keychain falls back to the file with one warning naming it", async () => {
    const auth = testAuth({ keychain: unavailableKeychain() });
    const stderr = sink();
    expect(await writeCredential(auth, credential, stderr)).toBe("file");
    expect(stderr.text()).toBe(`Warning: no OS keychain is available, so your token is stored in ${join(auth.configDir, "credentials.json")}.\n`);
  });

  test("[AUTH-011] a delete with a keychain that can't be read revokes and removes the file entry, then rejects", async () => {
    const auth = testAuth({ keychain: failingKeychain({ get: "error" }) });
    const file = join(auth.configDir, "credentials.json");
    writeFileSync(file, JSON.stringify({ staging: credential }));
    const revoked: string[] = [];
    const error = await deleteCredential(auth, async (found) => void revoked.push(...found.map((entry) => entry.accessToken))).catch(
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(CliError);
    expect((error as CliError).exitCode).toBe(1);
    expect((error as CliError).message).toBe("Couldn't read the OS keychain, so a token stored there may remain.");
    expect(revoked).toEqual(["tok-1"]);
    expect(existsSync(file)).toBe(false);
  });
});

describe("credentials file", () => {
  test("[CRED-002] writes credentials.json keyed by environment, in a 0700 folder with mode 0600, and warns once", async () => {
    const auth = testAuth({ keychain: unavailableKeychain() });
    const dir = join(auth.configDir, "deriv");
    const stderr = sink();
    expect(await writeCredential({ ...auth, configDir: dir }, credential, stderr)).toBe("file");
    const file = join(dir, "credentials.json");
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ staging: credential });
    if (posixModes) {
      expect(mode(dir)).toBe(0o700);
      expect(mode(file)).toBe(0o600);
    }
    expect(stderr.text().trimEnd().split("\n")).toHaveLength(1);
    expect(stderr.text()).toContain(file);
  });

  test.skipIf(!posixModes)("[CRED-002] narrows a folder and file that existed with wider modes", async () => {
    const auth = testAuth({ keychain: unavailableKeychain() });
    const file = join(auth.configDir, "credentials.json");
    chmodSync(auth.configDir, 0o755);
    writeFileSync(file, "{}", { mode: 0o644 });
    await writeCredential(auth, credential, sink());
    expect(mode(auth.configDir)).toBe(0o700);
    expect(mode(file)).toBe(0o600);
  });

  test("[CRED-002] keeps the other environment's entry", async () => {
    const auth = testAuth({ keychain: unavailableKeychain() });
    const file = join(auth.configDir, "credentials.json");
    const production = { ...credential, accessToken: "tok-prod", environment: "production" };
    writeFileSync(file, JSON.stringify({ production }));
    await writeCredential(auth, credential, sink());
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ production, staging: credential });
  });

  test("[CRED-002] reads the file entry when the keychain has none or can't be used", async () => {
    const auth = testAuth({ keychain: unavailableKeychain() });
    writeFileSync(join(auth.configDir, "credentials.json"), JSON.stringify({ staging: credential }));
    expect(await readCredential(auth)).toEqual({ ...credential, source: "file" });
    expect(await readCredential({ ...auth, keychain: memoryKeychain() })).toEqual({ ...credential, source: "file" });
  });

  test("[CRED-002] fails with exit 1 naming the file when it is not valid JSON", async () => {
    const auth = testAuth({ keychain: unavailableKeychain() });
    const file = join(auth.configDir, "credentials.json");
    writeFileSync(file, "{not json");
    const error = await readCredential(auth).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(CliError);
    expect((error as CliError).exitCode).toBe(1);
    expect((error as CliError).message).toBe(`The credentials file ${file} can't be read. Delete it, then sign in again.`);
    expect(readFileSync(file, "utf8")).toBe("{not json");
  });
});

describe("refresh token fields", () => {
  const refreshable: Credential = { ...credential, refreshToken: "rt-1", refreshExpiresAt: "2026-12-03T12:00:00.000Z" };

  test("[CRED-001] stores refreshToken and refreshExpiresAt in the keychain entry and reads them back", async () => {
    const keychain = memoryKeychain();
    const auth = testAuth({ keychain });
    expect(await writeCredential(auth, refreshable, sink())).toBe("keychain");
    expect(JSON.parse(keychain.entries.get("staging") ?? "")).toEqual(refreshable);
    expect(await readCredential(auth)).toEqual({ ...refreshable, source: "keychain" });
  });

  test("[CRED-001] stores refreshToken and refreshExpiresAt in the credentials file and reads them back", async () => {
    const auth = testAuth({ keychain: unavailableKeychain() });
    await writeCredential(auth, refreshable, sink());
    expect(JSON.parse(readFileSync(join(auth.configDir, "credentials.json"), "utf8"))).toEqual({ staging: refreshable });
    expect(await readCredential(auth)).toEqual({ ...refreshable, source: "file" });
  });

  test("[CRED-001] reads an entry with a null refreshExpiresAt and one with no refresh fields", async () => {
    const withNull = { ...refreshable, refreshExpiresAt: null };
    expect(await readCredential(testAuth({ keychain: memoryKeychain({ staging: JSON.stringify(withNull) }) }))).toEqual({
      ...withNull,
      source: "keychain",
    });
    const plain = await readCredential(testAuth({ keychain: memoryKeychain({ staging: JSON.stringify(credential) }) }));
    expect(plain).toEqual({ ...credential, source: "keychain" });
    expect(plain).not.toHaveProperty("refreshToken");
    expect(plain).not.toHaveProperty("refreshExpiresAt");
  });

  test.each([
    ["an empty refreshToken", { refreshToken: "" }],
    ["a numeric refreshToken", { refreshToken: 7 }],
    ["a null refreshToken", { refreshToken: null }],
    ["a numeric refreshExpiresAt", { refreshToken: "rt-1", refreshExpiresAt: 5 }],
    ["a numeric issuedAt", { issuedAt: 5 }],
  ])("[CRED-001] rejects an entry with %s with exit 1, from the keychain and the file", async (_name, extra) => {
    const entry = { ...credential, ...extra };
    const fromKeychain = await readCredential(testAuth({ keychain: memoryKeychain({ staging: JSON.stringify(entry) }) })).catch(
      (caught: unknown) => caught,
    );
    expect(fromKeychain).toBeInstanceOf(CliError);
    expect((fromKeychain as CliError).exitCode).toBe(1);
    expect((fromKeychain as CliError).message).toBe(
      "The sign-in stored in the OS keychain can't be read. Run `deriv auth logout`, then sign in again.",
    );
    const auth = testAuth({ keychain: unavailableKeychain() });
    writeFileSync(join(auth.configDir, "credentials.json"), JSON.stringify({ staging: entry }));
    const fromFile = await readCredential(auth).catch((caught: unknown) => caught);
    expect(fromFile).toBeInstanceOf(CliError);
    expect((fromFile as CliError).exitCode).toBe(1);
    expect((fromFile as CliError).message).not.toContain("rt-1");
  });

  test("[CRED-001] stores issuedAt with the token and reads it back", async () => {
    const issued = { ...refreshable, issuedAt: "2026-11-03T12:00:00.000Z" };
    const keychain = memoryKeychain();
    const auth = testAuth({ keychain });
    await writeCredential(auth, issued, sink());
    expect(await readCredential(auth)).toEqual({ ...issued, source: "keychain" });
  });
});

describe("scopes", () => {
  test("[CRED-001] a stored credential with null scopes can't be read, from the keychain or the file", async () => {
    const pat = JSON.stringify({ accessToken: "pat-1", expiresAt: null, scopes: null, environment: "staging" });
    const fromKeychain = await readCredential(testAuth({ keychain: memoryKeychain({ staging: pat }) })).catch((caught: unknown) => caught);
    expect(fromKeychain).toBeInstanceOf(CliError);
    expect((fromKeychain as CliError).message).toBe(
      "The sign-in stored in the OS keychain can't be read. Run `deriv auth logout`, then sign in again.",
    );
    const auth = testAuth({ keychain: unavailableKeychain() });
    writeFileSync(join(auth.configDir, "credentials.json"), `{"staging":${pat}}`);
    const fromFile = await readCredential(auth).catch((caught: unknown) => caught);
    expect(fromFile).toBeInstanceOf(CliError);
    expect((fromFile as CliError).message).toBe(
      `The credentials file ${join(auth.configDir, "credentials.json")} can't be read. Run \`deriv auth logout\`, then sign in again.`,
    );
  });
});

describe("DERIV_TOKEN", () => {
  test("[CRED-003] isn't read: the stored token is used even when DERIV_TOKEN is set in the environment", async () => {
    const previous = process.env.DERIV_TOKEN;
    process.env.DERIV_TOKEN = "env-tok";
    try {
      const { auth } = createContext({ DERIV_TOKEN: process.env.DERIV_TOKEN } as CliEnv, "linux");
      const stored = { ...credential, environment: auth.environment };
      const keychain = memoryKeychain({ [auth.environment]: JSON.stringify(stored) });
      expect(await readCredential({ ...auth, configDir: testAuth().configDir, keychain })).toEqual({ ...stored, source: "keychain" });
    } finally {
      if (previous === undefined) delete process.env.DERIV_TOKEN;
      else process.env.DERIV_TOKEN = previous;
    }
  });
});

describe("delete", () => {
  test("[AUTH-011] removes this environment's keychain and file entries and keeps the other environment's", async () => {
    const keychain = memoryKeychain({ staging: JSON.stringify(credential), production: "{}" });
    const auth = testAuth({ keychain });
    const file = join(auth.configDir, "credentials.json");
    writeFileSync(file, JSON.stringify({ staging: credential, production: { ...credential, environment: "production" } }));
    await deleteCredential(auth);
    expect(keychain.entries.has("staging")).toBe(false);
    expect(keychain.entries.has("production")).toBe(true);
    expect(Object.keys(JSON.parse(readFileSync(file, "utf8")) as object)).toEqual(["production"]);
  });

  test("[AUTH-011] deletes the file when it becomes empty, and succeeds with nothing stored", async () => {
    const auth = testAuth({ keychain: unavailableKeychain() });
    const file = join(auth.configDir, "credentials.json");
    writeFileSync(file, JSON.stringify({ staging: credential }));
    await deleteCredential(auth);
    expect(existsSync(file)).toBe(false);
    await expect(deleteCredential(auth)).resolves.toEqual([]);
    mkdirSync(join(auth.configDir, "unused"), { recursive: true });
    await expect(deleteCredential({ ...auth, configDir: join(auth.configDir, "unused") })).resolves.toEqual([]);
  });
});
