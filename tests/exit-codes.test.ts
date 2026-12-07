import { readFileSync } from "node:fs";
import { CommanderError } from "commander";
import { describe, expect, test } from "vitest";
import { CliError, reportError, reportStdoutError } from "../src/errors.js";
import { ERROR_NAMES, ExitCode } from "../src/exit-codes.js";
import type { Io } from "../src/output.js";
import { TradeRefusal } from "../src/trade-safety.js";

function fakeIo(): Io & { out: () => string; err: () => string } {
  let out = "";
  let err = "";
  return {
    stdout: { write: (text: string) => (out += text) },
    stderr: { write: (text: string) => (err += text) },
    isTTY: false,
    out: () => out,
    err: () => err,
  };
}

describe("exit codes", () => {
  test("[CLX-001] defines the stable exit code table and error names", () => {
    expect(ExitCode).toEqual({
      Success: 0,
      Unexpected: 1,
      Usage: 2,
      Unauthorized: 3,
      Forbidden: 4,
    });
    expect(ERROR_NAMES).toEqual({
      1: "unexpected_error",
      2: "usage_error",
      3: "unauthorized",
      4: "forbidden",
    });
  });

  test("[CLX-001] maps 401 and 403 CLI errors to exit codes 3 and 4", () => {
    for (const [exitCode, code] of [
      [ExitCode.Unauthorized, "unauthorized"],
      [ExitCode.Forbidden, "forbidden"],
    ] as const) {
      const io = fakeIo();
      expect(reportError(new CliError(exitCode, "Denied."), "json", io)).toBe(exitCode);
      expect(JSON.parse(io.err()).error.code).toBe(code);
      expect(io.out()).toBe("");
    }
  });

  test("[CLX-001] reports an unexpected error with exit code 1 and no stack trace", () => {
    const io = fakeIo();
    expect(reportError(new Error("Something broke."), "table", io)).toBe(1);
    expect(io.err()).toBe("Error: Something broke.\n");
    expect(io.err()).not.toContain("    at ");
    expect(io.out()).toBe("");
  });

  test("[CLX-001] reports a stdout write error other than a closed reader with exit code 1", () => {
    const io = fakeIo();
    const error = Object.assign(new Error("write EIO"), { code: "EIO" });
    expect(reportStdoutError(error, io.stderr)).toBe(1);
    expect(io.err()).toBe("Error: write EIO\n");
  });

  test("[CLE-005] reports nothing and exit code 0 when the reader closes stdout", () => {
    const io = fakeIo();
    const error = Object.assign(new Error("write EPIPE"), { code: "EPIPE" });
    expect(reportStdoutError(error, io.stderr)).toBe(0);
    expect(io.err()).toBe("");
  });
});

test("[CLX-002] the README exit code table matches the source", () => {
  const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
  const documented = [...readme.matchAll(/^\| `?(\d+)`? \|/gm)].map((match) => Number(match[1]));
  expect(documented).toEqual(Object.values(ExitCode));
});

describe("error output", () => {
  test("[CLX-003] writes a text error that starts with Error:", () => {
    const io = fakeIo();
    reportError(new CliError(ExitCode.Unauthorized, "Sign in again."), "table", io);
    expect(io.err()).toBe("Error: Sign in again.\n");
  });

  test("[CLX-003] adds a pointer to deriv --help for a usage error", () => {
    const io = fakeIo();
    const error = new CommanderError(1, "commander.unknownOption", "error: unknown option '--nope'");
    expect(reportError(error, "table", io)).toBe(2);
    const lines = io.err().trimEnd().split("\n");
    expect(lines[0]).toBe("Error: Unknown option.");
    expect(lines[1]).toContain("deriv --help");
    expect(io.out()).toBe("");
  });

  test("[CLX-003] writes one line of JSON in json and ndjson modes", () => {
    for (const format of ["json", "ndjson"] as const) {
      const io = fakeIo();
      const error = new CommanderError(1, "commander.unknownCommand", "error: unknown command 'nope'");
      expect(reportError(error, format, io)).toBe(2);
      expect(io.err().endsWith("\n")).toBe(true);
      expect(io.err().trimEnd().split("\n")).toHaveLength(1);
      expect(JSON.parse(io.err())).toEqual({
        error: { code: "usage_error", message: "Unknown command.", exitCode: 2 },
      });
    }
  });

  test("[CLX-003] writes nothing more for help that commander already printed", () => {
    const shown = fakeIo();
    expect(reportError(new CommanderError(0, "commander.helpDisplayed", "(outputHelp)"), "json", shown)).toBe(0);
    const onError = fakeIo();
    expect(reportError(new CommanderError(1, "commander.help", "(outputHelp)"), "json", onError)).toBe(2);
    expect(shown.err() + onError.err()).toBe("");
  });

  test("[CLX-003] writes a cancelled question as its message alone in table mode and as the error object in json", () => {
    const cancelled = new CliError(ExitCode.Unexpected, "Cancelled. Nothing was traded.", { plain: true });
    const table = fakeIo();
    expect(reportError(cancelled, "table", table)).toBe(1);
    expect(table.err()).toBe("Cancelled. Nothing was traded.\n");
    for (const format of ["json", "ndjson"] as const) {
      const io = fakeIo();
      expect(reportError(cancelled, format, io)).toBe(1);
      expect(io.err()).toBe('{"error":{"code":"unexpected_error","message":"Cancelled. Nothing was traded.","exitCode":1}}\n');
    }
  });
});

