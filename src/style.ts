import { styleText } from "node:util";
import type { Io, OutputFormat, Writer, WriterStyle } from "./output.js";

export type StyleFormat = "bold" | "red" | "green" | "yellow" | "cyan";

/** A table cell: `text` is what it shows, `styled` is the same text with ANSI codes when color is on. */
export interface Cell {
  text: string;
  styled: string;
}

export interface StreamStyles {
  stdout: WriterStyle;
  stderr: WriterStyle;
}

const NO_STYLE: WriterStyle = { color: false, bordered: false };

/** Reads `--no-color` before `--`, so errors can be styled before parsing. */
function hasNoColorFlag(argv: readonly string[]): boolean {
  for (const arg of argv) {
    if (arg === "--") return false;
    if (arg === "--no-color") return true;
  }
  return false;
}

function colorFor(isTTY: boolean, flagOff: boolean, env: { NO_COLOR?: string | undefined; FORCE_COLOR?: string | undefined }): boolean {
  if (flagOff) return false;
  if (env.NO_COLOR !== undefined && env.NO_COLOR !== "") return false;
  const force = env.FORCE_COLOR;
  if (force !== undefined && force !== "") return force !== "0" && force !== "false";
  return isTTY;
}

/** Decides color for stdout and stderr separately, and borders for stdout; plain when `io` has no `styling`. */
export function resolveStyle(argv: readonly string[], io: Pick<Io, "isTTY" | "styling">, format: OutputFormat): StreamStyles {
  const { styling } = io;
  if (styling === undefined || format !== "table") return { stdout: NO_STYLE, stderr: NO_STYLE };
  const flagOff = hasNoColorFlag(argv);
  return {
    stdout: { color: colorFor(io.isTTY, flagOff, styling.env), bordered: io.isTTY },
    stderr: { color: colorFor(styling.stderrIsTTY, flagOff, styling.env), bordered: false },
  };
}

/** Returns `text` in `formats` when `style.color` is on, else unchanged. */
export function paint(text: string, formats: StyleFormat | StyleFormat[], style: Pick<WriterStyle, "color"> | undefined): string {
  if (style?.color !== true || text === "") return text;
  return styleText(formats, text, { validateStream: false });
}

/** A green line for a successful action, when `writer` has color on. */
export function successLine(text: string, writer: Writer): string {
  return paint(text, "green", writer.style);
}

const PREFIX = /^(Error:|Warning:)/gm;

function prefixWriter(writer: Writer, style: WriterStyle): Writer {
  if (!style.color) return { write: (text) => writer.write(text), style };
  let atLineStart = true;
  return {
    write: (text) => {
      const styled = text.replace(PREFIX, (match: string, _word: string, offset: number) =>
        offset === 0 && !atLineStart ? match : paint(match, match === "Error:" ? ["bold", "red"] : ["bold", "yellow"], style),
      );
      if (text !== "") atLineStart = text.endsWith("\n");
      return writer.write(styled);
    },
    style,
  };
}

/** Returns `io` with stdout carrying its style and stderr coloring the `Error:` and `Warning:` at the start of a line. */
export function styleIo(io: Io, argv: readonly string[], format: OutputFormat): Io {
  const styles = resolveStyle(argv, io, format);
  return {
    ...io,
    stdout: { write: (text) => io.stdout.write(text), style: styles.stdout },
    stderr: prefixWriter(io.stderr, styles.stderr),
  };
}

export function plainCell(text: string): Cell {
  return { text, styled: text };
}

export function labelCell(text: string, style: WriterStyle | undefined): Cell {
  return { text, styled: paint(text, "bold", style) };
}

const SYMBOL_KEYS = new Set(["symbol", "underlying_symbol"]);
const PROFIT_KEYS = new Set(["profit", "profit_percentage"]);
const DIRECTION_KEYS = new Set(["contract_type", "direction"]);
const FLAG_KEYS = new Set(["exchange_is_open", "is_valid_to_sell", "in_use", "real_trading"]);
const UP = new Set(["CALL", "RISE", "UP", "MULTUP"]);
const DOWN = new Set(["PUT", "FALL", "DOWN", "MULTDOWN"]);
const NUMBER = /^([+-]?)(?:(\d+)(?:\.(\d*))?|\.(\d+))(?:[eE][+-]?\d+)?$/;

/** Reads the sign of a JSON number's text without parsing it; undefined when the text is not a number. */
function signOf(text: string): "positive" | "negative" | "zero" | undefined {
  const match = NUMBER.exec(text);
  if (match === null) return undefined;
  if (/^0*$/.test(`${match[2] ?? ""}${match[3] ?? ""}${match[4] ?? ""}`)) return "zero";
  return match[1] === "-" ? "negative" : "positive";
}

/** Builds the cell for `key`'s `text`; `demo` says the row's `account_type` is `demo`. */
export function valueCell(key: string, text: string, demo: boolean, style: WriterStyle | undefined): Cell {
  const bordered = style?.bordered === true;
  if (SYMBOL_KEYS.has(key)) return { text, styled: paint(text, "cyan", style) };
  if (PROFIT_KEYS.has(key)) {
    const sign = signOf(text);
    if (sign === undefined) return plainCell(text);
    let shown = bordered && sign === "positive" && !text.startsWith("+") ? `+${text}` : text;
    if (bordered && key === "profit_percentage") shown += "%";
    return { text: shown, styled: sign === "zero" ? shown : paint(shown, sign === "positive" ? "green" : "red", style) };
  }
  if (DIRECTION_KEYS.has(key)) {
    const word = text.toUpperCase();
    return { text, styled: UP.has(word) ? paint(text, "green", style) : DOWN.has(word) ? paint(text, "red", style) : text };
  }
  if (FLAG_KEYS.has(key)) {
    const good = text === "1" || text === "true";
    const bad = text === "0" || text === "false";
    return { text, styled: good ? paint(text, "green", style) : bad ? paint(text, "red", style) : text };
  }
  if (key === "account_id" && demo && bordered && text !== "") {
    return { text: `[DEMO] ${text}`, styled: `${paint("[DEMO]", "yellow", style)} ${text}` };
  }
  return plainCell(text);
}
