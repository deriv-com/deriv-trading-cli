import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AuthContext, Environment } from "./context.js";
import { CliError } from "./errors.js";
import { ExitCode } from "./exit-codes.js";
import { KeychainError, KeychainUnavailable } from "./keychain.js";
import { isPlainObject } from "./objects.js";
import type { Writer } from "./output.js";
import { registerSecrets } from "./secrets.js";

export interface Credential {
  accessToken: string;
  expiresAt: string | null;
  /** When the access token was issued, so its lifetime is known. */
  issuedAt?: string;
  /** Single-use token that gets a new access token from the auth server. */
  refreshToken?: string;
  /** When the refresh token expires, or null when unknown. */
  refreshExpiresAt?: string | null;
  scopes: string[];
  environment: Environment;
}

export type CredentialSource = "keychain" | "file";

export type FoundCredential = Credential & { source: CredentialSource };

type CredentialsFile = Partial<Record<Environment, unknown>>;

const posixModes = process.platform !== "win32";

/** Finds the token stored for this environment, in the file and then the keychain; `stderr` gets a note when the keychain can't be reached. */
export async function readCredential(auth: AuthContext, stderr?: Writer): Promise<FoundCredential | undefined> {
  let stored: string | undefined;
  let unreachable = false;
  let failure: KeychainError | undefined;
  try {
    stored = await auth.keychain.get(auth.environment);
  } catch (error) {
    if (error instanceof KeychainError) failure = error;
    else if (error instanceof KeychainUnavailable) unreachable = true;
    else throw error;
  }
  // A keychain write deletes this environment's file entry, so a file entry next to a keychain entry was written later.
  const fromFile = stored === undefined && failure === undefined ? readFileEntry(auth) : readFileEntryQuietly(auth);
  if (fromFile !== undefined) return found(auth, { ...fromFile, source: "file" });
  if (failure !== undefined) throw failure;
  if (stored !== undefined) return found(auth, { ...parseCredential(stored), source: "keychain" });
  if (unreachable) stderr?.write("Note: couldn't reach the OS keychain, so a token stored there wasn't checked.\n");
  return undefined;
}

function found(auth: AuthContext, credential: FoundCredential): FoundCredential {
  registerSecrets(auth, secretTokens(credential));
  return credential;
}

/** Stores the credential in the keychain, dropping any file entry it replaces, or in the `0600` file with a warning when the keychain can't be reached. */
export async function writeCredential(auth: AuthContext, credential: Credential, stderr: Writer): Promise<CredentialSource> {
  registerSecrets(auth, secretTokens(credential));
  let inKeychain = true;
  try {
    await auth.keychain.set(auth.environment, JSON.stringify(credential));
  } catch (error) {
    if (!(error instanceof KeychainUnavailable)) throw error;
    inKeychain = false;
  }
  if (inKeychain) {
    try {
      deleteFileEntry(auth);
    } catch {
      const path = credentialsPath(auth);
      stderr.write(
        readFileEntryQuietly(auth) !== undefined
          ? `Warning: couldn't remove the old token from ${path}. The CLI keeps using that token until you delete the file.\n`
          : `Warning: couldn't update ${path}; delete it.\n`,
      );
    }
    return "keychain";
  }
  writeFile(auth, { ...readFile(auth), [auth.environment]: credential });
  stderr.write(`Warning: no OS keychain is available, so your token is stored in ${credentialsPath(auth)}.\n`);
  return "file";
}

/** Stores a refreshed credential in the store it was read from; a file entry is rewritten in place, and a failed write never falls through to the keychain. */
export async function writeCredentialTo(
  auth: AuthContext,
  credential: Credential,
  source: CredentialSource,
  stderr: Writer,
): Promise<CredentialSource> {
  if (source === "keychain") return writeCredential(auth, credential, stderr);
  try {
    writeFile(auth, { ...readFile(auth), [auth.environment]: credential });
  } catch {
    throw new CliError(ExitCode.Unexpected, "Couldn't save your sign-in. Run `deriv auth login` to sign in again.");
  }
  return "file";
}

/**
 * Deletes this environment's token from the keychain and the file, keeping the other environment's, and returns the stores it was in.
 * Reads the keychain once; `beforeDelete` gets the distinct readable credentials. Rejects when a reachable keychain may keep a token.
 */
export async function deleteCredential(
  auth: AuthContext,
  beforeDelete: (credentials: Credential[]) => Promise<void> = async () => {},
  stderr?: Writer,
): Promise<CredentialSource[]> {
  let stored: string | undefined;
  let keychain: "read" | "unreachable" | "failed" = "read";
  try {
    stored = await auth.keychain.get(auth.environment);
  } catch (error) {
    keychain = error instanceof KeychainUnavailable ? "unreachable" : "failed";
  }
  // Reads use the file entry over the keychain's, but either may hold a live token, so logout gets both.
  const credentials = distinct([stored !== undefined ? toCredential(parseJson(stored)) : undefined, readFileEntryQuietly(auth)]);
  registerSecrets(auth, credentials.flatMap(secretTokens));
  if (credentials.length > 0) await beforeDelete(credentials);
  let deleteFailed = false;
  if (stored !== undefined) {
    try {
      await auth.keychain.delete(auth.environment);
    } catch {
      deleteFailed = true;
    }
  }
  let inFile = false;
  let fileError: unknown;
  try {
    inFile = deleteFileEntry(auth);
  } catch (error) {
    fileError = error;
  }
  const problems: string[] = [];
  if (deleteFailed) problems.push("Couldn't delete the token from the OS keychain.");
  if (keychain === "failed") problems.push("Couldn't read the OS keychain, so a token stored there may remain.");
  if (keychain === "unreachable") {
    stderr?.write("Warning: couldn't reach the OS keychain. If you signed in from a desktop session, run `deriv auth logout` there too.\n");
  }
  if (fileError !== undefined) {
    problems.push(fileError instanceof CliError ? unreadableFile(auth, "Delete it.") : (fileError as Error).message);
  }
  if (problems.length > 0) throw new CliError(ExitCode.Unexpected, problems.join(" "));
  const deletedFrom: CredentialSource[] = [];
  if (stored !== undefined) deletedFrom.push("keychain");
  if (inFile) deletedFrom.push("file");
  return deletedFrom;
}