describe("API error output", () => {
  const apiError = () => new CliError(ExitCode.Unexpected, "Symbol R_999 invalid.", { code: "api_error", apiCode: "InvalidSymbol" });

  test("[PAPI-003] writes the API's message and code as text", () => {
    const io = fakeIo();
    expect(reportError(apiError(), "table", io)).toBe(1);
    expect(io.err()).toBe("Error: Symbol R_999 invalid. (InvalidSymbol)\n");
    expect(io.out()).toBe("");
  });

  test("[PAPI-003] writes one api_error JSON line with apiCode in json and ndjson", () => {
    for (const format of ["json", "ndjson"] as const) {
      const io = fakeIo();
      expect(reportError(apiError(), format, io)).toBe(1);
      expect(io.err()).toBe('{"error":{"code":"api_error","message":"Symbol R_999 invalid.","exitCode":1,"apiCode":"InvalidSymbol"}}\n');
    }
  });

  test("[CLX-003] uses the api_error code and adds apiCode last for an API error", () => {
    const io = fakeIo();
    reportError(apiError(), "json", io);
    const { error } = JSON.parse(io.err()) as { error: Record<string, unknown> };
    expect(error.code).toBe("api_error");
    expect(Object.keys(error)).toEqual(["code", "message", "exitCode", "apiCode"]);
  });

  test("[CLX-003] keeps the plain error shape with no apiCode for other errors", () => {
    const io = fakeIo();
    reportError(new CliError(ExitCode.Unexpected, "Something broke."), "json", io);
    expect(io.err()).toBe('{"error":{"code":"unexpected_error","message":"Something broke.","exitCode":1}}\n');
  });

  const hint = "Run `deriv market contracts <symbol>` to see the contract types and options for a symbol.";
  const hintedError = () => new CliError(ExitCode.Unexpected, "Invalid barrier.", { code: "api_error", apiCode: "ContractBuyValidationError", hint });

  test("[CLX-003] API error with a hint: writes the hint as the line after the error in table", () => {
    const io = fakeIo();
    expect(reportError(hintedError(), "table", io)).toBe(1);
    expect(io.err()).toBe(`Error: Invalid barrier. (ContractBuyValidationError)\n${hint}\n`);
    expect(io.out()).toBe("");
  });

  test("[CLX-003] API error with a hint: adds hint after apiCode in json and ndjson", () => {
    for (const format of ["json", "ndjson"] as const) {
      const io = fakeIo();
      expect(reportError(hintedError(), format, io)).toBe(1);
      const { error } = JSON.parse(io.err()) as { error: Record<string, unknown> };
      expect(Object.keys(error)).toEqual(["code", "message", "exitCode", "apiCode", "hint"]);
      expect(error).toEqual({ code: "api_error", message: "Invalid barrier.", exitCode: 1, apiCode: "ContractBuyValidationError", hint });
    }
  });

  test("[CLX-003] API error with no hint adds no line", () => {
    const io = fakeIo();
    reportError(apiError(), "table", io);
    expect(io.err()).toBe("Error: Symbol R_999 invalid. (InvalidSymbol)\n");
    expect(io.err()).not.toContain("deriv --help");
  });
});

describe("refused trade output", () => {
  const refusal = () => new TradeRefusal("Real-money trading is turned off for ROT90000002, so nothing was traded.", "real-money trading is off");

  test("[CLX-003] Refused trade: trade_refused with exit 2 and no apiCode in json", () => {
    const io = fakeIo();
    expect(reportError(refusal(), "json", io)).toBe(2);
    const { error } = JSON.parse(io.err()) as { error: Record<string, unknown> };
    expect(error).toMatchObject({ code: "trade_refused", exitCode: 2 });
    expect(Object.keys(error)).toEqual(["code", "message", "exitCode"]);
    expect(io.out()).toBe("");
  });

  test("[CLX-003] a refused trade in table output starts with Error: and has no deriv --help line", () => {
    const io = fakeIo();
    expect(reportError(refusal(), "table", io)).toBe(2);
    expect(io.err()).toMatch(/^Error: Real-money trading is turned off/);
    expect(io.err().endsWith("Run `deriv config list` to see all your settings.\n")).toBe(true);
    expect(io.err()).not.toContain("deriv --help");
  });
});
