import { KeychainError, KeychainUnavailable, type Keychain, type KeyringModule } from "../../src/keychain.js";

export interface MemoryKeychain extends Keychain {
  entries: Map<string, string>;
  /** Every call made, in order, as `get`, `set` or `delete`. */
  calls: string[];
}

/** How a failing call rejects: `error` as a request the keychain didn't complete, or `unreachable` as `KeychainUnavailable`. */
export type KeychainFailure = "error" | "unreachable";

type Failure = KeychainFailure | true | Error;

/** A keychain kept in memory, keyed by account. */
export function memoryKeychain(entries: Record<string, string> = {}): MemoryKeychain {
  const map = new Map(Object.entries(entries));
  const calls: string[] = [];
  return {
    entries: map,
    calls,
    get: async (account) => (calls.push("get"), map.get(account)),
    set: async (account, value) => void (calls.push("set"), map.set(account, value)),
    delete: async (account) => (calls.push("delete"), map.delete(account)),
  };
}

/** A keychain that can't be reached, as on Linux with no D-Bus or keyring service. */
export function unavailableKeychain(): MemoryKeychain {
  return failingKeychain({ get: "unreachable", set: "unreachable", delete: "unreachable" });
}

/** A keychain whose listed calls reject with `failure`, or with the `Error` given, recording every call. */
export function failingKeychain(fail: { get?: Failure; set?: Failure; delete?: Failure }, entries: Record<string, string> = {}): MemoryKeychain {
  const keychain = memoryKeychain(entries);
  const rejecting = (name: string, failure: Failure) => async (): Promise<never> => {
    keychain.calls.push(name);
    if (failure instanceof Error) throw failure;
    throw failure === true || failure === "error" ? new KeychainError() : new KeychainUnavailable();
  };
  return {
    ...keychain,
    ...(fail.get && { get: rejecting("get", fail.get) }),
    ...(fail.set && { set: rejecting("set", fail.set) }),
    ...(fail.delete && { delete: rejecting("delete", fail.delete) }),
  };
}

/** A keyring module whose every entry call throws `message`. */
export function throwingKeyring(message: string): () => Promise<KeyringModule> {
  const fail = (): never => {
    throw new Error(message);
  };
  class Entry {
    getPassword = fail;
    setPassword = fail;
    deleteCredential = fail;
  }
  return async () => ({ Entry }) as unknown as KeyringModule;
}

/** A keyring module whose `Entry` constructor throws `message`. */
export function throwingConstructor(message: string): () => Promise<KeyringModule> {
  class Entry {
    constructor() {
      throw new Error(message);
    }
  }
  return async () => ({ Entry }) as unknown as KeyringModule;
}
