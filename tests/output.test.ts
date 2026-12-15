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

const ESC = String.fromCharCode(27);
const ANSI_CODES = new RegExp(`${ESC}\\[[0-9;]*m`, "g");
const plain = (text: string) => text.replace(ANSI_CODES, "");

const TERMINAL = { color: false, bordered: true };
const COLORED = { color: true, bordered: true };

function renderStyled(data: Row | Row[], style: { color: boolean; bordered: boolean }): string {
  let text = "";
  writeData(data, "table", { write: (chunk: string) => (text += chunk), style });
  return text;
}

describe("bordered tables", () => {
  test("[CLS-003] a list in a terminal has a top border, header, one separator, rows and a bottom border", () => {
    expect(renderStyled(records, TERMINAL).split("\n")).toEqual([
      "╭────────┬─────────╮",
      "│ symbol │ price   │",
      "├────────┼─────────┤",
      "│ R_100  │ 1234.56 │",
      "│ R_10   │ 7.1     │",
      "╰────────┴─────────╯",
      "",
    ]);
  });

  test("[CLS-003] a record in a terminal has a separator between every row", () => {
    expect(renderStyled({ balance: "10.00", currency: "USD" }, TERMINAL).split("\n")).toEqual([
      "╭──────────┬───────╮",
      "│ balance  │ 10.00 │",
      "├──────────┼───────┤",
      "│ currency │ USD   │",
      "╰──────────┴───────╯",
      "",
    ]);
  });

  test("[CLS-003] a table with no border style has no border character, with or without color", () => {
    for (const style of [{ color: false, bordered: false }, { color: true, bordered: false }, undefined]) {
      let text = "";
      writeData(records, "table", { write: (chunk: string) => (text += chunk), ...(style && { style }) });
      expect(plain(text)).not.toMatch(/[╭╮╰╯│├┤┬┴┼─]/);
      expect(plain(text).split("\n")).toEqual(["symbol  price", "R_100   1234.56", "R_10    7.1", ""]);
    }
  });

  test("[CLS-003] an empty list writes No results. and no border", () => {
    const out = { write: vi.fn(), style: TERMINAL };
    const err = { write: vi.fn() };
    writeData([], "table", out, err);
    expect(out.write).not.toHaveBeenCalled();
    expect(err.write.mock.calls).toEqual([["No results.\n"]]);
  });

  test("[CLS-003] json and ndjson ignore the style", () => {
    for (const format of ["json", "ndjson"] as const) {
      let text = "";
      writeData(records, format, { write: (chunk: string) => (text += chunk), style: COLORED });
      expect(text).toBe(render(records, format));
    }
  });
});

