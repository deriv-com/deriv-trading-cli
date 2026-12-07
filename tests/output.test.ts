import { describe, expect, test, vi } from "vitest";
import { defaultFormat, resolveFormat, streamWriter, writeData, writeSummary, type Io, type OutputFormat, type Row } from "../src/output.js";
import { parseReply } from "../src/raw-json.js";
import { registerSecrets, SecretOutputError, withSecretGuard } from "../src/secrets.js";
import { testAuth } from "./support/cli.js";
import { FORMATS } from "./support/leaks.js";

function render(data: Row | Row[], format: OutputFormat): string {
  let text = "";
  writeData(data, format, { write: (chunk: string) => (text += chunk) });
  return text;
}

const records = [
  { symbol: "R_100", price: "1234.56" },
  { symbol: "R_10", price: "7.1" },
];

describe("format selection", () => {
  test("[CLO-002] defaults to table in a terminal and json when piped", () => {
    expect(defaultFormat(true)).toBe("table");
    expect(defaultFormat(false)).toBe("json");
  });

  test("[CLO-002] uses the last --output value before --", () => {
    expect(resolveFormat(["--output", "ndjson"], true)).toEqual({ format: "ndjson", explicit: true });
    expect(resolveFormat(["--output=json"], true)).toEqual({ format: "json", explicit: true });
    expect(resolveFormat(["--output", "json", "--output=ndjson"], true)).toEqual({ format: "ndjson", explicit: true });
    expect(resolveFormat(["--output", "ndjson", "--", "--output", "json"], true)).toEqual({
      format: "ndjson",
      explicit: true,
    });
    expect(resolveFormat(["--output", "table"], false)).toEqual({ format: "table", explicit: true });
  });

  test("[CLO-002] falls back to the default for a missing or invalid value", () => {
    expect(resolveFormat([], true)).toEqual({ format: "table", explicit: false });
    expect(resolveFormat([], false)).toEqual({ format: "json", explicit: false });
    expect(resolveFormat(["--output"], true)).toEqual({ format: "table", explicit: false });
    expect(resolveFormat(["--output", "xml"], false)).toEqual({ format: "json", explicit: false });
    expect(resolveFormat(["--output=xml"], true)).toEqual({ format: "table", explicit: false });
    expect(resolveFormat(["--", "--output", "json"], false)).toEqual({ format: "json", explicit: false });
  });
});

describe("formatters", () => {
  test("[CLO-003] renders a list as an aligned table with a header row", () => {
    const lines = render(records, "table").trimEnd().split("\n");
    expect(lines).toEqual(["symbol  price", "R_100   1234.56", "R_10    7.1"]);
    const priceColumn = lines[0]!.indexOf("price");
    for (const line of lines.slice(1)) {
      expect(line.indexOf(line.trim().split(/\s+/)[1]!)).toBe(priceColumn);
    }
  });

  test("[CLO-003] renders a single record as field and value rows", () => {
    expect(render({ balance: "10.00", currency: "USD", demo: true, note: null }, "table")).toBe(
      "balance   10.00\ncurrency  USD\ndemo      true\nnote\n",
    );
  });

  test.each([
    ["table", "", "No results.\n"],
    ["json", "[]\n", ""],
    ["ndjson", "", ""],
  ] as const)("[CLO-003] renders an empty list in %s", (format, stdout, stderr) => {
    const out = { write: vi.fn() };
    const err = { write: vi.fn() };
    writeData([], format, out, err);
    expect(out.write.mock.calls).toEqual(stdout === "" ? [] : [[stdout]]);
    expect(err.write.mock.calls).toEqual(stderr === "" ? [] : [[stderr]]);
  });

  test("[CLO-003] renders indented JSON that ends with a newline", () => {
    const text = render(records, "json");
    expect(text).toBe(`${JSON.stringify(records, null, 2)}\n`);
    expect(JSON.parse(text)).toEqual(records);
  });

  test("[CLO-003] renders NDJSON as one compact line per record", () => {
    const lines = render(records, "ndjson").trimEnd().split("\n");
    expect(lines).toHaveLength(2);
    expect(lines.map((line) => JSON.parse(line))).toEqual(records);
    expect(render(records[0]!, "ndjson")).toBe('{"symbol":"R_100","price":"1234.56"}\n');
  });
});

