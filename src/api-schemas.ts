import { readdirSync, readFileSync } from "node:fs";
import { Ajv, type ErrorObject, type ValidateFunction } from "ajv";
import { Ajv2020 } from "ajv/dist/2020.js";
import draft04 from "ajv-draft-04";
import { CliError, usage } from "./errors.js";
import { ExitCode } from "./exit-codes.js";
import { isPlainObject } from "./objects.js";
import type { Payload } from "./public-api.js";
import { parseReply, type JsonValue } from "./raw-json.js";

export type Socket = "public" | "account";

export interface WsEntry {
  socket: Socket;
  /** Why `deriv api` won't send the call, and what to use instead. */
  refused?: string;
  /** The command to use instead, in short; set on every refused entry. */
  use_instead?: string;
}

export interface RestEntry {
  method: "GET" | "POST";
  /** The OpenAPI path template, such as `/trading/v1/options/accounts/{accountId}/otp`. */
  path: string;
  refused?: string;
  use_instead?: string;
  /** `false` for an operation sent with no token. */
  sign_in?: boolean;
}

interface OpenApi {
  paths: Record<string, Record<string, unknown>>;
}

/** The confirmed list and the pinned copy, read from one schema folder. */
export interface Schemas {
  ws: ReadonlyMap<string, WsEntry>;
  rest: readonly RestEntry[];
  openapi: OpenApi;
  /** A pinned file parsed with `JSON.parse`, for validation. */
  json(name: string): unknown;
  /** A pinned file parsed so its numbers keep their digits, for printing. */
  raw(name: string): JsonValue;
  /** A validator for the OpenAPI request body at `pointer`. */
  openapiValidator(pointer: string): ValidateFunction;
  /** Whether the pinned copy has a request schema for `name`. */
  hasRequestSchema(name: string): boolean;
  /** The confirmed call names and every field and parameter name their request schemas declare. */
  knownNames(): ReadonlySet<string>;
}

const OPENAPI_FILE = "rest-api-openapi.json";
const OPENAPI_ID = "deriv-api-openapi.json";
const SAFE_NAME = /^\w{1,64}$/;
const PATH_PARAMETER = /^[A-Za-z0-9_-]{1,64}$/;

const NO_CALL = "The payload names no call on the CLI's confirmed list.";
const REST_NOT_LISTED = "That request isn't on the CLI's confirmed list.";

/** The hint for a call or request that isn't on the confirmed list. */
export const CALLS_HINT = "Run `deriv schema` to see the calls.";

/** The error for a schema copy that is missing or can't be read. */
export function noSchemas(): CliError {
  return new CliError(ExitCode.Unexpected, "This CLI was built without its API schemas, so it can't check or show calls. Reinstall it.");
}

function read<T>(url: URL, parse: (text: string) => T): T {
  try {
    return parse(readFileSync(url, "utf8"));
  } catch {
    throw noSchemas();
  }
}

const AJV_OPTIONS = { strict: false, allErrors: false, validateFormats: false, logger: false } as const;
interface Compiler {
  compile(schema: object): ValidateFunction;
}
let ajv07: Compiler | undefined;
let ajv04: Compiler | undefined;
const compiled = new WeakMap<object, ValidateFunction>();

function compile(ajv: Compiler, schema: object): ValidateFunction {
  try {
    return ajv.compile(schema);
  } catch {
    throw noSchemas();
  }
}

/** Validates `value` against a WebSocket schema, using draft-04 rules when its `$schema` says so; returns the errors. */
export function schemaErrors(schema: unknown, value: unknown): ErrorObject[] {
  if (!isPlainObject(schema)) throw noSchemas();
  let validate = compiled.get(schema);
  if (validate === undefined) {
    const isDraft04 = typeof schema.$schema === "string" && schema.$schema.includes("draft-04");
    validate = compile(isDraft04 ? (ajv04 ??= new draft04.default(AJV_OPTIONS)) : (ajv07 ??= new Ajv(AJV_OPTIONS)), schema);
    compiled.set(schema, validate);
  }
  return validate(value) ? [] : (validate.errors ?? []);
}

