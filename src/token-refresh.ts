import { randomBytes } from "node:crypto";
import { accessSync, chmodSync, constants, linkSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AuthContext } from "./context.js";
import { readCredential, secretTokens, writeCredentialTo, type Credential, type CredentialSource, type FoundCredential } from "./credentials.js";
import { CliError } from "./errors.js";
import { ExitCode } from "./exit-codes.js";
import { unauthorized } from "./gateway.js";
import { refreshTokenGrant, revokeToken } from "./oauth.js";
import type { Writer } from "./output.js";

/** An access token this close to its expiry, or past it, is refreshed before it is used; a shorter-lived one, within half its lifetime. */
export const ACCESS_TOKEN_REFRESH_LEEWAY_MS = 60_000;

const LOCK_POLL_MS = 25;
const MIN_LOCK_WAIT_MS = 30_000;
const STALE_LOCK_MS = 5 * 60_000;
const UNREADABLE_LOCK_MS = 5_000;
const posixModes = process.platform !== "win32";

const mutexes = new Map<string, Promise<void>>();

const discard: Writer = { write: () => {} };

/** 60 seconds, or half the token's lifetime from `issuedAt` to `expiresAt` when that is shorter and both can be read. */
export function refreshLeewayMs(expiresAt: string | null, issuedAt?: string): number {
  const lifetime = expiresAt === null || issuedAt === undefined ? Number.NaN : Date.parse(expiresAt) - Date.parse(issuedAt);
  return lifetime > 0 ? Math.min(ACCESS_TOKEN_REFRESH_LEEWAY_MS, lifetime / 2) : ACCESS_TOKEN_REFRESH_LEEWAY_MS;
}

/** Whether `expiresAt` is a time at or before `now` plus the refresh leeway; an unknown or unreadable expiry is not. */
export function isExpiringSoon(expiresAt: string | null, now: number, issuedAt?: string): boolean {
  if (expiresAt === null) return false;
  const time = Date.parse(expiresAt);
  return Number.isFinite(time) && time <= now + refreshLeewayMs(expiresAt, issuedAt);
}

function expiring(credential: Pick<FoundCredential, "expiresAt" | "issuedAt">, now: number): boolean {
  return isExpiringSoon(credential.expiresAt, now, credential.issuedAt);
}

/** Whether a stored refresh token expiry has passed; an unknown or unreadable one hasn't. */
function refreshTokenExpired(refreshExpiresAt: string | null | undefined, now: number): boolean {
  if (refreshExpiresAt === undefined || refreshExpiresAt === null) return false;
  const time = Date.parse(refreshExpiresAt);
  return Number.isFinite(time) && time <= now;
}

/** A credential read from storage that holds a refresh token. */
export function isRefreshable(credential: { accessToken: string }): credential is FoundCredential & { refreshToken: string } {
  const { source, refreshToken } = credential as Partial<FoundCredential>;
  return source !== undefined && refreshToken !== undefined;
}

export function lockPath(auth: AuthContext): string {
  return join(auth.configDir, "credentials.lock");
}

