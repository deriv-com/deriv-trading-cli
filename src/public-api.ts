import { API_HOST } from "./build-env.js";
import { CliError } from "./errors.js";
import { ExitCode } from "./exit-codes.js";
import { isPlainObject } from "./objects.js";
import type { Row } from "./output.js";
import { isRawNumber, parseReply, type JsonValue } from "./raw-json.js";
import { stripUnsafe } from "./unsafe-text.js";

export const PUBLIC_WS_PATH = "/trading/v1/options/ws/public";
export const PUBLIC_WS_URL = `wss://${API_HOST}${PUBLIC_WS_PATH}`;
const KEEPALIVE_MS = 20_000;
const CONNECTION_LIFETIME_MS = 3_600_000;

export interface ApiContext {
  publicWsUrl: string;
  /** The only origin an account session URL may have. */
  accountWsOrigin: string;
  timeoutMs: number;
  /** The folder holding `confirmed.json` and the pinned `deriv-api-v2/` copy. */
  schemasDir: URL;
  /** Registers a Ctrl+C handler while a stream runs; returns a function that removes it. */
  onInterrupt(handler: () => void): () => void;
}

export const defaultApiContext: ApiContext = {
  publicWsUrl: PUBLIC_WS_URL,
  accountWsOrigin: `wss://${API_HOST}`,
  timeoutMs: 15_000,
  schemasDir: new URL("../schemas/", import.meta.url),
  onInterrupt: () => () => {},
};

export type Reply = Row;
export type Payload = Record<string, JsonValue>;

/** Where to connect, default the public WebSocket, and the values an API error message must not show. */
export interface Target {
  url?: string;
  secrets?: readonly string[];
}

/** Opens one connection, sends `payload`, resolves with its reply and closes the connection. */
export async function request(context: ApiContext, payload: Payload, target: Target = {}): Promise<Reply> {
  const connection = connect(context, target);
  try {
    return await connection.request(payload);
  } finally {
    connection.close();
  }
}

/** Subscribes with `payload`, calls `onReply` for each reply, and resolves when the user interrupts or `onReply` returns true. */
export async function subscribe(
  context: ApiContext,
  payload: Payload,
  onReply: OnStreamReply,
  target: Target = {},
  options?: SubscribeOptions,
): Promise<void> {
  const connection = connect(context, target);
  try {
    await connection.subscribe(payload, onReply, options);
  } finally {
    connection.close();
  }
}

/** Handles one streamed reply; returning true ends the stream. */
export type OnStreamReply = (reply: Reply) => boolean | void;

/** How a stream stops: `signal` stops it, `firstReplyTimeoutMs` fails it when no reply arrives that long after the request is written, and `interruptible: false` leaves Ctrl+C to the caller. */
export interface SubscribeOptions {
  signal?: AbortSignal;
  firstReplyTimeoutMs?: number;
  interruptible?: boolean;
  reportExpiry?: boolean;
}

/** One WebSocket that carries several requests, each with its own `req_id`; `onSent` runs once a request is written. */
export interface Connection {
  request(payload: Payload, onSent?: () => void): Promise<Reply>;
  /** Streams until `onReply` returns true, Ctrl+C, or `signal` aborts. A stop sends `forget` only with a known ID on a usable socket. */
  subscribe(payload: Payload, onReply: OnStreamReply, options?: SubscribeOptions): Promise<void>;
  close(): void;
}

interface Pending {
  onReply(reply: Reply): void;
  fail(error: unknown): void;
  closedAfterOpen(): CliError;
  reportExpiry?: boolean;
}

