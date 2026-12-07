declare const rawJsonBrand: unique symbol;

/** A JSON number kept as its source text; `JSON.stringify` writes the text unchanged. */
export interface RawNumber {
  readonly rawJSON: string;
  readonly [rawJsonBrand]: true;
}

export type JsonValue = string | number | boolean | null | RawNumber | JsonValue[] | { [key: string]: JsonValue };

declare global {
  interface JSON {
    rawJSON(text: string): RawNumber;
    isRawJSON(value: unknown): value is RawNumber;
    parse(text: string, reviver: (this: unknown, key: string, value: unknown, context: { source?: string }) => unknown): unknown;
  }
}

/** Parses an API reply so every number keeps the digits the API sent. */
export function parseReply(text: string): JsonValue {
  return JSON.parse(text, (_key, value, context) =>
    typeof value === "number" && context.source !== undefined ? JSON.rawJSON(context.source) : value,
  ) as JsonValue;
}

/** Whether `value` is a number kept as its source text. */
export function isRawNumber(value: unknown): value is RawNumber {
  return JSON.isRawJSON(value);
}

/** Wraps a checked decimal string so it is sent as a JSON number with these exact digits. */
export function rawNumber(text: string): RawNumber {
  return JSON.rawJSON(text);
}

/** A plain decimal, such as `10` or `10.50`: no sign, exponent or leading zeros. */
export const PLAIN_DECIMAL = /^(0|[1-9]\d*)(\.\d+)?$/;