describe("cell styles", () => {
  const green = (text: string) => `${ESC}[32m${text}${ESC}[39m`;
  const red = (text: string) => `${ESC}[31m${text}${ESC}[39m`;
  const cyan = (text: string) => `${ESC}[36m${text}${ESC}[39m`;
  const bold = (text: string) => `${ESC}[1m${text}${ESC}[22m`;

  test("[CLS-004] headers and labels are bold and symbols cyan, with the same text as without color", () => {
    const list = renderStyled(records, COLORED);
    expect(list).toContain(bold("symbol"));
    expect(list).toContain(cyan("R_100"));
    expect(plain(list)).toBe(renderStyled(records, TERMINAL));
    const record = renderStyled({ symbol: "R_100", underlying_symbol: "R_100", quote: "1.5" }, COLORED);
    expect(record).toContain(bold("symbol"));
    expect(record).toContain(bold("quote"));
    expect(record.match(new RegExp(`${ESC}\\[36m`, "g"))).toHaveLength(2);
    expect(plain(record)).toBe(renderStyled({ symbol: "R_100", underlying_symbol: "R_100", quote: "1.5" }, TERMINAL));
  });

  test("[CLS-005] positive, negative and zero profit show their sign and color", () => {
    const first = renderStyled({ profit: "12.50", profit_percentage: "-3.20" }, COLORED);
    expect(first).toContain(green("+12.50"));
    expect(first).toContain(red("-3.20%"));
    const second = renderStyled({ profit: "0.00", profit_percentage: "0.00" }, COLORED);
    expect(second).not.toContain(`${ESC}[3`);
    expect(plain(second)).toContain("│ 0.00 ");
    expect(plain(second)).toContain("│ 0.00% │");
  });

  test("[CLS-005] the signs stay with color off and are left out of a piped table", () => {
    const terminal = renderStyled({ profit: "12.50", profit_percentage: "-3.20" }, TERMINAL);
    expect(terminal).toContain("+12.50");
    expect(terminal).toContain("-3.20%");
    expect(terminal).not.toContain(ESC);
    let piped = "";
    writeData({ profit: "12.50" }, "table", { write: (chunk: string) => (piped += chunk) });
    expect(piped).toBe("profit  12.50\n");
  });

  test("[CLS-005] a colored pipe has the color but no sign or percent marks", () => {
    let piped = "";
    const style = { color: true, bordered: false };
    writeData({ profit: "12.50", profit_percentage: "3.20" }, "table", { write: (chunk: string) => (piped += chunk), style });
    expect(piped).toContain(green("12.50"));
    expect(piped).toContain(green("3.20"));
    expect(plain(piped)).toBe("profit             12.50\nprofit_percentage  3.20\n");
  });

  test("[CLS-005] digits are never parsed", () => {
    expect(renderStyled({ profit: "0.10000000000000000001" }, TERMINAL)).toContain("+0.10000000000000000001");
    const negativeZero = renderStyled({ profit: "-0.00" }, COLORED);
    expect(negativeZero).toContain("-0.00");
    expect(negativeZero).not.toContain(`${ESC}[3`);
    const exact = parseReply('{"profit":10.50,"payout":10000.00000000000000000001}') as Row;
    expect(plain(renderStyled(exact, COLORED))).toContain("+10.50");
  });

  test("[CLS-006] direction and open flags are green or red, and other values plain", () => {
    const rows = [
      { contract_type: "CALL", exchange_is_open: 1, is_valid_to_sell: true, in_use: false, real_trading: null },
      { contract_type: "PUT", exchange_is_open: 0, is_valid_to_sell: false, in_use: true, real_trading: false },
      { contract_type: "MULTUP", exchange_is_open: 2, is_valid_to_sell: "x", in_use: "", real_trading: true },
      { contract_type: "MULTDOWN", exchange_is_open: 1, is_valid_to_sell: 1, in_use: 0, real_trading: 1 },
      { contract_type: "ACCU", exchange_is_open: 1, is_valid_to_sell: 1, in_use: 0, real_trading: 1 },
    ];
    const text = renderStyled(rows, COLORED);
    expect(text).toContain(green("CALL"));
    expect(text).toContain(red("PUT"));
    expect(text).toContain(green("1"));
    expect(text).toContain(red("0"));
    expect(text).toContain(green("true"));
    expect(text).toContain(red("false"));
    expect(text).toContain(green("MULTUP"));
    expect(text).toContain(red("MULTDOWN"));
    expect(text).not.toContain(green("ACCU"));
    expect(text).not.toContain(red("ACCU"));
    expect(text).not.toContain(green("2"));
    expect(plain(text)).toBe(renderStyled(rows, TERMINAL));
  });

  test("[CLS-007] a demo account's ID has a yellow [DEMO] label and a real one does not", () => {
    const demo = renderStyled({ account_id: "DOT90000001", account_type: "demo" }, COLORED);
    expect(demo).toContain(`${ESC}[33m[DEMO]${ESC}[39m DOT90000001`);
    expect(plain(demo)).toContain("│ [DEMO] DOT90000001 │");
    const real = renderStyled({ account_id: "ROT90000002", account_type: "real" }, COLORED);
    expect(real).toContain("│ ROT90000002 ");
    expect(real).not.toContain("[DEMO]");
    const rows = renderStyled(
      [
        { account_id: "DOT90000001", account_type: "demo" },
        { account_id: "ROT90000002", account_type: "real" },
      ],
      TERMINAL,
    );
    expect(rows).toContain("│ [DEMO] DOT90000001 │");
    expect(rows).toContain("│ ROT90000002        │");
  });

  test("[CLS-007] a demo label is not written in a piped table or JSON", () => {
    const demo = { account_id: "DOT90000001", account_type: "demo" };
    let piped = "";
    writeData(demo, "table", { write: (chunk: string) => (piped += chunk), style: { color: true, bordered: false } });
    expect(plain(piped)).toBe("account_id    DOT90000001\naccount_type  demo\n");
    for (const format of ["json", "ndjson"] as const) expect(render(demo, format)).not.toContain("[DEMO]");
  });

  test("[CLS-013] money digits are kept in full inside one style", () => {
    const record = parseReply('{"payout":10000.00000000000000000001,"profit":-3.20}') as Row;
    const text = renderStyled(record, COLORED);
    expect(text).toContain("│ 10000.00000000000000000001 │");
    expect(text).toContain(red("-3.20"));
  });

  test("[CLS-013] a secret in a styled table is withheld", () => {
    const out: string[] = [];
    const { guardedIo, guardedAuth } = withSecretGuard(
      { stdout: { write: (chunk: string) => out.push(chunk), style: COLORED }, stderr: { write: () => {} }, isTTY: true },
      testAuth(),
    );
    registerSecrets(guardedAuth, ["tok-SECRET"]);
    expect(() => writeData({ symbol: "tok-SECRET" }, "table", guardedIo.stdout)).toThrow(SecretOutputError);
    expect(out).toEqual([]);
  });
});

