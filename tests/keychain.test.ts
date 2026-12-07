import { spawnSync } from "node:child_process";
import { describe, expect, test } from "vitest";
import { KeychainError, KeychainUnavailable, osKeychain } from "../src/keychain.js";
import { throwingConstructor, throwingKeyring } from "./support/keychain.js";

const PLATFORM_FAILURE = "Platform failure: User interaction is not allowed.";
const NO_STORAGE = "Couldn't access platform storage: Secret Service: unlock prompt was dismissed";
const NO_SERVICE =
  "Platform failure: DBus error: org.freedesktop.DBus.Error.ServiceUnknown: The name org.freedesktop.secrets was not provided by any .service files";
const LOCKED = "Couldn't access platform storage: Secret Service: object locked";
const NO_DEFAULT_STORE = "No default store";
const OTHER = "Attribute 'service' is invalid";
const REFUSED: Partial<Record<NodeJS.Platform, string>> = {
  darwin: "The OS keychain refused access. Unlock it or allow access, then try again. In an SSH session, run `security unlock-keychain` first.",
  win32: "The OS keychain refused access. Unlock it or allow access, then try again.",
  linux: "The OS keychain refused access. Unlock it or allow access, then try again.",
};
const NOT_LOADED = "The OS keychain couldn't be loaded.";
const FAILED = "The OS keychain couldn't complete the request.";

/** What each keychain call rejects with on `platform` when the module `load` gives fails. */
async function failures(platform: NodeJS.Platform, message: string, load = throwingKeyring(message)): Promise<unknown[]> {
  const keychain = osKeychain(platform, load);
  const caught = (promise: Promise<unknown>) =>
    promise.then(
      () => undefined,
      (error: unknown) => error,
    );
  return [await caught(keychain.get("staging")), await caught(keychain.set("staging", "{}")), await caught(keychain.delete("staging"))];
}

describe("OS keychain errors", () => {
  test("[CRED-001] on macOS and Windows, a platform error means the keychain refused, not that there is none", async () => {
    for (const platform of ["darwin", "win32"] as const) {
      for (const message of [PLATFORM_FAILURE, NO_STORAGE]) {
        for (const error of await failures(platform, message)) {
          expect(error, `${platform}: ${message}`).toBeInstanceOf(KeychainError);
          expect((error as KeychainError).message).toBe(REFUSED[platform]);
        }
      }
    }
  });

  test("[CRED-001] the refusal message names `security unlock-keychain` for SSH on macOS only, and never DERIV_TOKEN", async () => {
    const [darwin] = await failures("darwin", PLATFORM_FAILURE);
    const [win32] = await failures("win32", PLATFORM_FAILURE);
    expect((darwin as KeychainError).message).toMatch(/In an SSH session, run `security unlock-keychain` first\.$/);
    expect((win32 as KeychainError).message).toMatch(/then try again\.$/);
    expect((win32 as KeychainError).message).not.toContain("security unlock-keychain");
    for (const error of [darwin, win32]) expect((error as KeychainError).message).not.toContain("DERIV_TOKEN");
  });

  test("[CRED-001] an error from the Entry constructor is classified like a call error, and only a failed import means the module didn't load", async () => {
    for (const platform of ["darwin", "win32"] as const) {
      for (const error of await failures(platform, PLATFORM_FAILURE, throwingConstructor(PLATFORM_FAILURE))) {
        expect(error, platform).toBeInstanceOf(KeychainError);
        expect((error as KeychainError).message).toBe(REFUSED[platform]);
      }
    }
    for (const error of await failures("linux", PLATFORM_FAILURE, throwingConstructor(PLATFORM_FAILURE))) {
      expect(error).toBeInstanceOf(KeychainUnavailable);
    }
    for (const error of await failures("linux", LOCKED, throwingConstructor(LOCKED))) {
      expect(error).toBeInstanceOf(KeychainError);
      expect((error as KeychainError).message).toBe(REFUSED.linux);
    }
    for (const error of await failures("linux", "", () => Promise.reject(new Error("Cannot find native binding")))) {
      expect(error).toBeInstanceOf(KeychainError);
      expect((error as KeychainError).message).toBe(NOT_LOADED);
    }
  });

  test("[CRED-001] on Linux, a platform failure or no default store means the keychain can't be reached", async () => {
    for (const message of [PLATFORM_FAILURE, NO_SERVICE, NO_DEFAULT_STORE]) {
      for (const error of await failures("linux", message)) {
        expect(error, message).toBeInstanceOf(KeychainUnavailable);
      }
    }
  });

  test("[CRED-001] on Linux, a refused platform storage is an access refusal with no macOS hint and no DERIV_TOKEN", async () => {
    for (const message of [NO_STORAGE, LOCKED, "Couldn't access platform storage: Secret Service: no result found"]) {
      for (const error of await failures("linux", message)) {
        expect(error, message).toBeInstanceOf(KeychainError);
        expect((error as KeychainError).message).toBe(REFUSED.linux);
        expect((error as KeychainError).message).not.toContain("security unlock-keychain");
        expect((error as KeychainError).message).not.toContain("DERIV_TOKEN");
      }
    }
  });

  test("[CRED-001] any other keyring error is a request the keychain didn't complete, on every platform", async () => {
    for (const platform of ["darwin", "win32", "linux"] as const) {
      for (const error of await failures(platform, OTHER)) {
        expect(error, platform).toBeInstanceOf(KeychainError);
        expect((error as KeychainError).message).toBe(FAILED);
      }
    }
  });

  test("[CRED-001] a keyring module that can't load fails every call closed, on every platform", async () => {
    for (const platform of ["darwin", "win32", "linux"] as const) {
      for (const error of await failures(platform, "", () => Promise.reject(new Error("Cannot find native binding /secret/path")))) {
        expect(error, platform).toBeInstanceOf(KeychainError);
        expect(error, platform).not.toBeInstanceOf(KeychainUnavailable);
        expect((error as KeychainError).message).toBe(NOT_LOADED);
      }
    }
  });

  test("[CRED-001] the built keychain fails closed when NAPI_RS_NATIVE_LIBRARY_PATH points at no module", () => {
    const script = `
      const { osKeychain } = await import("./dist/keychain.js");
      const keychain = osKeychain("linux");
      const account = "vitest-unloadable-module";
      const calls = [() => keychain.get(account), () => keychain.set(account, "{}"), () => keychain.delete(account)];
      const results = [];
      for (const call of calls) {
        try { await call(); results.push("ok"); } catch (error) { results.push(error.name + ": " + error.message); }
      }
      console.log(JSON.stringify(results));
    `;
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
      cwd: new URL("..", import.meta.url),
      encoding: "utf8",
      env: { ...process.env, NAPI_RS_NATIVE_LIBRARY_PATH: "/nonexistent/keyring.node" },
    });
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual(Array(3).fill(`KeychainError: ${NOT_LOADED}`));
  });
});