/** Opens a WebSocket to `target`, queues requests until open and rejects new requests on shutdown. */
export function connect(
  context: ApiContext,
  { url = context.publicWsUrl, secrets = [] }: Target = {},
  onExpiry?: (error: ConnectionExpiredError) => void,
): Connection {
  const socket = new WebSocket(url);
  let state: "connecting" | "open" | "closed" = "connecting";
  let openedAt = 0;
  let nextId = 1;
  let keepalive: ReturnType<typeof setInterval> | undefined;
  let expiry: ConnectionExpiredError | undefined;
  const pending = new Map<string, Pending>();
  const queued: (() => void)[] = [];

  const shut = () => {
    clearTimeout(opening);
    clearInterval(keepalive);
    state = "closed";
    queued.length = 0;
    socket.onopen = socket.onmessage = socket.onerror = socket.onclose = null;
    socket.close();
  };
  const failAll = (error: (entry: Pending) => unknown) => {
    for (const entry of [...pending.values()]) entry.fail(error(entry));
  };
  const expire = () => {
    if (expiry !== undefined) return;
    expiry = new ConnectionExpiredError();
    clearInterval(keepalive);
    for (const entry of pending.values()) if (entry.reportExpiry) entry.fail(expiry);
    onExpiry?.(expiry);
  };
  const checkLifetime = () => {
    if (state === "open" && performance.now() - openedAt >= CONNECTION_LIFETIME_MS) expire();
  };
  const opening = setTimeout(() => {
    shut();
    failAll(() => new NotSentError(`Could not connect to the Deriv API at ${new URL(url).host} within ${seconds(context.timeoutMs)} seconds.`));
  }, context.timeoutMs);
  const isClosed = () => {
    const closing = state === "open" && socket.readyState !== WebSocket.OPEN;
    if (closing) checkLifetime();
    return expiry !== undefined || state === "closed" || closing;
  };
  const notSent = () => new NotSentError(expiry === undefined ? undefined : `${expiry.message} Nothing was traded.`);
  const send = (message: Payload, sent?: () => void) => {
    const go = () => {
      socket.send(JSON.stringify(message));
      sent?.();
    };
    if (state === "open") go();
    else queued.push(go);
  };

  socket.onopen = () => {
    clearTimeout(opening);
    openedAt = performance.now();
    state = "open";
    keepalive = setInterval(() => {
      if (socket.readyState === WebSocket.OPEN) socket.send('{"ping":1}');
    }, KEEPALIVE_MS).unref();
    for (const go of queued.splice(0)) go();
  };
  socket.onmessage = (event) => {
    let reply: Reply;
    try {
      reply = toReply(event.data);
    } catch (error) {
      shut();
      failAll(() => error);
      return;
    }
    if (isRow(reply.error) && reply.error.code === "ServerClosing") expire();
    const entry = pending.get(replyId(reply) ?? "");
    if (entry === undefined) return;
    const error = apiError(reply, secrets);
    if (error) entry.fail(error);
    else entry.onReply(reply);
  };
  const disconnected = () => {
    const opened = state === "open";
    shut();
    failAll((entry) => (opened ? entry.closedAfterOpen() : connectFailed(url)));
  };
  socket.onerror = () => {
    if (socket.readyState !== WebSocket.OPEN) checkLifetime();
    disconnected();
  };
  socket.onclose = () => {
    checkLifetime();
    disconnected();
  };

  return {
    request: (payload, onSent) =>
      new Promise<Reply>((resolve, reject) => {
        if (isClosed()) return reject(notSent());
        const id = nextId++;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const done = () => {
          pending.delete(String(id));
          clearTimeout(timer);
        };
        const entry: Pending = {
          onReply: (reply) => (done(), resolve(reply)),
          fail: (error) => (done(), reject(error)),
          closedAfterOpen: closedBeforeReply,
        };
        pending.set(String(id), entry);
        send({ ...payload, req_id: id }, () => {
          timer = setTimeout(() => entry.fail(noReply(context.timeoutMs)), context.timeoutMs);
          onSent?.();
        });
      }),
    subscribe: (payload, onReply, { signal, firstReplyTimeoutMs, interruptible = true, reportExpiry = false } = {}) =>
      new Promise<void>((resolve, reject) => {
        if (signal?.aborted) return resolve();
        if (isClosed()) return reject(reportExpiry && expiry !== undefined ? expiry : notSent());
        const id = nextId++;
        let subscriptionId: string | undefined;
        let firstReply: ReturnType<typeof setTimeout> | undefined;
        const done = () => {
          pending.delete(String(id));
          clearTimeout(firstReply);
          stopInterrupt();
          signal?.removeEventListener("abort", stop);
        };
        const entry: Pending = {
          onReply: (reply) => {
            clearTimeout(firstReply);
            const { subscription } = reply;
            if (subscriptionId === undefined && isRow(subscription) && typeof subscription.id === "string") {
              subscriptionId = subscription.id;
            }
            let ended: boolean | void;
            try {
              ended = onReply(reply);
            } catch (error) {
              entry.fail(error);
              return;
            }
            if (ended === true) {
              done();
              resolve();
            }
          },
          fail: (error) => (done(), reject(error)),
          closedAfterOpen: closedDuringStream,
          reportExpiry,
        };
        pending.set(String(id), entry);
        const stop = () => {
          if (subscriptionId !== undefined && socket.readyState === WebSocket.OPEN && state === "open" && expiry === undefined) {
            socket.send(JSON.stringify({ forget: subscriptionId, req_id: nextId++ }));
          }
          done();
          resolve();
        };
        const stopInterrupt = interruptible ? context.onInterrupt(stop) : () => {};
        signal?.addEventListener("abort", stop, { once: true });
        send(
          { ...payload, subscribe: 1, req_id: id },
          firstReplyTimeoutMs === undefined
            ? undefined
            : () => {
                if (pending.get(String(id)) === entry) firstReply = setTimeout(() => entry.fail(noReply(firstReplyTimeoutMs)), firstReplyTimeoutMs);
              },
        );
      }),
    close: () => {
      if (state === "closed") return;
      const opened = state === "open";
      shut();
      failAll((entry) => (opened ? entry.closedAfterOpen() : new NotSentError()));
      pending.clear();
    },
  };
}

