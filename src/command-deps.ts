import type { CliContext } from "./context.js";
import type { Io, OutputFormat } from "./output.js";

export interface CommandDeps {
  io: Io;
  format: OutputFormat;
  /** Whether `--output` was passed, not defaulted from the terminal. */
  explicit: boolean;
  context: CliContext;
}