/** Reads `confirmed.json` and the OpenAPI file from `dir`; per-call schemas are read when needed. */
export function loadSchemas(dir: URL): Schemas {
  const pinned = new URL("deriv-api-v2/", dir);
  const confirmed = read(new URL("confirmed.json", dir), JSON.parse) as unknown;
  if (!isConfirmed(confirmed) || !Object.values(confirmed.ws).every(isWsEntry) || !confirmed.rest.every(isRestEntry)) throw noSchemas();
  const openapi = read(new URL(OPENAPI_FILE, pinned), JSON.parse) as unknown;
  if (!isPlainObject(openapi) || !isPlainObject(openapi.paths)) throw noSchemas();
  let names: Set<string>;
  try {
    names = new Set(readdirSync(pinned));
  } catch {
    throw noSchemas();
  }
  const files = new Map<string, unknown>();
  let ajv2020: Ajv2020 | undefined;
  const openapiValidators = new Map<string, ValidateFunction>();
  let known: Set<string> | undefined;
  const json = (name: string): unknown => {
    if (!files.has(name)) files.set(name, read(new URL(name, pinned), JSON.parse));
    return files.get(name);
  };
  const ws = new Map(Object.entries(confirmed.ws as Record<string, WsEntry>));
  const rest = confirmed.rest as RestEntry[];
  return {
    ws,
    rest,
    openapi: openapi as unknown as OpenApi,
    json,
    raw: (name) => read(new URL(name, pinned), parseReply),
    openapiValidator: (pointer) => {
      let validate = openapiValidators.get(pointer);
      if (validate === undefined) {
        if (ajv2020 === undefined) {
          ajv2020 = new Ajv2020(AJV_OPTIONS);
          try {
            ajv2020.addSchema(openapi, OPENAPI_ID);
          } catch {
            throw noSchemas();
          }
        }
        validate = compile(ajv2020, { $ref: `${OPENAPI_ID}#${pointer.split("/").map(encodeURIComponent).join("/")}` });
        openapiValidators.set(pointer, validate);
      }
      return validate;
    },
    hasRequestSchema: (name) => SAFE_NAME.test(name) && names.has(`${name}_request.schema.json`),
    knownNames: () => {
      if (known !== undefined) return known;
      known = new Set(ws.keys());
      for (const call of ws.keys()) {
        const schema = json(`${call}_request.schema.json`);
        declaredNames(schema, (pointer) => resolvePointer(schema, pointer), known);
      }
      for (const entry of rest) {
        const operation = (openapi.paths as OpenApi["paths"])[entry.path]?.[entry.method.toLowerCase()];
        if (!isPlainObject(operation)) continue;
        declaredNames({ parameters: operation.parameters, requestBody: operation.requestBody }, (pointer) => resolvePointer(openapi, pointer), known);
      }
      return known;
    },
  };
}

const WS_KEYS = new Set(["socket", "refused", "use_instead"]);
const REST_KEYS = new Set(["method", "path", "sign_in", "refused", "use_instead"]);

function isText(value: unknown): value is string {
  return typeof value === "string" && value !== "";
}

/** Whether `confirmed` is exactly `{ ws: object, rest: array }`. */
function isConfirmed(confirmed: unknown): confirmed is { ws: Record<string, unknown>; rest: unknown[] } {
  return isPlainObject(confirmed) && Object.keys(confirmed).length === 2 && isPlainObject(confirmed.ws) && Array.isArray(confirmed.rest);
}

/** Whether a confirmed entry has only `keys`, with `refused` and `use_instead` both absent or both non-empty strings. */
function isEntry(entry: unknown, keys: ReadonlySet<string>): entry is Record<string, unknown> {
  if (!isPlainObject(entry) || !Object.keys(entry).every((key) => keys.has(key))) return false;
  const refused = Object.hasOwn(entry, "refused");
  if (refused !== Object.hasOwn(entry, "use_instead")) return false;
  return !refused || (isText(entry.refused) && isText(entry.use_instead));
}

function isWsEntry(entry: unknown): entry is WsEntry {
  return isEntry(entry, WS_KEYS) && (entry.socket === "public" || entry.socket === "account");
}

function isRestEntry(entry: unknown): entry is RestEntry {
  return (
    isEntry(entry, REST_KEYS) &&
    (entry.method === "GET" || entry.method === "POST") &&
    typeof entry.path === "string" &&
    entry.path.startsWith("/") &&
    (!Object.hasOwn(entry, "sign_in") || entry.sign_in === true || (entry.sign_in === false && entry.method === "GET"))
  );
}

