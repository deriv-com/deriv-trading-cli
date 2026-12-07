import { CommanderError } from "commander";
import { ERROR_NAMES, ExitCode, type ErrorExitCode } from "./exit-codes.js";
import type { Io, OutputFormat, Writer } from "./output.js";

export class CliError extends Error {
  readonly code: string | undefined;
  readonly apiCode: string | undefined;
  /** A usage error's hint replaces the generic `deriv --help` line; an API error's is the line after it. JSON adds it as `hint`. */
  readonly hint: string | undefined;
  /** Written in `table` mode as the message alone, with no `Error: ` prefix: a cancelled real-money question. */
  readonly plain: boolean;

  constructor(
    readonly exitCode: ErrorExitCode,
    message: string,
    options: { code?: string; apiCode?: string; hint?: string; plain?: boolean } = {},
  ) {
    super(message);
    this.name = "CliError";
    this.code = options.code;
    this.apiCode = options.apiCode;
    this.hint = options.hint;
    this.plain = options.plain === true;
  }
}

/** A usage error (exit `2`), with an optional hint that replaces the generic `deriv --help` line in a table. */
export function usage(message: string, hint?: string): CliError {
  return new CliError(ExitCode.Usage, message, hint === undefined ? {} : { hint });
}

/** Writes any thrown value to stderr in the selected format and returns the exit code. */
export function reportError(error: unknown, format: OutputFormat, io: Io): number {
  if (error instanceof CommanderError) {
    if (error.code === "commander.helpDisplayed") return ExitCode.Success;
    if (error.code === "commander.help") return ExitCode.Usage;
  }

  const exitCode = toExitCode(error);
  const message = toMessage(error);
  const code = (error instanceof CliError && error.code) || ERROR_NAMES[exitCode];
  const apiCode = error instanceof CliError ? error.apiCode : undefined;
  const hint = error instanceof CliError && (exitCode === ExitCode.Usage || code === "api_error") ? error.hint : undefined;

  if (format === "table" && error instanceof CliError && error.plain) {
    io.stderr.write(`${message}\n`);
  } else if (format === "table") {
    const generic = code === "trade_refused" ? undefined : "Run `deriv --help` to see the commands and options.";
    const line = exitCode === ExitCode.Usage ? (hint ?? generic) : hint;
    const help = line === undefined ? "" : `${line}\n`;
    io.stderr.write(`Error: ${message}${apiCode ? ` (${apiCode})` : ""}\n${help}`);
  } else {
    io.stderr.write(`${JSON.stringify({ error: { code, message, exitCode, ...(apiCode && { apiCode }), ...(hint && { hint }) } })}\n`);
  }
  return exitCode;
}

/** Handles a stdout `error`: a closed reader (`EPIPE`) ends quietly with `0`; anything else is reported and exits `1`. */
export function reportStdoutError(error: NodeJS.ErrnoException, stderr: Writer): number {
  if (error.code === "EPIPE") return ExitCode.Success;
  stderr.write(`Error: ${error.message}\n`);
  return ExitCode.Unexpected;
}

function toExitCode(error: unknown): ErrorExitCode {
  if (error instanceof CliError) return error.exitCode;
  if (error instanceof CommanderError) return ExitCode.Usage;
  return ExitCode.Unexpected;
}

/** Fixed messages for the commander errors that repeat what the user typed, which may be a pasted token. */
const COMMANDER_MESSAGES: Record<string, string> = {
  "commander.unknownCommand": "Unknown command.",
  "commander.unknownOption": "Unknown option.",
  "commander.excessArguments": "Too many arguments.",
};

function toMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  if (!(error instanceof CommanderError)) return message;
  const fixed = COMMANDER_MESSAGES[error.code];
  if (fixed !== undefined) return fixed;
  if (error.code === "commander.invalidArgument") return invalidArgumentMessage(message);
  return message.replace(/^error: /, "");
}

/** Keeps the option's flags or the argument's name and the CLI's own hint, all written in code, and drops the value. */
function invalidArgumentMessage(message: string): string {
  const named =
    /^error: option '([^']+)' argument '[\s\S]*' is invalid\.(?: ([\s\S]*))?$/.exec(message) ??
    /^error: command-argument value '[\s\S]*' is invalid for argument '([^']+)'\.(?: ([\s\S]*))?$/.exec(message);
  if (named === null) return "Invalid value for an option or argument.";
  return `Invalid value for ${named[1]}.${named[2] ? ` ${named[2]}` : ""}`;
}
