import { spawn, type ChildProcess } from "node:child_process";
import { realpathSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));

/** The CLI the E2E suites run: the installed package's `deriv` that `E2E_CLI` names, links resolved, or else the repo's `dist/cli.js`. */
export function cliPath(env: NodeJS.ProcessEnv): string {
  if (!env.E2E_CLI) return join(REPO_ROOT, "dist", "cli.js");
  try {
    return realpathSync(env.E2E_CLI);
  } catch {
    return resolve(env.E2E_CLI);
  }
}

/** How messages name the CLI `cliPath` picks, never by its path. */
export const cliLabel = (env: NodeJS.ProcessEnv) => (env.E2E_CLI ? "the installed deriv" : "dist/cli.js");

export const CLI_PATH = cliPath(process.env);
/** The folder of the CLI the suites run, which holds its `build-env.js`. */
export const CLI_DIST = dirname(CLI_PATH);
/** The default time limit of one CLI run. */
export const CLI_TIMEOUT_MS = 45_000;
/** The command that runs the CLI the suites test: `node` with `CLI_PATH`. */
export const CLI_COMMAND: readonly string[] = [process.execPath, CLI_PATH];

/** The exit code (`null` when the run was killed for its time limit) and everything the CLI wrote. */
export interface CliResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

export interface RunOptions {
  configHome: string;
  timeoutMs?: number;
  /** The environment the CLI's is copied from; the default is this process's. */
  env?: NodeJS.ProcessEnv;
  /** The program and leading arguments that run the CLI; the default is `CLI_COMMAND`. */
  command?: readonly string[];
}

/**
 * A copy of `base` whose `XDG_CONFIG_HOME` and `APPDATA` (the CLI's config base on Windows) are `configHome`, without the test
 * account's credentials and user agent, which the CLI never needs.
 */
export function cliEnv(base: NodeJS.ProcessEnv, configHome: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base, XDG_CONFIG_HOME: configHome, APPDATA: configHome };
  delete env.E2E_EMAIL;
  delete env.E2E_PASSWORD;
  delete env.E2E_USER_AGENT;
  delete env.FORCE_COLOR;
  delete env.NO_COLOR;
  return env;
}

/** Runs `fn` with a new temporary config folder and removes the folder afterwards. */
export async function withConfigHome<T>(fn: (configHome: string) => Promise<T>): Promise<T> {
  const configHome = await mkdtemp(join(tmpdir(), "deriv-e2e-"));
  try {
    return await fn(configHome);
  } finally {
    await rm(configHome, { recursive: true, force: true });
  }
}

/** The program, its arguments and the spawn options that run the CLI with `args`. */
function invocation(args: string[], options: RunOptions) {
  const [file = process.execPath, ...leading] = options.command ?? CLI_COMMAND;
  return { file, argv: [...leading, ...args], spawnOptions: { cwd: REPO_ROOT, env: cliEnv(options.env ?? process.env, options.configHome) } };
}

function start(args: string[], options: RunOptions) {
  const { file, argv, spawnOptions } = invocation(args, options);
  return spawn(file, argv, { ...spawnOptions, stdio: ["ignore", "pipe", "pipe"] });
}

/** Resolves `child`'s exit code once it closes, or `null` when it couldn't start or after killing it at `timeoutMs`. */
export function exitOf(child: ChildProcess, timeoutMs = CLI_TIMEOUT_MS): Promise<number | null> {
  const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
  return new Promise((resolve) => {
    const settle = (code: number | null) => {
      clearTimeout(timer);
      resolve(code);
    };
    child.on("error", () => settle(null));
    child.on("close", settle);
  });
}

/** A started CLI run and its exit code (`null` when killed for its time limit). */
export interface StartedCli {
  child: ChildProcess;
  exited: Promise<number | null>;
}

/** Starts the CLI (`options.command`, `CLI_COMMAND` by default) with `args` and its output dropped and returns before it exits. */
export function startCli(args: string[], options: RunOptions): StartedCli {
  const { file, argv, spawnOptions } = invocation(args, options);
  const child = spawn(file, argv, { ...spawnOptions, stdio: "ignore" });
  return { child, exited: exitOf(child, options.timeoutMs) };
}

/** Runs the CLI (`options.command`, `CLI_COMMAND` by default) with `args` to completion and resolves its exit code (`null` when it couldn't start) and output, which it never writes anywhere. */
export async function runCli(args: string[], options: RunOptions): Promise<CliResult> {
  let child: ReturnType<typeof start>;
  try {
    child = start(args, options);
  } catch {
    return { code: null, stdout: "", stderr: "" };
  }
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
  const code = await exitOf(child, options.timeoutMs);
  return { code, stdout, stderr };
}

export interface StreamOptions extends RunOptions {
  lines: number;
}

/** Reads `lines` stdout lines from a streaming command, then sends `SIGINT` and resolves those lines and the exit code. */
export function streamCli(args: string[], options: StreamOptions): Promise<{ lines: string[]; code: number | null }> {
  const child = start(args, options);
  let buffer = "";
  const lines: string[] = [];
  let interrupted = false;
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    buffer += chunk;
    let index: number;
    while ((index = buffer.indexOf("\n")) >= 0) {
      if (lines.length < options.lines) lines.push(buffer.slice(0, index));
      buffer = buffer.slice(index + 1);
    }
    if (lines.length >= options.lines && !interrupted) {
      interrupted = true;
      child.kill("SIGINT");
    }
  });
  child.stderr.resume();
  return exitOf(child, options.timeoutMs).then((code) => ({ lines, code }));
}