/** Adds every property and parameter name in `schema` to `names`, following local `$ref`s through `resolve` once each. */
function declaredNames(schema: unknown, resolve: (pointer: string) => unknown, names: Set<string>, seen = new Set<string>()): void {
  if (Array.isArray(schema)) {
    for (const item of schema) declaredNames(item, resolve, names, seen);
    return;
  }
  if (!isPlainObject(schema)) return;
  if (typeof schema.$ref === "string" && schema.$ref.startsWith("#/") && !seen.has(schema.$ref)) {
    seen.add(schema.$ref);
    declaredNames(resolve(schema.$ref.slice(1)), resolve, names, seen);
  }
  if (typeof schema.name === "string" && typeof schema.in === "string" && SAFE_NAME.test(schema.name)) names.add(schema.name);
  for (const [key, value] of Object.entries(schema)) {
    if (key === "properties" && isPlainObject(value)) for (const name of Object.keys(value)) if (SAFE_NAME.test(name)) names.add(name);
    declaredNames(isPlainObject(value) && key === "properties" ? Object.values(value) : value, resolve, names, seen);
  }
}

/** The value at a JSON pointer in `document`, or `undefined` when there is none or the pointer is malformed. */
export function resolvePointer(document: unknown, pointer: string): unknown {
  let current = document;
  for (const part of pointer.split("/").slice(1)) {
    let key: string;
    try {
      key = decodeURIComponent(part).replaceAll("~1", "/").replaceAll("~0", "~");
    } catch {
      return undefined;
    }
    if (Array.isArray(current)) current = current[Number(key)];
    else if (isPlainObject(current) && Object.hasOwn(current, key)) current = current[key];
    else return undefined;
  }
  return current;
}

/** The payload's keys that name a WebSocket call: a confirmed call or one the pinned copy has a request schema for. */
export function wsCallNames(schemas: Schemas, payload: Record<string, unknown>): string[] {
  return Object.keys(payload).filter((key) => schemas.ws.has(key) || schemas.hasRequestSchema(key));
}

/** The confirmed operation with `method` whose template matches `path`, each `{name}` matching one plain segment. */
export function matchRest(schemas: Schemas, method: string, path: string): RestEntry | undefined {
  if (!path.startsWith("/") || /[?#]/.test(path)) return undefined;
  const segments = path.slice(1).split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) return undefined;
  return schemas.rest.find((entry) => {
    if (entry.method !== method.toUpperCase()) return false;
    const template = entry.path.slice(1).split("/");
    return (
      template.length === segments.length &&
      template.every((part, index) => {
        const segment = segments[index] ?? "";
        return /^\{[^}]+\}$/.test(part) ? PATH_PARAMETER.test(segment) : part === segment;
      })
    );
  });
}

export interface CheckedWsCall {
  call: string;
  entry: WsEntry;
  /** The payload, its numbers keeping the digits the user typed. */
  payload: Payload;
}

/** Checks a `deriv api ws` payload in order: JSON, object, refused, one confirmed call, no `req_id`, the call's schema, its declared keys. */
export function checkWsPayload(schemas: Schemas, text: string): CheckedWsCall {
  const parsed = parseObject(text, "The payload isn't valid JSON.", "The payload must be a JSON object, such as '{\"time\":1}'.");
  const names = wsCallNames(schemas, parsed);
  for (const name of names) {
    const refused = schemas.ws.get(name)?.refused;
    if (refused !== undefined) throw usage(refused);
  }
  const listed = names.filter((name) => schemas.ws.has(name));
  const [call] = listed;
  const entry = call === undefined ? undefined : schemas.ws.get(call);
  if (call === undefined || entry === undefined) throw usage(`${NO_CALL}${didYouMean(schemas, Object.keys(parsed))}`, CALLS_HINT);
  if (names.length > 1) throw usage("The payload names more than one call. Send one call at a time.");
  if (Object.hasOwn(parsed, "req_id")) throw usage("Leave req_id out of the payload: the CLI adds it.");
  const schema = schemas.json(`${call}_request.schema.json`);
  const hint = `Run \`deriv schema ${call}\` to see its fields.`;
  const [error] = pickError(schemaErrors(schema, parsed));
  if (error !== undefined) throw usage(schemaMessage(schemas, error, schema, parsed, call, "The payload"), hint);
  const declared = isPlainObject(schema) && isPlainObject(schema.properties) ? Object.keys(schema.properties) : [call];
  const extra = Object.keys(parsed).find((key) => !declared.includes(key));
  if (extra !== undefined) throw usage(unknownField(schemas.knownNames(), "The payload", extra, call), hint);
  return { call, entry, payload: parseReply(text) as Payload };
}