interface LockOwner {
  pid: number;
  ownerId: string;
  acquiredAt: number;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function readOwner(path: string): { text: string; owner: LockOwner | undefined } | undefined {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
  try {
    const value: unknown = JSON.parse(text);
    const { pid, ownerId, acquiredAt } = (value ?? {}) as Partial<LockOwner>;
    const valid = Number.isInteger(pid) && (pid as number) > 0 && typeof ownerId === "string" && typeof acquiredAt === "number";
    return { text, owner: valid ? (value as LockOwner) : undefined };
  } catch {
    return { text, owner: undefined };
  }
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

/** Whether the lock holder is gone: a dead process, an unreadable file left for 5 seconds, or a live process's hold of over 5 minutes. */
function isStale(path: string, found: NonNullable<ReturnType<typeof readOwner>>): boolean {
  let modified: number;
  try {
    modified = statSync(path).mtimeMs;
  } catch {
    return false;
  }
  const now = Date.now();
  if (found.owner === undefined) return now - modified > UNREADABLE_LOCK_MS;
  return !isAlive(found.owner.pid) || now - Math.max(found.owner.acquiredAt, modified) > STALE_LOCK_MS;
}

/** Moves a stale lock aside so only one waiter claims it, putting it back if it turns out to be a newer holder's. */
function breakStale(path: string, judged: string, ownerId: string): void {
  const aside = `${path}.stale.${process.pid}.${ownerId}`;
  try {
    renameSync(path, aside);
  } catch {
    return;
  }
  try {
    if (readFileSync(aside, "utf8") !== judged) linkSync(aside, path);
  } catch {
    // The newer holder's lock is already replaced, or the aside file is gone; nothing more to undo.
  }
  rmSync(aside, { force: true });
}

/** A held `credentials.lock`; `owned` re-reads the file, since a stale-lock recovery elsewhere may have replaced it. */
export interface CredentialLock {
  owned(): boolean;
}

async function acquireFileLock(auth: AuthContext, timeoutMs: number, signal?: AbortSignal): Promise<CredentialLock & { release(): void }> {
  const path = lockPath(auth);
  const ownerId = randomBytes(8).toString("hex");
  const deadline = Date.now() + Math.max(timeoutMs * 2, MIN_LOCK_WAIT_MS);
  try {
    mkdirSync(auth.configDir, { recursive: true, mode: 0o700 });
  } catch {
    throw new CliError(ExitCode.Unexpected, `Couldn't lock your stored sign-in because ${auth.configDir} can't be written.`);
  }
  try {
    if (posixModes) chmodSync(auth.configDir, 0o700);
  } catch {
    // The lock file itself is created 0600, so a folder whose mode can't be changed doesn't stop the lock.
  }
  for (;;) {
    signal?.throwIfAborted();
    try {
      const owner: LockOwner = { pid: process.pid, ownerId, acquiredAt: Date.now() };
      writeFileSync(path, JSON.stringify(owner), { flag: "wx", mode: 0o600 });
      const owned = () => readOwner(path)?.owner?.ownerId === ownerId;
      return {
        owned,
        release: () => {
          if (owned()) rmSync(path, { force: true });
        },
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
        throw new CliError(ExitCode.Unexpected, `Couldn't lock your stored sign-in because ${path} can't be written.`);
      }
    }
    const found = readOwner(path);
    if (found !== undefined && isStale(path, found)) {
      breakStale(path, found.text, ownerId);
      continue;
    }
    if (Date.now() > deadline) throw lockBusy();
    await sleep(LOCK_POLL_MS, signal);
  }
}

/** Runs `run` while holding the in-process mutex and `credentials.lock` next to the credentials. */
export async function withCredentialLock<T>(
  auth: AuthContext,
  timeoutMs: number,
  signal: AbortSignal | undefined,
  run: (lock: CredentialLock) => Promise<T>,
): Promise<T> {
  const key = lockPath(auth);
  const previous = mutexes.get(key) ?? Promise.resolve();
  let release: () => void = () => {};
  const tail = previous.then(() => new Promise<void>((resolve) => (release = resolve)));
  mutexes.set(key, tail);
  await previous;
  try {
    const lock = await acquireFileLock(auth, timeoutMs, signal);
    try {
      return await run(lock);
    } finally {
      lock.release();
    }
  } finally {
    release();
    if (mutexes.get(key) === tail) mutexes.delete(key);
  }
}

/** Runs `run` under the lock when the config folder exists and can be written, and without it otherwise, so that a read-only folder never stops it; `signal` ends the wait for the lock. */
export async function withCredentialLockIfWritable<T>(
  auth: AuthContext,
  timeoutMs: number,
  signal: AbortSignal | undefined,
  run: () => Promise<T>,
): Promise<T> {
  try {
    accessSync(auth.configDir, constants.W_OK | constants.X_OK);
  } catch {
    return run();
  }
  return withCredentialLock(auth, timeoutMs, signal, run);
}

export interface RefreshOptions {
  /** The access token a gateway just refused; it is refreshed even when it has not expired. */
  staleAccessToken?: string;
  stderr?: Writer;
  /** Ends the refresh while it waits for the lock or for the server's reply; a reply that arrives is stored first. */
  signal?: AbortSignal;
  /** Called just before the refresh token is sent. */
  onGrant?: () => void;
  /** Called with the rotated credential once it is stored, before an abort of `signal` is honoured. */
  onStored?: (credential: FoundCredential) => void;
}

const MAX_LOCK_ATTEMPTS = 3;

/**
 * Returns `credential` when its access token is not expiring, else exchanges its refresh token under the lock and stores the rotated tokens first.
 * A refresh another process already stored is reused, and a credential with no refresh token is returned as it is, unless `staleAccessToken` is given.
 */
export async function ensureFreshCredential(
  auth: AuthContext,
  credential: FoundCredential,
  timeoutMs: number,
  { staleAccessToken, stderr = discard, signal, onGrant, onStored }: RefreshOptions = {},
): Promise<FoundCredential> {
  if (staleAccessToken === undefined && (credential.refreshToken === undefined || !expiring(credential, auth.now()))) return credential;
  for (let attempt = 1; attempt <= MAX_LOCK_ATTEMPTS; attempt++) {
    const refreshed = await withCredentialLock(auth, timeoutMs, signal, async (lock) => {
      const latest = await readCredential(auth);
      if (latest?.refreshToken === undefined) {
        if (staleAccessToken !== undefined) throw unauthorized();
        return credential;
      }
      const mayReuse = staleAccessToken === undefined || latest.accessToken !== staleAccessToken;
      if (mayReuse && !expiring(latest, auth.now())) return latest;
      if (refreshTokenExpired(latest.refreshExpiresAt, auth.now())) throw unauthorized();
      if (!lock.owned()) return undefined;
      onGrant?.();
      const next = await refreshTokenGrant(auth, { ...latest, refreshToken: latest.refreshToken }, timeoutMs, signal);
      const stored: FoundCredential = { ...next, source: await storeOrRevoke(auth, next, latest.source, timeoutMs, stderr) };
      onStored?.(stored);
      signal?.throwIfAborted();
      return stored;
    });
    if (refreshed !== undefined) return refreshed;
  }
  throw lockBusy();
}

function lockBusy(): CliError {
  return new CliError(ExitCode.Unexpected, "Another Deriv CLI process is using your stored sign-in. Try again in a moment.");
}

/**
 * Stores the rotated tokens. When they can't be stored, revokes them, best effort, and rethrows the store's error.
 */
async function storeOrRevoke(
  auth: AuthContext,
  next: Credential,
  source: CredentialSource,
  timeoutMs: number,
  stderr: Writer,
): Promise<CredentialSource> {
  try {
    return await writeCredentialTo(auth, next, source, stderr);
  } catch (error) {
    await Promise.all(secretTokens(next).map((token) => revokeToken(auth, token, AbortSignal.timeout(timeoutMs))));
    throw error;
  }
}