/** Every distinct readable credential in the keychain entry and the file entry; a store that can't be read adds none. */
export async function storedCredentials(auth: AuthContext): Promise<Credential[]> {
  const stored = await auth.keychain.get(auth.environment).catch(() => undefined);
  const credentials = distinct([stored !== undefined ? toCredential(parseJson(stored)) : undefined, readFileEntryQuietly(auth)]);
  registerSecrets(auth, credentials.flatMap(secretTokens));
  return credentials;
}

function distinct(found: (Credential | undefined)[]): Credential[] {
  return found.filter(
    (credential, index): credential is Credential =>
      credential !== undefined &&
      found.findIndex((other) => other?.accessToken === credential.accessToken && other.refreshToken === credential.refreshToken) === index,
  );
}

/** The access token and any refresh token, each once. */
export function secretTokens({ accessToken, refreshToken }: Pick<Credential, "accessToken" | "refreshToken">): string[] {
  return [...new Set([accessToken, ...(refreshToken !== undefined ? [refreshToken] : [])])].filter((token) => token !== "");
}

export function credentialsPath(auth: AuthContext): string {
  return join(auth.configDir, "credentials.json");
}

/** Removes this environment's file entry, deleting the file when no entry is left; returns whether there was one. */
function deleteFileEntry(auth: AuthContext): boolean {
  const file = readFile(auth);
  if (file[auth.environment] === undefined) return false;
  delete file[auth.environment];
  if (Object.keys(file).length === 0) rmSync(credentialsPath(auth), { force: true });
  else writeFile(auth, file);
  return true;
}

/** The message for a credentials file that isn't the stored shape, followed by `advice`. */
function unreadableFile(auth: AuthContext, advice = "Delete it, then sign in again."): string {
  return `The credentials file ${credentialsPath(auth)} can't be read. ${advice}`;
}

function readFile(auth: AuthContext): CredentialsFile {
  let text: string;
  try {
    text = readFileSync(credentialsPath(auth), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
  const file = parseJson(text);
  if (!isPlainObject(file)) throw new CliError(ExitCode.Unexpected, unreadableFile(auth));
  return file as CredentialsFile;
}

/** Parses a keychain entry; the error leaves out the text, which may hold the token. */
function parseCredential(text: string): Credential {
  const credential = toCredential(parseJson(text));
  if (credential !== undefined) return credential;
  throw new CliError(ExitCode.Unexpected, "The sign-in stored in the OS keychain can't be read. Run `deriv auth logout`, then sign in again.");
}

/** This environment's file entry; rejects when it isn't a credential. */
function readFileEntry(auth: AuthContext): Credential | undefined {
  const entry = readFile(auth)[auth.environment];
  if (entry === undefined) return undefined;
  const credential = toCredential(entry);
  if (credential !== undefined) return credential;
  throw new CliError(ExitCode.Unexpected, unreadableFile(auth, "Run `deriv auth logout`, then sign in again."));
}

function readFileEntryQuietly(auth: AuthContext): Credential | undefined {
  try {
    return readFileEntry(auth);
  } catch {
    return undefined;
  }
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** The credential `value` holds, or undefined when it doesn't have the stored shape. */
function toCredential(value: unknown): Credential | undefined {
  if (!isPlainObject(value)) return undefined;
  const { accessToken, expiresAt, issuedAt, refreshToken, refreshExpiresAt, scopes, environment } = value;
  if (typeof accessToken !== "string" || accessToken === "") return undefined;
  if (expiresAt !== null && typeof expiresAt !== "string") return undefined;
  if (issuedAt !== undefined && typeof issuedAt !== "string") return undefined;
  if (refreshToken !== undefined && (typeof refreshToken !== "string" || refreshToken === "")) return undefined;
  if (refreshExpiresAt !== undefined && refreshExpiresAt !== null && typeof refreshExpiresAt !== "string") return undefined;
  if (!Array.isArray(scopes) || !scopes.every((scope) => typeof scope === "string")) return undefined;
  if (environment !== "production" && environment !== "staging") return undefined;
  return {
    accessToken,
    expiresAt,
    ...(issuedAt !== undefined && { issuedAt }),
    ...(refreshToken !== undefined && { refreshToken }),
    ...(refreshExpiresAt !== undefined && { refreshExpiresAt }),
    scopes,
    environment,
  };
}

function writeFile(auth: AuthContext, file: CredentialsFile): void {
  writeJsonFile(auth.configDir, credentialsPath(auth), file);
}

/** Writes `value` as JSON to `path` through a temporary file, in a `0700` folder `dir` with mode `0600`. */
export function writeJsonFile(dir: string, path: string, value: unknown): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (posixModes) chmodSync(dir, 0o700);
  const temporary = `${path}.${process.pid}.tmp`;
  try {
    writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600, flag: "wx" });
    if (posixModes) chmodSync(temporary, 0o600);
    renameSync(temporary, path);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
}
