import { ACCOUNTS_PATH, type Account } from "./accounts.js";
import type { CliContext } from "./context.js";
import type { FoundCredential } from "./credentials.js";
import { CliError } from "./errors.js";
import { ExitCode } from "./exit-codes.js";
import { adoptCredential, gatewayData, heldSecrets } from "./gateway.js";
import type { Writer } from "./output.js";
import {
  connect,
  holdsSecret,
  NotSentError,
  toRow,
  unreadableReply,
  type ApiContext,
  type Connection,
  type ConnectionExpiredError,
  type OnStreamReply,
  type Payload,
  type Reply,
  type SubscribeOptions,
  type Target,
} from "./public-api.js";
import { registerSecrets, SecretOutputError } from "./secrets.js";
import { ensureFreshCredential, isExpiringSoon, isRefreshable, refreshLeewayMs } from "./token-refresh.js";

/** An account session; it keeps the one-time URL to itself. */
export interface AccountSession {
  request(payload: Payload, onSent?: () => void): Promise<Reply>;
  subscribe(payload: Payload, onReply: OnStreamReply, options?: SubscribeOptions): Promise<void>;
  onExpiry(listener: (error: ConnectionExpiredError) => void): () => void;
  /** Whether `text` holds the token, the one-time URL or its `otp` value. */
  reveals(text: string): boolean;
  close(): void;
}

const REFRESH_RETRY_MS = 30_000;
const MIN_REFRESH_GAP_MS = 1_000;
const MAX_TIMER_MS = 0x7fffffff;

/** Gets a one-time session URL for `account` from the gateway and checks it before any connection. */
export async function openSession(context: CliContext, credential: FoundCredential, account: Account, stderr: Writer): Promise<AccountSession> {
  return (await open(context, credential, account, stderr)).session;
}

/** The session, and the list of values it must never show, which a token refresh adds to. */
async function open(
  context: CliContext,
  credential: FoundCredential,
  account: Account,
  stderr: Writer,
): Promise<{ session: AccountSession; secrets: string[] }> {
  const data = await gatewayData(context.auth, credential, {
    method: "POST",
    path: `${ACCOUNTS_PATH}/${encodeURIComponent(account.id)}/otp`,
    timeoutMs: context.timeoutMs,
    stderr,
  });
  const { url: text } = toRow(data);
  if (typeof text !== "string" || !URL.canParse(text)) throw unreadableReply();
  const url = new URL(text);
  if (!checkSessionUrl(url, context.accountWsOrigin, account.type)) {
    throw new CliError(ExitCode.Unexpected, "The Deriv API sent a session address the CLI won't connect to.");
  }
  const secrets = [url.searchParams.get("otp") ?? "", url.search.slice("?otp=".length), url.href, text, ...heldSecrets(credential)];
  const unique = [...new Set(secrets)].filter((secret) => secret !== "");
  const target: Target = { url: url.href, secrets: unique };
  registerSecrets(context.auth, unique);
  let connection: Connection | undefined;
  let expiry: ConnectionExpiredError | undefined;
  const listeners = new Set<(error: ConnectionExpiredError) => void>();
  const expired = (error: ConnectionExpiredError) => {
    expiry = error;
    for (const listener of listeners) listener(error);
    listeners.clear();
  };
  const opened = () => (connection ??= connect(context, target, expired));
  const session: AccountSession = {
    request: (payload, onSent) => opened().request(payload, onSent),
    subscribe: (payload, onReply, options) => opened().subscribe(payload, onReply, options),
    onExpiry: (listener) => {
      if (expiry === undefined) listeners.add(listener);
      else listener(expiry);
      return () => void listeners.delete(listener);
    },
    reveals: (text) => holdsSecret(text, [...(target.secrets ?? []), ...heldSecrets(credential)]),
    close: () => {
      listeners.clear();
      connection?.close();
    },
  };
  return { session, secrets: target.secrets as string[] };
}

interface BackgroundRefresh {
  done: Promise<void>;
  controller: AbortController;
  /** Whether the refresh token has been sent; from then on the refresh is awaited, never aborted. */
  granted: boolean;
}

/** Refreshes `credential` before its access token expires while the session runs; a failure, or a refresh that rotates nothing, never ends the session. */
function keepFresh(context: CliContext, credential: FoundCredential, secrets: string[], stderr: Writer): { stop(): Promise<void> } {
  const { auth } = context;
  let timer: NodeJS.Timeout | undefined;
  let inFlight: BackgroundRefresh | undefined;
  let interrupted = false;
  let done = false;

  const expiring = () => isExpiringSoon(credential.expiresAt, auth.now(), credential.issuedAt);
  const adopt = (next: FoundCredential) => {
    adoptCredential(credential, next);
    secrets.push(...heldSecrets(credential).filter((secret) => !secrets.includes(secret)));
  };

  const schedule = (minimumMs: number, retryMs?: number) => {
    if (done || !isRefreshable(credential) || credential.expiresAt === null) return;
    const expires = Date.parse(credential.expiresAt);
    if (!Number.isFinite(expires)) return;
    const wait = retryMs ?? Math.max(minimumMs, expires - auth.now() - refreshLeewayMs(credential.expiresAt, credential.issuedAt));
    timer = setTimeout(fire, Math.min(MAX_TIMER_MS, wait));
    timer.unref();
  };

  const refresh = async (current: BackgroundRefresh) => {
    const stopListening = context.onInterrupt(() => {
      interrupted = true;
      if (!current.granted) current.controller.abort();
    });
    try {
      const before = credential.accessToken;
      const wasExpiring = expiring();
      adopt(
        await ensureFreshCredential(auth, credential, context.timeoutMs, {
          signal: current.controller.signal,
          stderr,
          onGrant: () => (current.granted = true),
          onStored: adopt,
        }),
      );
      // A refresh that rotated nothing, such as after a logout elsewhere, would only repeat every second.
      const rotatedNothing = expiring() || (wasExpiring && credential.accessToken === before);
      if (!rotatedNothing && !interrupted) schedule(MIN_REFRESH_GAP_MS);
    } catch (error) {
      const refused = error instanceof CliError && error.exitCode === ExitCode.Unauthorized;
      if (!refused && !interrupted) schedule(0, REFRESH_RETRY_MS);
    } finally {
      stopListening();
    }
  };

  function fire(): void {
    const current: BackgroundRefresh = { controller: new AbortController(), granted: false, done: Promise.resolve() };
    current.done = refresh(current).finally(() => {
      if (inFlight === current) inFlight = undefined;
    });
    inFlight = current;
  }

  schedule(0);
  return {
    stop: async () => {
      done = true;
      clearTimeout(timer);
      if (inFlight === undefined) return;
      if (!inFlight.granted) inFlight.controller.abort();
      await inFlight.done;
    },
  };
}

