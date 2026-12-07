import type { AuthContext } from "./context.js";
import { secretTokens, type FoundCredential } from "./credentials.js";
import { CliError } from "./errors.js";
import { ExitCode } from "./exit-codes.js";
import { isPlainObject } from "./objects.js";
import type { Writer } from "./output.js";
import { HIDDEN_API_ERROR, apiErrorFrom, decodePercent, holdsSecret, noReply, toRow, unreadableReply } from "./public-api.js";
import { parseReply, type JsonValue } from "./raw-json.js";
import { ensureFreshCredential, isRefreshable } from "./token-refresh.js";
import { stripUnsafe } from "./unsafe-text.js";

/** The scopes browser sign-in asks for, in this order. */
export const SIGN_IN_SCOPES: readonly string[] = ["trade", "account_manage", "offline_access"];

export const REFUSED_401 = "The Deriv API refused the request (HTTP 401).";
export const REFUSED_403 = "The Deriv API refused the request (HTTP 403).";

/** A gateway reply that is not `2xx`, `401` or `403`, with its HTTP status. */
export class GatewayStatusError extends CliError {
  constructor(
    readonly status: number,
    message: string,
    options: { code?: string; apiCode?: string } = {},
  ) {
    super(ExitCode.Unexpected, message, options);
    this.name = "GatewayStatusError";
  }
}

/** The error for a build with no client ID, which can't sign in. */
export function noClientId(): CliError {
  return new CliError(
    ExitCode.Unexpected,
    "This CLI was built without DERIV_CLI_CLIENT_ID, so it can't sign in. Build it again with DERIV_CLI_CLIENT_ID set.",
  );
}

export interface GatewayRequest {
  method: "GET" | "POST";
  path: string;
  token: string;
  timeoutMs: number;
  body?: Record<string, JsonValue>;
  /** Ends the request at once when it aborts, before the timeout. */
  signal?: AbortSignal;
  /** Every token the sign-in has held, which an error message must not repeat; `token` is always included. */
  secrets?: readonly string[];
}

/** Sends a request to the API gateway with the token, and a JSON body when given, and maps a failed reply to an exit code. */
export async function gatewayRequest(
  auth: AuthContext,
  { method, path, token, timeoutMs, body, signal, secrets = [] }: GatewayRequest,
): Promise<Response> {
  if (auth.clientId === undefined) throw noClientId();
  const known = [...new Set([token, ...secrets])];
  const response = await gatewayFetch(
    auth,
    path,
    timeoutMs,
    {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        "Deriv-App-ID": auth.clientId,
        ...(body !== undefined && { "Content-Type": "application/json" }),
      },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    },
    signal,
  );
  if (response.ok) return response;
  if (response.status === 401) {
    await response.body?.cancel();
    throw unauthorized();
  }
  if (response.status === 403) {
    await response.body?.cancel();
    throw new CliError(ExitCode.Forbidden, forbiddenMessage(missingScopes(response.headers.get("WWW-Authenticate"), known)));
  }
  const text = await readText(response, timeoutMs, signal);
  const error = apiErrorFromBody(text, known);
  if (error !== undefined) {
    throw new GatewayStatusError(response.status, error.message, {
      ...(error.code !== undefined && { code: error.code }),
      ...(error.apiCode !== undefined && { apiCode: error.apiCode }),
    });
  }
  throw new GatewayStatusError(response.status, statusMessage(response.status, text, known));
}

/** Sends a GET to the API gateway with no token and no client ID, and returns the reply's status and text; any status but `2xx` fails. */
export async function gatewayPublic(
  auth: AuthContext,
  { path, timeoutMs }: { path: string; timeoutMs: number },
): Promise<{ status: number; body: string }> {
  const response = await gatewayFetch(auth, path, timeoutMs, { method: "GET" });
  if (!response.ok) {
    await response.body?.cancel();
    const { status } = response;
    if (status === 401) throw new CliError(ExitCode.Unauthorized, REFUSED_401);
    if (status === 403) throw new CliError(ExitCode.Forbidden, REFUSED_403);
    throw new CliError(ExitCode.Unexpected, `The Deriv API returned HTTP ${status}.`);
  }
  return { status: response.status, body: await readText(response, timeoutMs) };
}

