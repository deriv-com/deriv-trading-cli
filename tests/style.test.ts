import { describe, expect, test } from "vitest";
import { paint, resolveStyle, styleIo, successLine, valueCell } from "../src/style.js";
import type { Io } from "../src/output.js";

type Env = { NO_COLOR?: string; FORCE_COLOR?: string };

function decide(argv: string[], options: { out?: boolean; err?: boolean; env?: Env; format?: "table" | "json" | "ndjson" } = {}) {
  return resolveStyle(
    argv,
    { isTTY: options.out ?? true, styling: { stderrIsTTY: options.err ?? true, env: options.env ?? {} } },
    options.format ?? "table",
  );
}

describe("color decision", () => {
  test("[CLS-001] a terminal gets color and a non-terminal does not", () => {
    expect(decide([]).stdout.color).toBe(true);
    expect(decide([]).stderr.color).toBe(true);
    expect(decide([], { out: false, err: false }).stdout.color).toBe(false);
    expect(decide([], { out: false, err: false }).stderr.color).toBe(false);
  });

  test("[CLS-001] stdout and stderr are decided independently", () => {
    expect(decide([], { out: false, err: true })).toEqual({ stdout: { color: false, bordered: false }, stderr: { color: true, bordered: false } });
    expect(decide([], { out: true, err: false }).stderr.color).toBe(false);
    expect(decide([], { out: true, err: false }).stdout.color).toBe(true);
  });

  test("[CLS-001] a non-empty NO_COLOR turns color off and an empty one is ignored", () => {
    expect(decide([], { env: { NO_COLOR: "1" } }).stdout.color).toBe(false);
    expect(decide([], { env: { NO_COLOR: "1" } }).stderr.color).toBe(false);
    expect(decide([], { env: { NO_COLOR: "" } }).stdout.color).toBe(true);
  });

  test("[CLS-001] --no-color beats FORCE_COLOR and NO_COLOR order holds", () => {
    expect(decide(["--no-color"], { env: { FORCE_COLOR: "1" } }).stdout.color).toBe(false);
    expect(decide(["balance", "--no-color"], { env: { FORCE_COLOR: "1" } }).stderr.color).toBe(false);
    expect(decide(["--", "--no-color"]).stdout.color).toBe(true);
    expect(decide([], { env: { NO_COLOR: "1", FORCE_COLOR: "1" } }).stdout.color).toBe(false);
  });

  test("[CLS-001] FORCE_COLOR turns color on without a terminal, and 0, false or empty do not", () => {
    expect(decide([], { out: false, err: false, env: { FORCE_COLOR: "1" } }).stdout.color).toBe(true);
    expect(decide([], { out: false, err: false, env: { FORCE_COLOR: "true" } }).stderr.color).toBe(true);
    expect(decide([], { env: { FORCE_COLOR: "0" } }).stdout.color).toBe(false);
    expect(decide([], { env: { FORCE_COLOR: "false" } }).stderr.color).toBe(false);
    expect(decide([], { out: false, env: { FORCE_COLOR: "" } }).stdout.color).toBe(false);
  });

  test("[CLS-001] json and ndjson never use color", () => {
    for (const format of ["json", "ndjson"] as const) {
      expect(decide([], { format, env: { FORCE_COLOR: "1" } })).toEqual({
        stdout: { color: false, bordered: false },
        stderr: { color: false, bordered: false },
      });
    }
  });

  test("[CLS-001] an io with no styling is plain", () => {
    expect(resolveStyle([], { isTTY: true }, "table")).toEqual({
      stdout: { color: false, bordered: false },
      stderr: { color: false, bordered: false },
    });
  });

  test("[CLS-003] only a table on a terminal stdout is bordered, whatever the color", () => {
    expect(decide([]).stdout.bordered).toBe(true);
    expect(decide(["--no-color"], { env: { NO_COLOR: "1" } }).stdout.bordered).toBe(true);
    expect(decide([], { out: false, env: { FORCE_COLOR: "1" } }).stdout.bordered).toBe(false);
    expect(decide([]).stderr.bordered).toBe(false);
  });

  test("[CLS-001] FORCE_COLOR=1 on a piped stream still styles with validateStream false", () => {
    expect(paint("x", "green", { color: true })).toBe("\x1b[32mx\x1b[39m");
    expect(paint("x", "green", { color: false })).toBe("x");
    expect(paint("x", "green", undefined)).toBe("x");
    expect(paint("", "green", { color: true })).toBe("");
  });

  test("[CLS-009] a success line is green only when the writer has color", () => {
    expect(successLine("✓ done", { write: () => {}, style: { color: true, bordered: true } })).toBe("\x1b[32m✓ done\x1b[39m");
    expect(successLine("✓ done", { write: () => {}, style: { color: false, bordered: true } })).toBe("✓ done");
    expect(successLine("✓ done", { write: () => {} })).toBe("✓ done");
  });
});

