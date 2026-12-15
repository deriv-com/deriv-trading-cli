#!/usr/bin/env node
import { createContext } from "./context.js";
import { reportStdoutError } from "./errors.js";
import { run } from "./program.js";

process.stdout.on("error", (error: NodeJS.ErrnoException) => process.exit(reportStdoutError(error, process.stderr)));

process.exitCode = await run(
  process.argv.slice(2),
  {
    stdout: process.stdout,
    stderr: process.stderr,
    isTTY: process.stdout.isTTY === true,
    columns: () => process.stdout.columns,
    rows: () => process.stdout.rows,
    styling: {
      stderrIsTTY: process.stderr.isTTY === true,
      env: { NO_COLOR: process.env.NO_COLOR, FORCE_COLOR: process.env.FORCE_COLOR },
    },
  },
  {
    ...createContext(
      { XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, APPDATA: process.env.APPDATA },
      process.platform,
      { stdin: process.stdin.isTTY === true, stderr: process.stderr.isTTY === true },
      Intl.DateTimeFormat().resolvedOptions().timeZone,
    ),
    onInterrupt: (handler) => {
      process.on("SIGINT", handler);
      return () => process.off("SIGINT", handler);
    },
  },
);