function toReply(data: unknown): Reply {
  let reply: JsonValue;
  try {
    reply = parseReply(String(data));
  } catch {
    throw unreadableReply();
  }
  if (!isRow(reply)) throw unreadableReply();
  return reply;
}

function replyId(reply: Reply): string | undefined {
  const value = reply.req_id;
  return isRawNumber(value) ? value.rawJSON : undefined;
}

/** The message for an API error whose own message can't be shown. */
export const HIDDEN_API_ERROR = "The Deriv API returned an error.";

function apiError(reply: Reply, secrets: readonly string[]): CliError | undefined {
  const { error } = reply;
  if (!isRow(error)) return undefined;
  return apiErrorFrom(error.code, typeof error.message === "string" ? error.message : HIDDEN_API_ERROR, secrets);
}

/** The `api_error` for an API error's code and message, or undefined when the message isn't a string; a message holding a secret or showing nothing gets a fixed one, and a blank code is left out. */
export function apiErrorFrom(code: unknown, message: unknown, secrets: readonly string[]): CliError | undefined {
  if (typeof message !== "string") return undefined;
  const hidden = holdsSecret(message, secrets) || stripUnsafe(message).trim() === "";
  return new CliError(ExitCode.Unexpected, hidden ? HIDDEN_API_ERROR : message, {
    code: "api_error",
    ...(typeof code === "string" && stripUnsafe(code).trim() !== "" && { apiCode: code }),
  });
}

const MAX_UNESCAPE_PASSES = 4;

/** Whether `text`, with its JSON escapes decoded up to `MAX_UNESCAPE_PASSES` times and then its percent escapes decoded or not, holds any of `secrets` as it is or JSON-escaped; an empty secret is ignored, and text still changing after the last pass counts as holding one. Text that passes is also checked under percent and JSON-escape decoding in any order (`holdsUnderMixedEncoding`). */
export function holdsSecret(text: string, secrets: readonly string[]): boolean {
  const forms = secrets.flatMap((secret) => {
    if (secret === "") return [];
    const escaped = JSON.stringify(secret).slice(1, -1);
    return escaped === secret ? [secret] : [secret, escaped];
  });
  if (forms.length === 0) return false;
  const holds = (view: string) => forms.some((form) => view.includes(form));
  let view = text;
  for (let pass = 0; ; pass++) {
    if (holds(view)) return true;
    const decoded = decodePercent(view);
    if (decoded !== view && holds(decoded)) return true;
    const unescaped = decodeJsonEscapes(view);
    if (unescaped === view) return holdsUnderMixedEncoding(text, secrets);
    // Fail closed: text nested deeper than any real reply is treated as holding a secret.
    if (pass === MAX_UNESCAPE_PASSES) return true;
    view = unescaped;
  }
}

const MAX_SPELLINGS = 64;

/** Every spelling of `text` reachable in up to `2 * MAX_UNESCAPE_PASSES` single decoding steps, each a percent decode or a JSON-escape decode, in any order; `text` itself included, shallowest first and at most `MAX_SPELLINGS`. */
function decodedSpellings(text: string): Set<string> {
  const spellings = new Set([text]);
  let frontier = [text];
  for (let step = 0; step < 2 * MAX_UNESCAPE_PASSES && frontier.length > 0; step++) {
    const next: string[] = [];
    for (const view of frontier) {
      for (const decoded of [decodePercent(view), decodeJsonEscapes(view)]) {
        if (spellings.has(decoded)) continue;
        if (spellings.size >= MAX_SPELLINGS) return spellings;
        spellings.add(decoded);
        next.push(decoded);
      }
    }
    frontier = next;
  }
  return spellings;
}

let lastSecrets: { key: string; forms: string[]; encoded: boolean } | undefined;

/** Every spelling of `secrets` under the same decoding, raw or JSON-escaped, built once per list of secrets; `encoded` says whether a secret holds `%` or `\` itself. */
function secretForms(secrets: readonly string[]): { forms: string[]; encoded: boolean } {
  const key = secrets.join("\u0000");
  if (lastSecrets?.key === key) return lastSecrets;
  const forms = new Set<string>();
  for (const secret of secrets) {
    if (secret === "") continue;
    for (const spelling of decodedSpellings(secret)) {
      if (spelling === "") continue;
      forms.add(spelling).add(JSON.stringify(spelling).slice(1, -1));
    }
  }
  lastSecrets = { key, forms: [...forms], encoded: secrets.some((secret) => /[%\\]/.test(secret)) };
  return lastSecrets;
}

