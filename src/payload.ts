import { readFile } from "node:fs/promises";
import { usage } from "./errors.js";

export interface PayloadSource {
  readStdin(): Promise<string>;
  terminal: { stdin: boolean };
}

/** The messages for a file that can't be read and for `-` with a terminal on stdin. */
export interface PayloadMessages {
  unreadable: string;
  terminal: string;
}

/** The payload text: `value` itself, stdin for `-`, or the file named after `@`; never repeats the path or the file's contents. */
export async function readPayload(value: string, source: PayloadSource, messages: PayloadMessages): Promise<string> {
  if (value === "-") {
    if (source.terminal.stdin) throw usage(messages.terminal);
    const text = await source.readStdin();
    return text.startsWith("\uFEFF") ? text.slice(1) : text;
  }
  if (!value.startsWith("@")) return value;
  let bytes: Buffer;
  try {
    bytes = await readFile(value.slice(1));
  } catch {
    throw usage(messages.unreadable);
  }
  return decodeByByteOrderMark(bytes);
}

/** Decodes a file as UTF-8, or as UTF-8, UTF-16LE or UTF-16BE when it starts with that byte-order mark, dropping the mark. */
function decodeByByteOrderMark(bytes: Buffer): string {
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return bytes.subarray(3).toString("utf8");
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return bytes.subarray(2).toString("utf16le");
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder("utf-16be").decode(bytes.subarray(2));
  return bytes.toString("utf8");
}