describe("control characters in table text", () => {
  const injected = `${ESC}[1A${ESC}[2K`;
  const written = "\\u001b[1A\\u001b[2K";
  const styles = [TERMINAL, COLORED, { color: true, bordered: false }, { color: false, bordered: false }];
  const lengths = (text: string) =>
    plain(text)
      .trimEnd()
      .split("\n")
      .map((line) => [...line].length);

  test("[CLS-015] an escape sequence in a list cell is written as \\u001b with the columns aligned", () => {
    const rows = [
      { name: `x${injected}y`, price: "1" },
      { name: "plain", price: "22" },
    ];
    for (const style of styles) {
      const text = renderStyled(rows, style);
      expect(plain(text)).toContain(`x${written}y`);
      expect(plain(text)).not.toContain(ESC);
    }
    expect(new Set(lengths(renderStyled(rows, COLORED))).size).toBe(1);
    expect(new Set(lengths(renderStyled(rows, TERMINAL))).size).toBe(1);
  });

  test("[CLS-015] an escape sequence in a record value is written as \\u001b with the columns aligned", () => {
    const record = { description: `a${injected}`, symbol: "R_100" };
    for (const style of styles) {
      const text = renderStyled(record, style);
      expect(plain(text)).toContain(`a${written}`);
      expect(plain(text)).not.toContain(ESC);
    }
    expect(new Set(lengths(renderStyled(record, COLORED))).size).toBe(1);
    expect(plain(renderStyled(record, COLORED))).toBe(renderStyled(record, TERMINAL));
  });

  test("[CLS-015] an escape sequence in a key and in an object value is written as \\u001b", () => {
    const row = { [`k${injected}`]: { note: `n${injected}` } };
    for (const data of [row, [row]]) {
      for (const style of styles) {
        const text = renderStyled(data, style);
        expect(plain(text)).toContain(`k${written}`);
        expect(plain(text)).toContain(`n${written}`);
        expect(plain(text)).not.toContain(ESC);
      }
    }
    expect(new Set(lengths(renderStyled(row, COLORED))).size).toBe(1);
  });

  test("[CLS-015] a C1 control, a bidi format character and a line separator are escaped", () => {
    const text = plain(renderStyled({ note: "a\u009bb\u202ec\u2028d\ne\u007ff" }, COLORED));
    expect(text).toContain("a\\u009bb\\u202ec\\u2028d\\u000ae\\u007ff");
    expect(text.replaceAll("\n", "")).not.toMatch(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u);
    expect(plain(renderStyled({ note: "\u{e0041}" }, TERMINAL))).toContain("\\udb40\\udc41");
  });

  test("[CLS-015] an Arabic or Hebrew string is kept as it is", () => {
    const row = { name: "مرحبا", other: "שלום" };
    for (const style of styles) {
      const text = renderStyled(row, style);
      expect(plain(text)).toContain("مرحبا");
      expect(plain(text)).toContain("שלום");
      expect(plain(text)).not.toContain("\\u0");
    }
  });

  test("[CLS-015] json and ndjson output of the same row is unchanged, and money digits stay", () => {
    const row = { name: `x${injected}y\u202e`, payout: parseReply("10000.00000000000000000001") as Row[string] };
    expect(render(row, "json")).toBe(`${JSON.stringify(row, null, 2)}\n`);
    expect(render([row], "ndjson")).toBe(`${JSON.stringify(row)}\n`);
    expect(plain(renderStyled(row, TERMINAL))).toContain("10000.00000000000000000001");
  });
});

