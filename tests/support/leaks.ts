import { OTP, STORED_TOKEN, type OtpUrl } from "./accounts.js";
import type { StubHandler } from "./ws-stub.js";

/** One way a server can echo a secret of the run, and the session URL it needs to do so. */
export interface Leak {
  label: string;
  otpUrl?: OtpUrl;
  /** The text a reply holds; `origin` is the account WebSocket stub's origin. */
  text(origin: string): string;
}

export const LEAKS: Leak[] = [
  { label: "the token", text: () => STORED_TOKEN },
  { label: "the percent-encoded token", text: () => "tok%2DSECRET%2D1" },
  { label: "the OTP", text: () => OTP },
  { label: "the percent-encoded OTP", text: () => "otp%2DSECRET%2D4" },
  { label: "the percent-encoded OTP beside a stray percent sign", text: () => "50% otp%2DSECRET%2D4" },
  { label: "the percent-encoded session URL", text: (origin) => encodeURIComponent(`${origin}/trading/v1/options/ws/demo?otp=${OTP}`) },
  {
    label: "an OTP with a quote, a backslash and a newline",
    otpUrl: (_id, type, origin) => `${origin}/trading/v1/options/ws/${type}?otp=a%22b%5Cc%0Ad`,
    text: () => 'a"b\\c\nd',
  },
  { label: "the token written with \\u escapes", text: () => STORED_TOKEN.replace(/-/g, "\\u002d") },
  { label: "the session URL", text: (origin) => `${origin}/trading/v1/options/ws/demo?otp=${OTP}` },
  {
    label: "the JSON-escaped session URL",
    text: (origin) => JSON.stringify(`${origin}/trading/v1/options/ws/demo?otp=${OTP}`).slice(1, -1),
  },
];

/** The leaks of a run with no session, where no OTP or session URL is registered. */
export const TOKEN_LEAKS = LEAKS.filter((leak) => leak.label.includes("token"));

/** `LEAKS` as `[label, leak]` pairs, for `test.each`. */
export const LEAK_CASES = LEAKS.map((leak) => [leak.label, leak] as const);

/** A reply value with stray percent signs and digits, which is not a secret. */
export const CLEAN_TEXT = "50% bonus, 12.34%";

/** A reply value with stray backslashes, which is not a secret. */
export const CLEAN_BACKSLASH_TEXT = "C:\\new \\uZZZZ";

/** The reply values that are not secrets and print unchanged. */
export const CLEAN_TEXTS = [CLEAN_TEXT, CLEAN_BACKSLASH_TEXT] as const;

/** `text` as `format` prints it: JSON-escaped in `json` and `ndjson`, as it is in a table. */
export function asPrinted(text: string, format: string): string {
  return format === "table" ? text : JSON.stringify(text).slice(1, -1);
}

export const FORMATS = ["table", "json", "ndjson"] as const;

export const HOLDS_SECRET = "The Deriv API sent a reply that holds a secret, so the CLI won't print it.";

/** `text` with the value of its first `field` property replaced by the string `value`. */
export function injectField(text: string, field: string, value: string): string {
  const pattern = new RegExp(`("${field}":)("(?:[^"\\\\]|\\\\.)*"|[^,}\\]\\s]+)`);
  return text.replace(pattern, (_match, key: string) => `${key}${JSON.stringify(value)}`);
}

/** A handler that answers with `base`'s replies, each with its first `field` set to `value`; `fields` maps a request's key to that field. */
export function injecting(base: StubHandler, fields: Record<string, string>, value: () => string): StubHandler {
  return (request, socket, text) => {
    const name = Object.keys(fields).find((key) => key in request);
    const leaky = Object.create(socket) as typeof socket;
    leaky.send = (data: string) => socket.send(name === undefined ? data : injectField(data, fields[name] as string, value()));
    base(request, leaky, text);
  };
}