/** Fetches `path` on the API gateway, refusing any other origin or a redirect and mapping a timeout or failed connection; an abort of `signal` is rethrown as it is. */
async function gatewayFetch(auth: AuthContext, path: string, timeoutMs: number, init: RequestInit, signal?: AbortSignal): Promise<Response> {
  const url = new URL(path, auth.apiBaseUrl);
  if (!path.startsWith("/") || url.origin !== new URL(auth.apiBaseUrl).origin) {
    throw new Error(`Gateway path must be under the API gateway: ${path}`);
  }
  try {
    return await fetch(url, { ...init, redirect: "error", signal: withTimeout(timeoutMs, signal) });
  } catch (error) {
    if (signal?.aborted) throw error;
    if (isTimeout(error)) throw noReply(timeoutMs);
    throw new CliError(ExitCode.Unexpected, `Could not connect to the Deriv API at ${url.host}.`);
  }
}

/** A token to send. */
export interface GatewayCredential {
  accessToken: string;
}

const held = new WeakMap<object, Set<string>>();

/** Every access and refresh token `credential` holds now or held before a refresh replaced it. */
export function heldSecrets(credential: GatewayCredential & { refreshToken?: string }): string[] {
  return [...new Set([...(held.get(credential) ?? []), ...secretTokens(credential)])];
}

/** Makes `credential` the refreshed `next`, remembering the tokens it replaces. */
export function adoptCredential(credential: FoundCredential, next: FoundCredential): void {
  held.set(credential, new Set(heldSecrets(credential)));
  Object.assign(credential, next);
  held.get(credential)?.add(next.accessToken);
  if (next.refreshToken !== undefined) held.get(credential)?.add(next.refreshToken);
}

/**
 * Sends a gateway request with the credential's token and returns the reply's `data`, numbers keeping their digits; an empty reply has none.
 * A stored credential with a refresh token is refreshed first when its access token is expiring, and once on a `401`; `credential` becomes the refreshed one.
 */
export async function gatewayData(
  auth: AuthContext,
  credential: GatewayCredential,
  { stderr, ...request }: Omit<GatewayRequest, "token" | "secrets"> & { stderr?: Writer },
): Promise<JsonValue | undefined> {
  const refresh = async (staleAccessToken?: string) => {
    if (!isRefreshable(credential)) return;
    const current = credential;
    const options = {
      ...(staleAccessToken !== undefined && { staleAccessToken }),
      ...(request.signal !== undefined && { signal: request.signal }),
      ...(stderr !== undefined && { stderr }),
      onStored: (next: FoundCredential) => adoptCredential(current, next),
    };
    adoptCredential(current, await ensureFreshCredential(auth, current, request.timeoutMs, options));
  };
  const send = () => gatewayRequest(auth, { ...request, token: credential.accessToken, secrets: heldSecrets(credential) });
  await refresh();
  let response: Response;
  try {
    response = await send();
  } catch (error) {
    if (!(error instanceof CliError) || error.exitCode !== ExitCode.Unauthorized || !isRefreshable(credential)) throw error;
    await refresh(credential.accessToken);
    response = await send();
  }
  const text = await readText(response, request.timeoutMs, request.signal);
  if (text.trim() === "") return undefined;
  let reply: JsonValue;
  try {
    reply = parseReply(text);
  } catch (error) {
    if (error instanceof CliError) throw error;
    throw unreadableReply();
  }
  return toRow(reply).data;
}

/** The error for a command that needs a token when none is found. */
export function notSignedIn(): CliError {
  return new CliError(ExitCode.Unauthorized, "Not signed in. Run `deriv auth login`.");
}