describe("money values", () => {
  test("[CLO-004] keeps a high-precision decimal string unchanged in every format", () => {
    const record = { balance: "10000.00000000000000000001", currency: "USD" };
    for (const format of ["table", "json", "ndjson"] as const) {
      expect(render(record, format)).toContain("10000.00000000000000000001");
    }
    expect(JSON.parse(render(record, "json")).balance).toBe("10000.00000000000000000001");
    expect(JSON.parse(render(record, "ndjson")).balance).toBe("10000.00000000000000000001");
  });

  test("[CLO-004] keeps the API's JSON number text in every format", () => {
    const record = parseReply('{"ask_price":10.00,"payout":10000.00000000000000000001}') as Row;
    for (const format of ["table", "json", "ndjson"] as const) {
      const out = render(record, format);
      expect(out).toContain("10.00");
      expect(out).toContain("10000.00000000000000000001");
    }
    for (const format of ["json", "ndjson"] as const) {
      expect(render(record, format)).toMatch(/"ask_price": ?10\.00\b/);
      expect(typeof (JSON.parse(render(record, format)) as Row).ask_price).toBe("number");
    }
  });

  test("[CLO-004] keeps trailing zeros in every format", () => {
    for (const format of ["table", "json", "ndjson"] as const) {
      expect(render({ price: "1.50" }, format)).toContain("1.50");
      expect(render([{ price: "1.50" }], format)).toContain("1.50");
    }
  });

  test("[CLO-004] joins scalar lists with a comma and writes other lists and objects as compact JSON in table", () => {
    const record = parseReply('{"tags":["a",1.50,true],"rows":[{"x":1.0}],"limits":{"max":10.00}}') as Row;
    expect(render(record, "table").split("\n")).toEqual(["tags    a, 1.50, true", 'rows    [{"x":1.0}]', 'limits  {"max":10.00}', ""]);
  });
});