/** Whether any spelling of `text` under percent and JSON-escape decoding in any order holds a secret, with each secret decoded the same ways, raw or JSON-escaped; it only adds matches and never refuses text for its depth. */
function holdsUnderMixedEncoding(text: string, secrets: readonly string[]): boolean {
  const { forms, encoded } = secretForms(secrets);
  // Neither decoder changes text with no `%` or `\`, but a secret that holds them itself has decoded forms to look for.
  if (!encoded && !/[%\\]/.test(text)) return false;
  for (const view of decodedSpellings(text)) if (forms.some((form) => view.includes(form))) return true;
  return false;
}

const SESSION_URL_PATH = /\/trading\/v1\/options\/ws\/(?:demo|real)\/?\?(?:[^\s"#]*&)?otp=[^\s"#&]/i;

/** Whether `text`, under percent and JSON-escape decoding in any order, holds a Deriv one-time WebSocket session URL, registered or not. */
export function holdsSessionUrl(text: string): boolean {
  for (const view of decodedSpellings(text)) if (SESSION_URL_PATH.test(view)) return true;
  return false;
}

const JSON_ESCAPES: Record<string, string> = { '"': '"', "\\": "\\", "/": "/", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t" };

/** Decodes each JSON escape in `text` (`\uXXXX`, `\"`, `\\`, `\/`, `\b`, `\f`, `\n`, `\r`, `\t`), leaving any other backslash as it is. */
export function decodeJsonEscapes(text: string): string {
  return text.replace(/\\(?:u([0-9A-Fa-f]{4})|(["\\/bfnrt]))/g, (escape, hex: string | undefined, char: string | undefined) =>
    hex !== undefined ? String.fromCharCode(parseInt(hex, 16)) : (JSON_ESCAPES[char as string] ?? escape),
  );
}

/** Decodes each run of `%XX` escapes in `text`, leaving a stray `%` and bytes that aren't valid UTF-8 as they are. */
export function decodePercent(text: string): string {
  return text.replace(/(?:%[0-9A-Fa-f]{2})+/g, (run) => {
    try {
      return decodeURIComponent(run);
    } catch {
      return run.replace(/%([0-7][0-9A-Fa-f])/g, (_escape, hex: string) => String.fromCharCode(parseInt(hex, 16)));
    }
  });
}

/** The error for no reply from the Deriv API within `timeoutMs`. */
export function noReply(timeoutMs: number): CliError {
  return new CliError(ExitCode.Unexpected, `No reply from the Deriv API within ${seconds(timeoutMs)} seconds.`);
}

function seconds(ms: number): number {
  return ms / 1000;
}

/** Whether `value` is a record. */
export function isRow(value: JsonValue | undefined): value is Row {
  return isPlainObject(value);
}

/** Returns `value` as a record, or fails if the reply does not hold one there. */
export function toRow(value: JsonValue | undefined): Row {
  if (!isRow(value)) throw unreadableReply();
  return value;
}

/** Returns `value` as a list, or fails if the reply does not hold one there. */
export function toList(value: JsonValue | undefined): JsonValue[] {
  if (!Array.isArray(value)) throw unreadableReply();
  return value;
}

/** Returns `value` as a list of records, or fails if the reply does not hold one there. */
export function toRows(value: JsonValue | undefined): Row[] {
  return toList(value).map(toRow);
}

/** The error for a reply the CLI can't read. */
export function unreadableReply(): CliError {
  return new CliError(ExitCode.Unexpected, "The Deriv API sent a reply that the CLI can't read.");
}

function connectFailed(url: string): CliError {
  return new NotSentError(`Could not connect to the Deriv API at ${new URL(url).host}.`);
}

/** A request the CLI never sent, because the connection had already closed. */
export class NotSentError extends CliError {
  constructor(message = "The connection to the Deriv API closed. Nothing was traded.") {
    super(ExitCode.Unexpected, message);
  }
}

export class ConnectionExpiredError extends CliError {
  static readonly reason = "The Deriv API closes connections after 1 hour.";

  constructor() {
    super(ExitCode.Unexpected, `${ConnectionExpiredError.reason} Run the command again to keep following.`);
  }
}

function closedBeforeReply(): CliError {
  return new CliError(ExitCode.Unexpected, "The connection to the Deriv API closed before a reply arrived.");
}

function closedDuringStream(): CliError {
  return new CliError(ExitCode.Unexpected, "The connection to the Deriv API closed.");
}