/** The error for a token the gateway refused, or a refresh token that was refused or has expired. */
export function unauthorized(): CliError {
  return new CliError(ExitCode.Unauthorized, "Your sign-in isn't valid or has expired. Run `deriv auth login`.");
}

async function readText(response: Response, timeoutMs: number, signal?: AbortSignal): Promise<string> {
  try {
    return await response.text();
  } catch (error) {
    if (signal?.aborted) throw error;
    if (isTimeout(error)) throw noReply(timeoutMs);
    throw new CliError(ExitCode.Unexpected, "The connection to the Deriv API closed before a reply arrived.");
  }
}

const SESSION_URL = /wss:(?:\\?\/){2}|wss%3A|otp/i;

function mentionsSession(text: string): boolean {
  const decoded = decodePercent(text);
  return [text, stripUnsafe(text), decoded, stripUnsafe(decoded)].some((view) => SESSION_URL.test(view));
}

/** Reads an `error` object or the first `errors` item; a message that holds a token or a session URL gets a fixed one. */
function apiErrorFromBody(text: string, secrets: readonly string[]): CliError | undefined {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!isPlainObject(body)) return undefined;
  const { error, errors } = body;
  const found: unknown = Array.isArray(errors) ? errors[0] : error;
  if (!isPlainObject(found)) return undefined;
  const { code, message } = found;
  return apiErrorFrom(code, typeof message === "string" && mentionsSession(message) ? HIDDEN_API_ERROR : message, secrets);
}

const REPLY_TEXT_MAX = 200;

/** `The Deriv API returned HTTP <status>`, with the reply text on one line, without control or format characters, and cut, unless it is empty or holds a token or a session URL. */
function statusMessage(status: number, text: string, secrets: readonly string[]): string {
  const line = stripUnsafe(text.replace(/\s+/g, " ")).trim();
  const secret =
    holdsSecret(text, secrets) ||
    holdsSecret(line, secrets) ||
    holdsSecret(text.replace(/\s+/g, ""), secrets) ||
    mentionsSession(text) ||
    mentionsSession(line);
  if (line === "" || secret) return `The Deriv API returned HTTP ${status}.`;
  const chars = Array.from(line);
  const cut = chars.length > REPLY_TEXT_MAX ? `${chars.slice(0, REPLY_TEXT_MAX - 1).join("")}…` : line;
  return `The Deriv API returned HTTP ${status}: ${cut}`;
}

/** An abort signal that fires after `timeoutMs`, or earlier when `signal` (if given) aborts. */
export function withTimeout(timeoutMs: number, signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal === undefined ? timeout : AbortSignal.any([timeout, signal]);
}

function isTimeout(error: unknown): boolean {
  return error instanceof Error && error.name === "TimeoutError";
}

function forbiddenMessage(scopes: string[]): string {
  if (scopes.length === 0) return REFUSED_403;
  const names = scopes.length === 1 ? scopes[0] : `${scopes.slice(0, -1).join(", ")} and ${scopes.at(-1)}`;
  const missing = `Your token is missing the ${names} ${scopes.length === 1 ? "scope" : "scopes"}.`;
  if (!scopes.every((scope) => SIGN_IN_SCOPES.includes(scope))) return missing;
  return `${missing} Run \`deriv auth login\` to sign in again.`;
}

/** Splits a space-separated scope list, keeping each scope-shaped name that doesn't hold a token or sit inside one. */
export function usableScopes(value: string, secrets: readonly string[]): string[] {
  return value
    .split(" ")
    .filter((scope) => scope !== "" && /^[\w.:-]+$/.test(scope) && !secrets.some((secret) => scope.includes(secret) || secret.includes(scope)));
}

/** Reads the RFC 6750 `scope` parameter, keeping each usable scope name. */
function missingScopes(header: string | null, secrets: readonly string[]): string[] {
  return usableScopes(/\bscope="([^"]*)"/.exec(header ?? "")?.[1] ?? "", secrets);
}
