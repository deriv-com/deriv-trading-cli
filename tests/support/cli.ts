import { mkdtempSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AuthContext, CliContext } from "../../src/context.js";
import { run } from "../../src/program.js";
import { memoryKeychain } from "./keychain.js";

export const TEST_CLIENT_ID = "test-client-id";
export const TEST_NOW = Date.parse("2026-11-03T12:00:00.000Z");

export interface CliOptions {
  isTTY?: boolean;
  columns?: number;
  rows?: number;
  /** Turns the style decision on, with these color variables; omitted, output is plain as before. */
  styling?: { env?: { NO_COLOR?: string; FORCE_COLOR?: string } };
  /** Whether stderr is a terminal, for the style decision; used only with `styling`. */
  isErrTTY?: boolean;
  accountWsOrigin?: string;
  timeoutMs?: number | undefined;
  /** The schema folder; the default is the repo's `schemas/`. */
  schemasDir?: URL;
  auth?: Partial<AuthContext>;
}

/** One write the command made, in the order the streams received them. */
export type StreamWrite = ["stdout" | "stderr", string];

export interface CliRun {
  done: Promise<number>;
  stdout(): string;
  stderr(): string;
  /** Every write to stdout and stderr, in order, so a test can see how the two interleave on a terminal. */
  writes(): StreamWrite[];
  /** The sign-in context the run uses. */
  auth: AuthContext;
  /** Calls every Ctrl+C handler the command has registered; fails if none is registered. */
  interrupt(): void;
  /** How many Ctrl+C handlers the command has registered now. */
  interruptHandlers(): number;
}

/** Resolves true when a server can listen on `host` at `port` (`0` for any), then stops it. */
export async function canListen(host: string, port = 0): Promise<boolean> {
  const server = createServer();
  const listening = await new Promise<boolean>((resolve) => {
    server.once("error", () => resolve(false));
    server.listen(port, host, () => resolve(true));
  });
  if (listening) await new Promise<void>((resolve) => server.close(() => resolve()));
  return listening;
}

/** Finds a port that nothing listens on, on 127.0.0.1. */
export async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  if (address === null || typeof address === "string") throw new Error("No free port.");
  return address.port;
}

/** Sign-in defaults for tests: offline URLs, a fresh config folder, an in-memory keychain, no terminal, and prompts and an opener that fail. */
export function testAuth(overrides: Partial<AuthContext> = {}): AuthContext {
  const authBaseUrl = overrides.authBaseUrl ?? "http://127.0.0.1:1";
  const noPrompt = async (): Promise<never> => {
    throw new Error("No prompt in tests.");
  };
  return {
    environment: "staging",
    apiBaseUrl: "http://127.0.0.1:1",
    authBaseUrl,
    issuer: authBaseUrl,
    clientId: TEST_CLIENT_ID,
    configDir: mkdtempSync(join(tmpdir(), "deriv-config-")),
    keychain: memoryKeychain(),
    openBrowser: async () => {
      throw new Error("No browser in tests.");
    },
    readStdin: async () => "",
    terminal: { stdin: false, stderr: false },
    prompts: { confirmTrade: noPrompt, confirmTradeLive: noPrompt },
    loginTimeoutMs: 2_000,
    now: () => TEST_NOW,
    timeZone: "UTC",
    ...overrides,
  };
}

/** Starts the CLI in-process against `publicWsUrl`; `done` resolves with the exit code. */
export function startCli(argv: string[], publicWsUrl: string, options: CliOptions = {}): CliRun {
  let stdout = "";
  let stderr = "";
  const writes: StreamWrite[] = [];
  const handlers = new Set<{ call: () => void }>();
  const auth = testAuth(options.auth);
  const context: CliContext = {
    publicWsUrl,
    accountWsOrigin: options.accountWsOrigin ?? "ws://127.0.0.1:1",
    timeoutMs: options.timeoutMs ?? 2_000,
    schemasDir: options.schemasDir ?? new URL("../../schemas/", import.meta.url),
    onInterrupt: (onInterrupt) => {
      const entry = { call: onInterrupt };
      handlers.add(entry);
      return () => handlers.delete(entry);
    },
    auth,
  };
  const done = run(
    argv,
    {
      stdout: {
        write: (text: string) => {
          writes.push(["stdout", text]);
          stdout += text;
        },
      },
      stderr: {
        write: (text: string) => {
          writes.push(["stderr", text]);
          stderr += text;
        },
      },
      isTTY: options.isTTY ?? false,
      columns: () => options.columns,
      rows: () => options.rows,
      ...(options.styling && { styling: { stderrIsTTY: options.isErrTTY ?? false, env: options.styling.env ?? {} } }),
    },
    context,
  );
  return {
    done,
    stdout: () => stdout,
    stderr: () => stderr,
    writes: () => [...writes],
    auth,
    interrupt: () => {
      if (handlers.size === 0) throw new Error("No interrupt handler is registered.");
      for (const entry of [...handlers]) entry.call();
    },
    interruptHandlers: () => handlers.size,
  };
}

/** Runs the CLI in-process to completion. */
export async function cli(argv: string[], publicWsUrl: string, options: CliOptions = {}) {
  const started = startCli(argv, publicWsUrl, options);
  const code = await started.done;
  return { code, stdout: started.stdout(), stderr: started.stderr() };
}
