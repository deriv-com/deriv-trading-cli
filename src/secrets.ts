import type { AuthContext } from "./context.js";
import { CliError } from "./errors.js";
import { ExitCode, type ErrorExitCode } from "./exit-codes.js";
import { REFUSED_401, REFUSED_403 } from "./gateway.js";
import type { Io, Writer } from "./output.js";
import type { Prompts } from "./prompts.js";
import { isPlainObject } from "./objects.js";
import { holdsSecret } from "./public-api.js";

const SECRET_MESSAGE = "The Deriv API sent a reply that holds a secret, so the CLI won't print it.";

/** The error for output that holds the token, the one-time URL or its `otp`; a `3` or `4` exit adds the refused status. */
export class SecretOutputError extends CliError {
  constructor(exitCode: ErrorExitCode = ExitCode.Unexpected) {
    const refused = exitCode === ExitCode.Unauthorized ? REFUSED_401 : exitCode === ExitCode.Forbidden ? REFUSED_403 : undefined;
    super(exitCode, refused === undefined ? SECRET_MESSAGE : `${SECRET_MESSAGE} ${refused}`);
  }
}

const active = new WeakMap<AuthContext, Set<string>>();
const checks = new WeakMap<Writer, (text: string) => void>();

/** Adds `secrets` to the secrets the guarded run of `auth` keeps out of its output; does nothing for an `auth` outside a guarded run. */
export function registerSecrets(auth: AuthContext, secrets: readonly string[]): void {
  const known = active.get(auth);
  if (known === undefined) return;
  for (const secret of secrets) if (secret !== "") known.add(secret);
}

/** Throws a `SecretOutputError` when `text` holds a secret of the run that `writer` belongs to; does nothing for any other writer. */
export function checkWriter(writer: Writer, text: string): void {
  checks.get(writer)?.(text);
}

/** Whether `text`, or any string key or value of the JSON or NDJSON in it, holds a secret raw, JSON-escaped, `\\uXXXX`-escaped or percent-decoded. */
export function hasOutputSecret(text: string, secrets: readonly string[]): boolean {
  if (holdsSecret(text, secrets)) return true;
  if (!text.includes("{") && !text.includes("[")) return false;
  return jsonDocuments(text).some((document) => valueHolds(document, secrets));
}

function jsonDocuments(text: string): unknown[] {
  try {
    return [JSON.parse(text)];
  } catch {
    return text.split("\n").flatMap((line) => {
      try {
        return [JSON.parse(line)];
      } catch {
        return [];
      }
    });
  }
}

function valueHolds(value: unknown, secrets: readonly string[]): boolean {
  if (typeof value === "string") return hasOutputSecret(value, secrets);
  if (Array.isArray(value)) return value.some((item) => valueHolds(item, secrets));
  if (isPlainObject(value)) {
    return Object.entries(value).some(([key, item]) => hasOutputSecret(key, secrets) || valueHolds(item, secrets));
  }
  return false;
}

/** Runs `write` for an action the Deriv API accepted; when the output holds a secret, writes `note` to `stderr` instead of failing. */
export function afterDone(write: () => void, note: string, stderr: Writer): void {
  try {
    write();
  } catch (error) {
    if (!(error instanceof SecretOutputError)) throw error;
    stderr.write(note);
  }
}

/** Wraps `io`'s writers and `auth`'s prompts so each write or question is checked against the run's secrets before anything is written. */
export function withSecretGuard(io: Io, auth: AuthContext): { guardedIo: Io; guardedAuth: AuthContext } {
  const secrets = new Set<string>();
  // The set only grows, so its size tells when the list must be rebuilt.
  let list: string[] = [];
  const check = (text: string) => {
    if (secrets.size === 0) return;
    if (list.length !== secrets.size) list = [...secrets];
    if (hasOutputSecret(text, list)) throw new SecretOutputError();
  };
  const guard = (writer: Writer): Writer => {
    const guarded: Writer = {
      write: (text) => {
        check(text);
        return writer.write(text);
      },
      ...(writer.style && { style: writer.style }),
    };
    checks.set(guarded, check);
    return guarded;
  };
  const guardedAuth: AuthContext = { ...auth, prompts: guardPrompts(auth.prompts, check) };
  active.set(guardedAuth, secrets);
  return { guardedIo: { ...io, stdout: guard(io.stdout), stderr: guard(io.stderr) }, guardedAuth };
}

function guardPrompts(prompts: Prompts, check: (text: string) => void): Prompts {
  return {
    confirmTrade: async (message, signal) => {
      check(message);
      return prompts.confirmTrade(message, signal);
    },
    confirmTradeLive: async (card, signal) => {
      check(card.lines.join("\n"));
      const inner = new AbortController();
      const stop = () => inner.abort(signal.reason);
      if (signal.aborted) stop();
      else signal.addEventListener("abort", stop, { once: true });
      let leak: (error: unknown) => void = () => {};
      const leaked = new Promise<never>((_resolve, reject) => (leak = reject));
      leaked.catch(() => {});
      const watched = new Proxy(card, {
        get: (target, property) => {
          if (property !== "onChange") {
            const value: unknown = Reflect.get(target, property);
            return typeof value === "function" ? value.bind(target) : value;
          }
          return (listener: (lines: readonly string[]) => void) =>
            target.onChange((lines) => {
              try {
                check(lines.join("\n"));
              } catch (error) {
                leak(error);
                inner.abort();
                return;
              }
              listener(lines);
            });
        },
      });
      try {
        return await Promise.race([prompts.confirmTradeLive(watched, inner.signal), leaked]);
      } finally {
        signal.removeEventListener("abort", stop);
      }
    },
  };
}
