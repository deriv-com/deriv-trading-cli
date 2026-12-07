/** Thrown when the OS keychain service can't be reached, such as with no D-Bus or keyring service on Linux, so the caller falls back to the credentials file. */
export class KeychainUnavailable extends Error {
  constructor() {
    super("No OS keychain is available.");
    this.name = "KeychainUnavailable";
  }
}

/** Thrown when the OS keychain is reached but the request fails or is refused, or its native module can't load. */
export class KeychainError extends Error {
  constructor(message = "The OS keychain couldn't complete the request.") {
    super(message);
    this.name = "KeychainError";
  }
}

/** The OS keychain, one entry per account; calls reject with `KeychainUnavailable` when it can't be reached, or `KeychainError` when a request fails. */
export interface Keychain {
  get(account: string): Promise<string | undefined>;
  set(account: string, value: string): Promise<void>;
  delete(account: string): Promise<boolean>;
}

export type KeyringModule = typeof import("@napi-rs/keyring");

const SERVICE = "deriv-trading-cli";

const REFUSAL = "The OS keychain refused access. Unlock it or allow access, then try again.";

/** The `@napi-rs/keyring` messages for a platform store that fails or refuses a call, such as when locked, dismissed or with no default collection. */
const PLATFORM_ERROR = /^(Platform failure|Couldn't access platform storage)/;

/** On Linux, only these messages mean there's no keyring service, such as over SSH; a refusal is `Couldn't access platform storage`. */
const UNREACHABLE = /^(Platform failure|No default store)/;

/** Platforms whose keychain is always there, so a platform error means it refused. */
const ALWAYS_PRESENT: readonly NodeJS.Platform[] = ["darwin", "win32"];

/** Maps a keyring call error to `KeychainUnavailable` or `KeychainError` for `platform`. */
function callError(platform: NodeJS.Platform, error: unknown): Error {
  const message = error instanceof Error ? error.message : "";
  if (ALWAYS_PRESENT.includes(platform)) {
    if (!PLATFORM_ERROR.test(message)) return new KeychainError();
    return new KeychainError(`${REFUSAL}${platform === "darwin" ? " In an SSH session, run `security unlock-keychain` first." : ""}`);
  }
  if (UNREACHABLE.test(message)) return new KeychainUnavailable();
  return new KeychainError(PLATFORM_ERROR.test(message) ? REFUSAL : undefined);
}

/** The OS keychain through `@napi-rs/keyring`, loaded on first use; a module that can't load fails every call. */
export function osKeychain(platform: NodeJS.Platform, load: () => Promise<KeyringModule> = () => import("@napi-rs/keyring")): Keychain {
  let module: Promise<KeyringModule> | undefined;
  type Entry = InstanceType<KeyringModule["Entry"]>;
  const use = async <T>(account: string, call: (entry: Entry) => T): Promise<T> => {
    let keyring: KeyringModule;
    try {
      module ??= load();
      keyring = await module;
    } catch {
      throw new KeychainError("The OS keychain couldn't be loaded.");
    }
    try {
      // Without a pinned store, Linux falls back to the in-memory kernel keyring and loses the token on reboot.
      return call(new keyring.Entry(SERVICE, account, { linux: { store: "secret-service" } }));
    } catch (error) {
      throw callError(platform, error);
    }
  };
  return {
    get: (account) => use(account, (entry) => entry.getPassword() ?? undefined),
    set: (account, value) => use(account, (entry) => entry.setPassword(value)),
    delete: (account) => use(account, (entry) => entry.deleteCredential()),
  };
}