describe("stream redraw", () => {
  function stream(rows: Row[], format: OutputFormat, io: Partial<Io>, end = true): string {
    let text = "";
    const write = streamWriter({ stdout: { write: (chunk: string) => (text += chunk) }, stderr: { write: () => true }, isTTY: true, ...io }, format);
    for (const row of rows) write(row);
    if (end) write.end();
    return text;
  }

  const wide = { a: "1", b: "2", c: "3", d: "4", e: "5", f: "x".repeat(92) };
  const next = { a: "6" };

  function between(text: string): string {
    const first = render(wide, "table");
    expect(text.startsWith(first)).toBe(true);
    return text.slice(first.length, text.length - render(next, "table").length);
  }

  test("[CLO-005] moves up by the screen lines a row wider than the terminal takes", () => {
    expect(between(stream([wide, next], "table", { columns: () => 40 }))).toBe("\x1b[8F\x1b[0J");
  });

  test("[CLO-005] counts a line exactly as wide as the terminal as one screen line", () => {
    const rows = { a: "1", b: "2", c: "3", d: "4", e: "x".repeat(37), f: "x".repeat(38) };
    const text = stream([rows, next], "table", { columns: () => 40 });
    expect(text.slice(render(rows, "table").length, -render(next, "table").length)).toBe("\x1b[7F\x1b[0J");
  });

  test("[CLO-005] moves up by the line count when the terminal width is unknown", () => {
    for (const columns of [undefined, () => undefined, () => 0]) {
      const io: Partial<Io> = columns === undefined ? {} : { columns };
      expect(between(stream([wide, next], "table", io))).toBe("\x1b[6F\x1b[0J");
    }
  });

  test("[CLO-005] writes no cursor movement in ndjson or in a table that is not in a terminal", () => {
    const ndjson = stream([wide, next], "ndjson", { columns: () => 40 });
    expect(ndjson).toBe(`${JSON.stringify(wide)}\n${JSON.stringify(next)}\n`);
    const piped = stream([wide, next], "table", { isTTY: false, columns: () => 40 });
    expect(piped).toBe(`${render(wide, "table")}\n${render(next, "table")}`);
    expect(ndjson + piped).not.toContain("\x1b[");
  });

  const tall: Row = Object.fromEntries(Array.from({ length: 12 }, (_, index) => [`row${index + 1}`, String(index + 1)]));
  const lines = (row: Row) => render(row, "table").split("\n").slice(0, -1);
  const more = (count: number) => `... ${count} more rows. Make the window taller, or use --output json.`;
  const terminal = { columns: () => 80, rows: () => 6 };

  test("[CLO-005] A table taller than the terminal shows the rows that fit and a last line", () => {
    expect(stream([tall], "table", terminal, false)).toBe(`${lines(tall).slice(0, 5).join("\n")}\n${more(7)}`);
  });

  test("[CLO-005] The stream ends after a cut table: it is replaced with the whole table and a line break", () => {
    expect(stream([tall], "table", terminal)).toBe(`${lines(tall).slice(0, 5).join("\n")}\n${more(7)}\x1b[5F\x1b[0J${render(tall, "table")}`);
  });

  test("[CLO-005] ends a stream whose last update was not cut with exactly one line break", () => {
    const five = { a: "1", b: "2", c: "3", d: "4", e: "5" };
    expect(stream([tall, five], "table", terminal).endsWith(`\x1b[0J${render(five, "table")}`)).toBe(true);
    expect(stream([five], "table", terminal)).toBe(render(five, "table"));
  });

  test("[CLO-005] The next update after a cut table erases exactly its screen lines", () => {
    const text = stream([tall, next], "table", terminal);
    expect(text).toBe(`${lines(tall).slice(0, 5).join("\n")}\n${more(7)}\x1b[5F\x1b[0J${render(next, "table")}`);
  });

  test("[CLO-005] counts wrapped rows by their screen lines when choosing the rows that fit", () => {
    const wrapped = { a: "x".repeat(150), b: "2", c: "3", d: "4", e: "5", f: "6" };
    const text = stream([wrapped, next], "table", terminal);
    expect(text).toBe(`${lines(wrapped).slice(0, 4).join("\n")}\n${more(2)}\x1b[5F\x1b[0J${render(next, "table")}`);
  });

  test("[CLO-005] counts a wrapped last line when choosing the rows that fit", () => {
    const text = stream([tall, next], "table", { columns: () => 40, rows: () => 6 });
    expect(text).toBe(`${lines(tall).slice(0, 4).join("\n")}\n${more(8)}\x1b[5F\x1b[0J${render(next, "table")}`);
  });

  test("[CLO-005] cuts a table as tall as the terminal, which would scroll its first row away", () => {
    const six = { a: "1", b: "2", c: "3", d: "4", e: "5", f: "6" };
    expect(stream([six], "table", terminal, false)).toBe(
      `${lines(six).slice(0, 5).join("\n")}\n... 1 more row. Make the window taller, or use --output json.`,
    );
  });

  test("[CLO-005] writes a table that fits the terminal as before", () => {
    const five = { a: "1", b: "2", c: "3", d: "4", e: "5" };
    expect(stream([five, next], "table", terminal)).toBe(`${render(five, "table")}\x1b[5F\x1b[0J${render(next, "table")}`);
  });

  test("[CLO-005] writes the whole table when the terminal height is unknown", () => {
    for (const rows of [undefined, () => undefined, () => 0]) {
      const io: Partial<Io> = rows === undefined ? { columns: () => 80 } : { columns: () => 80, rows };
      expect(stream([tall, next], "table", io)).toBe(`${render(tall, "table")}\x1b[12F\x1b[0J${render(next, "table")}`);
    }
  });

  test("[CLO-005] json, ndjson and a table that is not in a terminal are not cut", () => {
    for (const format of ["json", "ndjson"] as const) {
      expect(stream([tall, next], format, terminal)).toBe(`${JSON.stringify(tall)}\n${JSON.stringify(next)}\n`);
    }
    expect(stream([tall, next], "table", { ...terminal, isTTY: false })).toBe(`${render(tall, "table")}\n${render(next, "table")}`);
  });
});

