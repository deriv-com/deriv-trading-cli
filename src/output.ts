import type { JsonValue } from "./raw-json.js";
import { checkWriter } from "./secrets.js";

export interface Writer {
  write(text: string): unknown;
}

export interface Io {
  stdout: Writer;
  stderr: Writer;
  isTTY: boolean;
  /** Returns the terminal's current width in columns, when known. */
  columns?: () => number | undefined;
  /** Returns the terminal's current height in lines, when known. */
  rows?: () => number | undefined;
}

export const OUTPUT_FORMATS = ["table", "json", "ndjson"] as const;

export type OutputFormat = (typeof OUTPUT_FORMATS)[number];

export type Row = Record<string, JsonValue>;

export function defaultFormat(isTTY: boolean): OutputFormat {
  return isTTY ? "table" : "json";
}

export interface ResolvedFormat {
  format: OutputFormat;
  explicit: boolean;
}

/** Reads the last `--output` value before `--` and uses it if it is a valid format, so help and errors can be formatted before parsing. */
export function resolveFormat(argv: readonly string[], isTTY: boolean): ResolvedFormat {
  let value: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--") break;
    if (arg === "--output") value = argv[++i];
    else if (arg?.startsWith("--output=")) value = arg.slice("--output=".length);
  }
  return isOutputFormat(value) ? { format: value, explicit: true } : { format: defaultFormat(isTTY), explicit: false };
}

function isOutputFormat(value: string | undefined): value is OutputFormat {
  return (OUTPUT_FORMATS as readonly (string | undefined)[]).includes(value);
}

export function writeData(data: Row | Row[], format: OutputFormat, out: Writer, err?: Writer): void {
  if (format === "json") {
    out.write(`${JSON.stringify(data, null, 2)}\n`);
  } else if (format === "ndjson") {
    const rows = Array.isArray(data) ? data : [data];
    if (rows.length > 0) out.write(rows.map((row) => `${JSON.stringify(row)}\n`).join(""));
  } else if (Array.isArray(data) && data.length === 0) {
    err?.write("No results.\n");
  } else {
    const lines = Array.isArray(data) ? listTable(data) : recordTable(data);
    out.write(lines.map((line) => `${line}\n`).join(""));
  }
}

/** Writes a heading line, then label and value rows with the values aligned. */
export function writeSummary(heading: string, rows: [string, string][], out: Writer): void {
  out.write([heading, ...alignColumns(rows)].map((line) => `${line}\n`).join(""));
}

function listTable(rows: Row[]): string[] {
  const headers = [...new Set(rows.flatMap((row) => Object.keys(row)))];
  return alignColumns([headers, ...rows.map((row) => headers.map((key) => cell(row[key])))]);
}

function recordTable(row: Row): string[] {
  return alignColumns(Object.entries(row).map(([key, value]) => [key, cell(value)]));
}

function alignColumns(cells: string[][]): string[] {
  const widths = cells[0]?.map((_, column) => Math.max(...cells.map((line) => line[column]?.length ?? 0))) ?? [];
  return cells.map((line) =>
    line
      .map((text, column) => text.padEnd(widths[column] ?? 0))
      .join("  ")
      .trimEnd(),
  );
}

function cell(value: JsonValue | undefined): string {
  if (value === null || value === undefined) return "";
  if (JSON.isRawJSON(value)) return value.rawJSON;
  if (Array.isArray(value) && value.every((item) => typeof item !== "object" || item === null || JSON.isRawJSON(item))) {
    return value.map(cell).join(", ");
  }
  return typeof value === "object" ? JSON.stringify(value) : String(value);
}

/** A writer that collects what is written, so a block can go out in one checked write. */
export function bufferWriter(): { writer: Writer; text: () => string } {
  let text = "";
  return { writer: { write: (chunk: string) => (text += chunk) }, text: () => text };
}

/** Writes one streamed record; `end` finishes the stream's output, showing a cut last update in full. */
export interface StreamWriter {
  (row: Row): void;
  end(): void;
}

/** Writes each streamed record: one JSON line, or a table that a terminal redraws in place, cut to the rows that fit its height. */
export function streamWriter(io: Io, format: OutputFormat): StreamWriter {
  if (format !== "table") return Object.assign((row: Row) => writeData(row, "ndjson", io.stdout), { end: () => {} });
  let previous = "";
  let whole = "";
  let cut = false;
  const write = (row: Row) => {
    const buffer = bufferWriter();
    writeData(row, "table", buffer.writer);
    const text = buffer.text();
    // A terminal may get a cut table after a redraw prefix, so check the whole table first; otherwise the write checks it.
    if (io.isTTY) checkWriter(io.stdout, text);
    const width = io.columns?.();
    const prefix = previous === "" ? "" : io.isTTY ? redraw(previous, width) : "\n";
    whole = text;
    const shown = io.isTTY ? fitHeight(text, width, io.rows?.()) : text;
    cut = shown !== text;
    previous = shown;
    io.stdout.write(`${prefix}${shown}`);
  };
  const end = () => {
    if (cut) io.stdout.write(`${redraw(previous, io.columns?.())}${whole}`);
    previous = whole;
    cut = false;
  };
  return Object.assign(write, { end });
}

/** Moves the cursor to the start of the screen lines `previous` took and clears from there to the end of the screen. */
function redraw(previous: string, width: number | undefined): string {
  const up = screenLines(previous, width) - (previous.endsWith("\n") ? 0 : 1);
  return `${up > 0 ? `\x1b[${up}F` : "\r"}\x1b[0J`;
}

/** Keeps the rows of `table` that fit a terminal `height` lines high, then a line counting the rows left out, with no line break after it so nothing scrolls. */
function fitHeight(table: string, width: number | undefined, height: number | undefined): string {
  if (!isPositiveInteger(height) || screenLines(table, width) < height) return table;
  const rows = table.split("\n").slice(0, -1);
  let used = 0;
  let kept = 0;
  for (const row of rows) {
    const next = used + screenLines(row, width);
    if (next + screenLines(moreRows(rows.length - kept - 1), width) > height) break;
    used = next;
    kept++;
  }
  return `${rows
    .slice(0, kept)
    .map((row) => `${row}\n`)
    .join("")}${moreRows(rows.length - kept)}`;
}

function moreRows(count: number): string {
  return `... ${count} more ${count === 1 ? "row" : "rows"}. Make the window taller, or use --output json.`;
}

function isPositiveInteger(value: number | undefined): value is number {
  return value !== undefined && Number.isInteger(value) && value > 0;
}

/** Counts the screen lines `text` takes in a terminal `width` columns wide, or its lines when the width is unknown. */
function screenLines(text: string, width: number | undefined): number {
  const lines = text.split("\n");
  if (text.endsWith("\n")) lines.pop();
  if (!isPositiveInteger(width)) return lines.length;
  return lines.reduce((sum, line) => sum + Math.max(1, Math.ceil([...line].length / width)), 0);
}