/** Checks a `deriv api rest` request before its body is read, in order: confirmed, refused, then whether `--body` is allowed or needed. */
export function checkRestRequest(schemas: Schemas, method: string, path: string, hasBody: boolean): RestEntry {
  const entry = matchRest(schemas, method, path);
  if (entry === undefined) throw usage(REST_NOT_LISTED, CALLS_HINT);
  if (entry.refused !== undefined) throw usage(entry.refused);
  if (entry.method === "GET") {
    if (hasBody) throw usage("GET requests take no --body.");
    return entry;
  }
  const operation = schemas.openapi.paths[entry.path]?.[entry.method.toLowerCase()];
  const takesBody = isPlainObject(operation) && isPlainObject(operation.requestBody);
  if (!takesBody && hasBody) throw usage("This request takes no --body.");
  if (takesBody && !hasBody) throw usage("This request needs --body.");
  return entry;
}

/** Parses and validates the `--body` of a request `checkRestRequest` passed with a body. */
export function checkRestBody(schemas: Schemas, entry: RestEntry, bodyText: string): Payload {
  const parsed = parseObject(bodyText, "--body isn't valid JSON.", "--body must be a JSON object.");
  const pointer = ["", "paths", entry.path, entry.method.toLowerCase(), "requestBody", "content", "application/json", "schema"]
    .map((part) => part.replaceAll("~", "~0").replaceAll("/", "~1"))
    .join("/");
  const validate = schemas.openapiValidator(pointer);
  const [error] = validate(parsed) ? [] : pickError(validate.errors ?? []);
  if (error !== undefined) {
    const schema = followRefs(schemas.openapi, resolvePointer(schemas.openapi, pointer));
    const hint = `Run \`deriv schema ${entry.method} ${entry.path}\` to see its fields.`;
    throw usage(schemaMessage(schemas, error, schema, parsed, "this request", "--body"), hint);
  }
  return parseReply(bodyText) as Payload;
}

/** Follows a chain of local `$ref`s at the top of `schema`; `keepSiblings` merges each `$ref` node's other keys over its target and stops at one that isn't an object. */
export function followRefs(document: unknown, schema: unknown, { keepSiblings = false } = {}): unknown {
  const seen = new Set<string>();
  let current = schema;
  while (isPlainObject(current) && typeof current.$ref === "string" && current.$ref.startsWith("#/") && !seen.has(current.$ref)) {
    seen.add(current.$ref);
    const target = resolvePointer(document, current.$ref.slice(1));
    if (!keepSiblings) current = target;
    else if (!isPlainObject(target)) return current;
    else current = { ...target, ...Object.fromEntries(Object.entries(current).filter(([key]) => key !== "$ref")) };
  }
  return current;
}

/** The message for a schema error; a `required` error at the root names every missing top-level field in schema order. */
function schemaMessage(schemas: Schemas, error: ErrorObject, schema: unknown, parsed: Record<string, unknown>, call: string, root: string): string {
  if (error.keyword === "required" && error.instancePath === "") {
    const required = isPlainObject(schema) && Array.isArray(schema.required) ? schema.required : [];
    const names = required
      .filter((name): name is string => typeof name === "string" && SAFE_NAME.test(name) && !Object.hasOwn(parsed, name))
      .map((name) => `\`${name}\``);
    if (names.length === 1) return `${root} is missing the field ${names.join("")}.`;
    if (names.length > 1) return `${root} is missing the fields ${names.slice(0, -1).join(", ")} and ${names.at(-1) ?? ""}.`;
  }
  return fieldMessage(error, call, schemas.knownNames(), root);
}

/** " Did you mean `<name>`?" when exactly one confirmed call is closest to one of `keys`, within an edit distance of 2; else "". */
export function didYouMean(schemas: Schemas, keys: readonly string[]): string {
  let best = 3;
  let closest = new Set<string>();
  for (const key of keys.filter((candidate) => SAFE_NAME.test(candidate))) {
    for (const name of schemas.ws.keys()) {
      if (name === key) continue;
      const distance = editDistance(key, name);
      if (distance < best) [best, closest] = [distance, new Set([name])];
      else if (distance === best) closest.add(name);
    }
  }
  const [only] = closest;
  return closest.size === 1 && only !== undefined ? ` Did you mean \`${only}\`?` : "";
}