describe("atomic output", () => {
  function guardedIo(secrets: string[], overrides: Partial<Io> = {}) {
    const writes: string[] = [];
    const { guardedIo: io, guardedAuth } = withSecretGuard(
      { stdout: { write: (chunk: string) => writes.push(chunk) }, stderr: { write: () => true }, isTTY: false, ...overrides },
      testAuth(),
    );
    registerSecrets(guardedAuth, secrets);
    return { io, writes };
  }

  const leaking = [
    { symbol: "R_100", price: "1.5" },
    { symbol: "R_10", price: "7.1" },
    { symbol: "tok%2D1", price: "50%" },
  ];

  test.each(FORMATS)("[CRED-006] writeData writes nothing of a %s whose last row holds a secret", (format) => {
    const { io, writes } = guardedIo(["tok-1"]);
    expect(() => writeData(leaking, format, io.stdout)).toThrow(SecretOutputError);
    expect(writes).toEqual([]);
  });

  test.each(["table", "ndjson"] as const)("[CRED-006] writeData writes a clean %s in one write", (format) => {
    const { io, writes } = guardedIo(["tok-1"]);
    writeData(leaking.slice(0, 2), format, io.stdout);
    expect(writes).toEqual([render(leaking.slice(0, 2), format)]);
  });

  test("[CRED-006] writeData writes a clean record table in one write, and nothing for an empty ndjson list", () => {
    const write = vi.fn();
    writeData({ symbol: "R_100", price: "50%" }, "table", { write });
    expect(write).toHaveBeenCalledOnce();
    write.mockClear();
    writeData([], "ndjson", { write });
    expect(write).not.toHaveBeenCalled();
  });

  test("[CRED-006] writeSummary writes the heading and rows in one write, or nothing when a row holds a secret", () => {
    const { io, writes } = guardedIo(["tok-1"]);
    writeSummary(
      "Sign-in",
      [
        ["Signed in", "yes"],
        ["Scopes", "trade"],
      ],
      io.stdout,
    );
    expect(writes).toEqual(["Sign-in\nSigned in  yes\nScopes     trade\n"]);
    expect(() =>
      writeSummary(
        "Sign-in",
        [
          ["Signed in", "yes"],
          ["Scopes", "tok-1"],
        ],
        io.stdout,
      ),
    ).toThrow(SecretOutputError);
    expect(writes).toHaveLength(1);
  });

  test("[CRED-006] a stream update whose hidden row holds a secret writes no redraw and no rows", () => {
    const { io, writes } = guardedIo(["tok-1"], { isTTY: true, columns: () => 80, rows: () => 4 });
    const write = streamWriter(io, "table");
    write({ a: "1", b: "2" });
    expect(writes).toEqual(["a  1\nb  2\n"]);
    expect(() => write({ a: "1", b: "2", c: "3", d: "4", e: "5", f: "tok-1" })).toThrow(SecretOutputError);
    expect(writes).toEqual(["a  1\nb  2\n"]);
  });

  test("[CRED-006] a clean stream update writes its redraw and rows in one write", () => {
    const { io, writes } = guardedIo(["tok-1"], { isTTY: true, columns: () => 80, rows: () => 10 });
    const write = streamWriter(io, "table");
    write({ a: "1" });
    write({ a: "50%" });
    expect(writes).toEqual(["a  1\n", "\x1b[1F\x1b[0Ja  50%\n"]);
  });
});