/** Opens `account`'s session, runs `run` on it, and closes its connection when `run` ends; a background token refresh warns on `stderr`. */
export async function withSession<T>(
  context: CliContext,
  credential: FoundCredential,
  account: Account,
  stderr: Writer,
  run: (session: AccountSession) => Promise<T>,
): Promise<T> {
  const { session, secrets } = await open(context, credential, account, stderr);
  const refresher = keepFresh(context, credential, secrets, stderr);
  try {
    return await run(session);
  } finally {
    await refresher.stop();
    session.close();
  }
}

/** The error for a reply that holds the token, the one-time URL or its `otp`. */
export function secretReply(): CliError {
  return new SecretOutputError();
}

/** How one money-moving request is worded when its outcome is unknown, and when it was never sent. */
export interface SendOnceOptions {
  /** Added to the error when the request may have reached the API but no answer came back. */
  unknownOutcome: string;
  /** The sentence that ends a request the connection never wrote, in place of "Nothing was traded.". */
  notSent?: string;
  /** Called once the request has been written to the socket. */
  onSent?: () => void;
}

export const NOTHING_TRADED = "Nothing was traded.";

/** Sends one money-moving request, wording an unknown outcome and a request that never went out for the command that sends it. */
export async function sendOnce(session: AccountSession, payload: Payload, { unknownOutcome, notSent, onSent }: SendOnceOptions): Promise<Reply> {
  try {
    return await session.request(payload, onSent);
  } catch (error) {
    if (error instanceof NotSentError) throw notSent === undefined ? error : new NotSentError(endingWith(error.message, notSent));
    if (error instanceof CliError && error.code !== "api_error") throw new CliError(ExitCode.Unexpected, `${error.message} ${unknownOutcome}`);
    throw error;
  }
}

/** Sends one money-moving request; Ctrl+C exits 1, saying nothing happened until the request is written and `outcome.unknown` after it. */
export async function sendInterruptible(
  context: Pick<ApiContext, "onInterrupt">,
  session: AccountSession,
  payload: Payload,
  outcome: { unknown: string; nothing: string },
): Promise<Reply> {
  let remove = () => {};
  let written = false;
  const interrupted = new Promise<never>((_resolve, reject) => {
    remove = context.onInterrupt(() =>
      reject(
        new CliError(
          ExitCode.Unexpected,
          written ? `Stopped waiting for the Deriv API's reply. ${outcome.unknown}` : `Cancelled. ${outcome.nothing}`,
        ),
      ),
    );
  });
  try {
    const sent = sendOnce(session, payload, { unknownOutcome: outcome.unknown, notSent: outcome.nothing, onSent: () => (written = true) });
    return await Promise.race([sent, interrupted]);
  } finally {
    remove();
  }
}

/** The connection's own message ending with `nothing`, in place of any "Nothing was traded." it already holds. */
function endingWith(message: string, nothing: string): string {
  return `${withoutNothingTraded(message)} ${nothing}`;
}

/** `error` with its message ending "Nothing was traded.", keeping its class, exit code, codes and hint; anything but a `CliError` is returned as it is. */
export function nothingTraded(error: unknown): unknown {
  if (!(error instanceof CliError)) return error;
  const message = endingWith(error.message, NOTHING_TRADED);
  if (error instanceof NotSentError) return new NotSentError(message);
  return new CliError(error.exitCode, message, {
    ...(error.code !== undefined && { code: error.code }),
    ...(error.apiCode !== undefined && { apiCode: error.apiCode }),
    ...(error.hint !== undefined && { hint: error.hint }),
  });
}

/** `message` without the "Nothing was traded." a connection's own message ends with, for a command that says what happened itself. */
export function withoutNothingTraded(message: string): string {
  return message.endsWith(NOTHING_TRADED) ? message.slice(0, -NOTHING_TRADED.length).trimEnd() : message;
}

/** Whether `url` has the build's account WebSocket origin, no user info or fragment, the path for the account type, and a query of exactly `otp=<non-empty value>`. */
export function checkSessionUrl(url: URL, origin: string, type: string): boolean {
  if (type !== "demo" && type !== "real") return false;
  if (url.username !== "" || url.password !== "") return false;
  // An empty fragment leaves `url.hash` empty, but WebSocket still refuses it.
  if (url.hash !== "" || url.href.endsWith("#")) return false;
  if (!/^\?otp=[^&#]+$/.test(url.search)) return false;
  const query = [...url.searchParams];
  if (query.length !== 1 || query[0]?.[0] !== "otp" || query[0][1] === "") return false;
  return url.origin === new URL(origin).origin && url.pathname === `/trading/v1/options/ws/${type}`;
}