describe("visible width", () => {
  test("[CLS-011] styled columns line up as the unstyled ones do", () => {
    const rows = [
      { symbol: "R_100", profit: "12.50", note: "a" },
      { symbol: "R_10", profit: "-3.20", note: "b" },
      { symbol: "R_50", profit: "0.00", note: "c" },
    ];
    for (const bordered of [true, false]) {
      expect(plain(renderStyled(rows, { color: true, bordered }))).toBe(renderStyled(rows, { color: false, bordered }));
    }
    const lines = plain(renderStyled(rows, { color: true, bordered: false }))
      .trimEnd()
      .split("\n");
    const column = lines[0]!.indexOf("profit");
    for (const line of lines.slice(1)) expect(line.slice(column, column + 5)).toMatch(/^[+\-0-9]/);
  });

  test("[CLS-011] a styled line of 95 visible characters in a 40-column terminal counts 3 screen lines", () => {
    let text = "";
    const stdout = { write: (chunk: string) => (text += chunk), style: { color: true, bordered: false } };
    const write = streamWriter({ stdout, stderr: { write: () => true }, isTTY: true, columns: () => 40 }, "table");
    write({ symbol: "S".repeat(87) });
    write({ symbol: "S".repeat(87) });
    const first = renderStyled({ symbol: "S".repeat(87) }, stdout.style);
    expect(text.startsWith(first)).toBe(true);
    expect(text.slice(first.length).startsWith(`${ESC}[3F${ESC}[0J`)).toBe(true);
    expect(first.length).toBeGreaterThan(plain(first).length);
  });
});

describe("bordered redraw and cut", () => {
  const redrawn = (up: number) => `${ESC}[${up}F${ESC}[0J`;

  function bordered(rows: Row[], io: Partial<Io>, end = true): string {
    let text = "";
    const stdout = { write: (chunk: string) => (text += chunk), style: COLORED };
    const write = streamWriter({ stdout, stderr: { write: () => true }, isTTY: true, ...io }, "table");
    for (const row of rows) write(row);
    if (end) write.end();
    return text;
  }

  const twelve = Object.fromEntries(Array.from({ length: 12 }, (_, index) => [`k${index + 1}`, `v${index + 1}`])) as Row;

  test("[CLS-012] a 3-row record redraw moves up 7 lines", () => {
    const record = { a: "1", b: "2", c: "3" };
    const first = renderStyled(record, COLORED);
    expect(first.split("\n")).toHaveLength(8);
    const text = bordered([record, record], { columns: () => 80, rows: () => 24 });
    expect(text).toBe(`${first}${redrawn(7)}${first}`);
  });

  test("[CLS-012] a taller table is cut to whole rows with no bottom border", () => {
    const text = bordered([twelve], { columns: () => 80, rows: () => 6 }, false);
    expect(plain(text).split("\n")).toEqual([
      "╭─────┬─────╮",
      "│ k1  │ v1  │",
      "├─────┼─────┤",
      "│ k2  │ v2  │",
      "... 10 more rows. Make the window taller, or use --output json.",
    ]);
    expect(text.endsWith("json.")).toBe(true);
  });

  test("[CLS-012] a table exactly as tall as the window still leaves a row out", () => {
    const record = { a: "1", b: "2", c: "3" };
    const text = bordered([record], { columns: () => 80, rows: () => 7 }, false);
    expect(plain(text).split("\n")).toEqual([
      "╭───┬───╮",
      "│ a │ 1 │",
      "├───┼───┤",
      "│ b │ 2 │",
      "... 1 more row. Make the window taller, or use --output json.",
    ]);
  });

  test("[CLS-012] a window too short for the top border and the count line shows only the count line", () => {
    const record = { a: "x".repeat(80), b: "x".repeat(80), c: "x".repeat(80) };
    const text = bordered([record], { columns: () => 40, rows: () => 4 }, false);
    expect(text).toBe("... 3 more rows. Make the window taller, or use --output json.");
  });

  test("[CLS-012] the next update moves up 4 lines and the end shows the whole table", () => {
    const text = bordered([twelve, twelve], { columns: () => 80, rows: () => 6 });
    const whole = renderStyled(twelve, COLORED);
    expect(whole.trimEnd().split("\n")).toHaveLength(25);
    const cut = bordered([twelve], { columns: () => 80, rows: () => 6 }, false);
    expect(text.startsWith(`${cut}${redrawn(4)}${cut}`)).toBe(true);
    expect(text.endsWith(`${redrawn(4)}${whole}`)).toBe(true);
  });

  test("[CLS-012] a plain table keeps the line-by-line cut", () => {
    let text = "";
    const stdout = { write: (chunk: string) => (text += chunk) };
    streamWriter({ stdout, stderr: { write: () => true }, isTTY: true, columns: () => 80, rows: () => 6 }, "table")(twelve);
    expect(text.split("\n")).toHaveLength(6);
    expect(text).toContain("... 7 more rows.");
  });
});