describe("cell rules", () => {
  const color = { color: true, bordered: true };

  test("[CLS-005] profit shows its sign, percent and color from the text", () => {
    expect(valueCell("profit", "12.50", false, color)).toEqual({ text: "+12.50", styled: "\x1b[32m+12.50\x1b[39m" });
    expect(valueCell("profit_percentage", "-3.20", false, color)).toEqual({ text: "-3.20%", styled: "\x1b[31m-3.20%\x1b[39m" });
    expect(valueCell("profit", "0.00", false, color)).toEqual({ text: "0.00", styled: "0.00" });
    expect(valueCell("profit_percentage", "0.00", false, color)).toEqual({ text: "0.00%", styled: "0.00%" });
    expect(valueCell("profit", "-0.00", false, color)).toEqual({ text: "-0.00", styled: "-0.00" });
    expect(valueCell("profit", "0.10000000000000000001", false, color).text).toBe("+0.10000000000000000001");
    expect(valueCell("profit", "", false, color)).toEqual({ text: "", styled: "" });
    expect(valueCell("profit", "n/a", false, color)).toEqual({ text: "n/a", styled: "n/a" });
  });

  test("[CLS-005] marks are left out when the table is not bordered", () => {
    expect(valueCell("profit", "12.50", false, { color: true, bordered: false })).toEqual({ text: "12.50", styled: "\x1b[32m12.50\x1b[39m" });
    expect(valueCell("profit_percentage", "1", false, { color: false, bordered: false })).toEqual({ text: "1", styled: "1" });
  });

  test("[CLS-006] direction and flags are green or red, and anything else is plain", () => {
    expect(valueCell("contract_type", "call", false, color).styled).toBe("\x1b[32mcall\x1b[39m");
    expect(valueCell("direction", "DOWN", false, color).styled).toBe("\x1b[31mDOWN\x1b[39m");
    expect(valueCell("contract_type", "MULTUP", false, color).styled).toBe("\x1b[32mMULTUP\x1b[39m");
    expect(valueCell("contract_type", "MULTDOWN", false, color).styled).toBe("\x1b[31mMULTDOWN\x1b[39m");
    expect(valueCell("contract_type", "ACCU", false, color).styled).toBe("ACCU");
    expect(valueCell("exchange_is_open", "1", false, color).styled).toBe("\x1b[32m1\x1b[39m");
    expect(valueCell("is_valid_to_sell", "false", false, color).styled).toBe("\x1b[31mfalse\x1b[39m");
    expect(valueCell("real_trading", "", false, color).styled).toBe("");
    expect(valueCell("in_use", "maybe", false, color).styled).toBe("maybe");
  });

  test("[CLS-007] a demo account_id gets a yellow label in a bordered table only", () => {
    expect(valueCell("account_id", "DOT90000001", true, color)).toEqual({ text: "[DEMO] DOT90000001", styled: "\x1b[33m[DEMO]\x1b[39m DOT90000001" });
    expect(valueCell("account_id", "ROT90000002", false, color).text).toBe("ROT90000002");
    expect(valueCell("account_id", "DOT90000001", true, { color: true, bordered: false }).text).toBe("DOT90000001");
  });
});

describe("stderr prefixes", () => {
  function stderrOf(color: boolean) {
    let text = "";
    const io: Io = {
      stdout: { write: () => {} },
      stderr: { write: (chunk: string) => (text += chunk) },
      isTTY: true,
      styling: { stderrIsTTY: true, env: color ? {} : { NO_COLOR: "1" } },
    };
    return { io: styleIo(io, [], "table"), text: () => text };
  }

  test("[CLS-008] Error: and Warning: at the start of a line are bold colors", () => {
    const { io, text } = stderrOf(true);
    io.stderr.write("Error: failed\nhint Error: here\nWarning: careful\n");
    expect(text()).toBe("\x1b[1m\x1b[31mError:\x1b[39m\x1b[22m failed\nhint Error: here\n\x1b[1m\x1b[33mWarning:\x1b[39m\x1b[22m careful\n");
  });

  test("[CLS-008] a prefix in the middle of a line split across writes is left alone", () => {
    const { io, text } = stderrOf(true);
    io.stderr.write("so far ");
    io.stderr.write("Error: not a prefix\n");
    expect(text()).toBe("so far Error: not a prefix\n");
  });

  test("[CLS-008] stderr without color is written as it is", () => {
    const { io, text } = stderrOf(false);
    io.stderr.write("Error: failed\n");
    expect(text()).toBe("Error: failed\n");
  });
});