/** The optimal string alignment distance: insertions, deletions, substitutions and adjacent swaps. */
function editDistance(a: string, b: string): number {
  const width = b.length + 1;
  const cells = Array.from({ length: (a.length + 1) * width }, (_, index) => (index < width ? index : index % width === 0 ? index / width : 0));
  const at = (i: number, j: number) => cells[i * width + j] ?? 0;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      let distance = Math.min(at(i - 1, j) + 1, at(i, j - 1) + 1, at(i - 1, j - 1) + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) distance = Math.min(distance, at(i - 2, j - 2) + 1);
      cells[i * width + j] = distance;
    }
  }
  return at(a.length, b.length);
}

/** Parses `text` as a JSON object, with `notJson` and `notObject` as the usage errors. */
export function parseObject(text: string, notJson: string, notObject: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw usage(notJson);
  }
  if (!isPlainObject(parsed)) throw usage(notObject);
  return parsed;
}

/** The error to report: a `oneOf` or `anyOf` at the shallowest path, so one branch isn't described alone, else the first. */
function pickError(errors: ErrorObject[]): ErrorObject[] {
  const combined = errors
    .filter((error) => error.keyword === "oneOf" || error.keyword === "anyOf")
    .sort((a, b) => depth(a.instancePath) - depth(b.instancePath));
  return combined.length > 0 ? combined : errors;
}

function depth(path: string): number {
  return path === "" ? 0 : path.split("/").length;
}

const TYPE_NAMES: Record<string, string> = {
  string: "a string",
  number: "a number",
  integer: "an integer",
  object: "an object",
  array: "a list",
  boolean: "true or false",
  null: "null",
};

const COMPARISONS: Record<string, string> = { ">=": "at least", "<=": "at most", ">": "greater than", "<": "less than" };

/** A message for a validation error, built from its keyword, path and the schema's own values, never from what the user typed. */
export function fieldMessage(error: ErrorObject, call: string, known: ReadonlySet<string>, root = "The payload"): string {
  const path =
    error.instancePath === ""
      ? ""
      : error.instancePath
          .split("/")
          .slice(1)
          .map((segment) => (known.has(segment) || /^\d{1,10}$/.test(segment) ? segment : "*"))
          .join("/");
  const subject = path === "" ? root : `\`/${path}\``;
  const params = error.params as Record<string, unknown>;
  switch (error.keyword) {
    case "type": {
      const types = (Array.isArray(params.type) ? params.type : String(params.type).split(",")).map(
        (type) => TYPE_NAMES[String(type)] ?? String(type),
      );
      return `${subject} must be ${types.join(" or ")}.`;
    }
    case "enum":
    case "const": {
      const allowed = error.keyword === "enum" ? params.allowedValues : [params.allowedValue];
      const listable =
        Array.isArray(allowed) &&
        allowed.length <= 10 &&
        allowed.every((value) => (typeof value === "string" || typeof value === "number") && String(value).length <= 32);
      return listable ? `${subject} must be one of: ${allowed.join(", ")}.` : `${subject} must be one of the allowed values.`;
    }
    case "pattern":
    case "format":
      return `${subject} doesn't have the format this call expects.`;
    case "minimum":
    case "maximum":
    case "exclusiveMinimum":
    case "exclusiveMaximum":
      return `${subject} must be ${COMPARISONS[String(params.comparison)] ?? "within"} ${String(params.limit)}.`;
    case "minLength":
      return `${subject} must be at least ${String(params.limit)} characters.`;
    case "maxLength":
      return `${subject} must be at most ${String(params.limit)} characters.`;
    case "minItems":
      return `${subject} must have at least ${String(params.limit)} items.`;
    case "maxItems":
      return `${subject} must have at most ${String(params.limit)} items.`;
    case "uniqueItems":
      return `${subject} must not repeat an item.`;
    case "required":
      return path === ""
        ? `${root} is missing the field \`${String(params.missingProperty)}\`.`
        : `${subject} is missing the field \`${String(params.missingProperty)}\`.`;
    case "additionalProperties":
      return unknownField(known, subject, String(params.additionalProperty), call);
    default:
      return `${subject} doesn't match what this call expects.`;
  }
}

/** Names a field the call doesn't take only when the pinned copy declares that name somewhere, so a pasted secret is never shown. */
function unknownField(known: ReadonlySet<string>, subject: string, name: string, call: string): string {
  return known.has(name) ? `${subject} has a field ${call} doesn't take: \`${name}\`.` : `${subject} has a field this call doesn't take.`;
}
