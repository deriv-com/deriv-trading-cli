import type { Command } from "commander";
import { CALLS_HINT, didYouMean, followRefs, loadSchemas, matchRest, resolvePointer, type RestEntry, type Schemas } from "./api-schemas.js";
import type { CommandDeps } from "./command-deps.js";
import { usage } from "./errors.js";
import { isPlainObject } from "./objects.js";
import { writeData, type Row, type Writer } from "./output.js";
import { isRow } from "./public-api.js";
import { isRawNumber, type JsonValue } from "./raw-json.js";

const NOT_LISTED = "That call isn't on the CLI's confirmed list.";

const EXAMPLES = `
Examples:
  deriv schema
  deriv schema ticks
  deriv schema GET /trading/v1/options/accounts
`;

export function addSchemaCommand(program: Command, { io, format, context }: CommandDeps): void {
  const command = program
    .command("schema")
    .description("Show the confirmed calls, or one call's request and response schema. No sign-in or connection needed.")
    .usage("[options] [<call> | <METHOD> <path>]")
    .argument("[call-or-method]", "WebSocket call, such as proposal, or the REST method, such as GET, followed by the path.")
    .argument("[path]", "REST path, such as /trading/v1/options/accounts.")
    .action((first: string | undefined, path: string | undefined) => {
      const schemas = loadSchemas(context.schemasDir);
      if (first === undefined) {
        writeData(callList(schemas), format, io.stdout, io.stderr);
        return;
      }
      const record = path === undefined ? wsRecord(schemas, first) : restRecord(schemas, first, path);
      if (format === "table") writeSchemaTable(record, io.stdout);
      else writeData(record, format, io.stdout);
    });
  if (format === "table") command.addHelpText("after", EXAMPLES);
}

function restCall(entry: RestEntry): string {
  return `${entry.method} ${entry.path}`;
}

/** The confirmed WebSocket calls in alphabetical order, then the REST operations in the file's order. */
function callList(schemas: Schemas): Row[] {
  const ws = [...schemas.ws.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([call, entry]) => ({ call, socket: entry.socket, use_instead: entry.use_instead ?? null }));
  const rest = schemas.rest.map((entry) => ({ call: restCall(entry), socket: "gateway", use_instead: entry.use_instead ?? null }));
  return [...ws, ...rest];
}

function wsRecord(schemas: Schemas, call: string): Row {
  const entry = schemas.ws.get(call);
  if (entry === undefined) throw usage(`${NOT_LISTED}${didYouMean(schemas, [call])}`, CALLS_HINT);
  return {
    call,
    socket: entry.socket,
    use_instead: entry.use_instead ?? null,
    request: schemas.raw(`${call}_request.schema.json`),
    response: schemas.raw(`${call}_response.schema.json`),
  };
}

function restRecord(schemas: Schemas, method: string, path: string): Row {
  const entry =
    schemas.rest.find((candidate) => candidate.method === method.toUpperCase() && candidate.path === path) ?? matchRest(schemas, method, path);
  if (entry === undefined) throw usage(NOT_LISTED, CALLS_HINT);
  const document = schemas.raw("rest-api-openapi.json");
  const paths = isPlainObject(document) ? document.paths : undefined;
  const pathItem = isPlainObject(paths) ? paths[entry.path] : undefined;
  const operation = isPlainObject(pathItem) ? pathItem[entry.method.toLowerCase()] : undefined;
  const found = isPlainObject(operation) ? operation : {};
  const requestBody = isPlainObject(found.requestBody) ? found.requestBody : {};
  const responses = isPlainObject(found.responses) ? found.responses : {};
  const success = Object.entries(responses).find(([status]) => status.startsWith("2"))?.[1];
  return {
    call: restCall(entry),
    socket: "gateway",
    use_instead: entry.use_instead ?? null,
    request: inlineRefs({ parameters: found.parameters ?? [], body: mediaSchema(requestBody.content) }, document),
    response: inlineRefs(isPlainObject(success) ? mediaSchema(success.content) : null, document),
  };
}

/** The schema of the first media type in an OpenAPI `content`, or `null`. */
function mediaSchema(content: JsonValue | undefined): JsonValue {
  if (!isPlainObject(content)) return null;
  const [media] = Object.values(content);
  return isPlainObject(media) && media.schema !== undefined ? media.schema : null;
}

/** Replaces each local `$ref` with what it points to, keeping one that would recurse into itself. */
function inlineRefs(value: JsonValue, document: JsonValue, seen: readonly string[] = []): JsonValue {
  if (Array.isArray(value)) return value.map((item) => inlineRefs(item, document, seen));
  if (!isPlainObject(value)) return value;
  const { $ref: ref, ...rest } = value;
  const siblings = Object.fromEntries(Object.entries(rest).map(([key, item]) => [key, inlineRefs(item, document, seen)]));
  if (typeof ref !== "string" || !ref.startsWith("#/") || seen.includes(ref)) return ref === undefined ? siblings : { $ref: ref, ...siblings };
  const target = resolvePointer(document, ref.slice(1)) as JsonValue | undefined;
  if (target === undefined) return { $ref: ref, ...siblings };
  const resolved = inlineRefs(target, document, [...seen, ref]);
  return isPlainObject(resolved) ? { ...resolved, ...siblings } : resolved;
}

/** Writes `call`, `socket` and `use_instead` as label and value rows, then one row per request field, then how to see the full schemas. */
function writeSchemaTable(record: Row, out: Writer): void {
  const rows = Object.entries(record).filter(([key, value]) => key !== "request" && key !== "response" && !(key === "use_instead" && value === null));
  writeData(Object.fromEntries(rows), "table", out);
  // The CLI adds req_id itself and refuses a payload that sets it.
  const fields =
    record.socket === "gateway" ? restFields(record.request) : propertyRows(record.request, record.request).filter((row) => row.field !== "req_id");
  out.write("\n");
  if (fields.length > 0) writeData(fields, "table", out);
  else out.write("This request takes no fields.\n");
  out.write("\nRun with --output json for the full request and response schemas.\n");
}

/** One row per path or query parameter, then one per top-level body property; headers are left out because the CLI sets them. */
function restFields(request: JsonValue | undefined): Row[] {
  if (!isPlainObject(request)) return [];
  const parameters = Array.isArray(request.parameters) ? request.parameters : [];
  const rows = parameters
    .filter(isRow)
    .flatMap((parameter) =>
      (parameter.in === "path" || parameter.in === "query") && typeof parameter.name === "string"
        ? [
            fieldRow(
              parameter.name,
              isPlainObject(parameter.schema) ? parameter.schema : {},
              parameter.required === true,
              parameter.description,
              request,
            ),
          ]
        : [],
    );
  return [...rows, ...propertyRows(request.body, request)];
}

/** One row per top-level property of an object schema, in schema order; local `$ref`s resolve against `root`. */
function propertyRows(schema: JsonValue | undefined, root: JsonValue | undefined): Row[] {
  if (!isPlainObject(schema) || !isPlainObject(schema.properties)) return [];
  const required = Array.isArray(schema.required) ? schema.required : [];
  return Object.entries(schema.properties).map(([name, property]) => {
    const found = followRefs(root, property, { keepSiblings: true }) as JsonValue | undefined;
    const row = isPlainObject(found) ? found : {};
    return fieldRow(name, row, required.includes(name), row.description, root);
  });
}

function fieldRow(field: string, schema: Row, required: boolean, description: JsonValue | undefined, root: JsonValue | undefined): Row {
  return { field, type: typeName(schema, root), required: required ? "yes" : "", details: details(schema, description) };
}

/** The schema's `type`, or its `oneOf` or `anyOf` branch types, joined with " or "; `depth` stops a `$ref` cycle. */
function typeName(schema: JsonValue | undefined, root: JsonValue | undefined, depth = 0): string {
  if (!isPlainObject(schema) || depth > 8) return "";
  if (typeof schema.type === "string") return schema.type;
  if (Array.isArray(schema.type)) return schema.type.filter((type) => typeof type === "string").join(" or ");
  const branches = Array.isArray(schema.oneOf) ? schema.oneOf : Array.isArray(schema.anyOf) ? schema.anyOf : [];
  return [
    ...new Set(
      branches
        .map((branch) => typeName(followRefs(root, branch, { keepSiblings: true }) as JsonValue | undefined, root, depth + 1))
        .filter((type) => type !== ""),
    ),
  ].join(" or ");
}

/** The allowed values when there are at most 10 short ones, else the description cut to 80 characters. */
function details(schema: Row, description: JsonValue | undefined): string {
  const values = Array.isArray(schema.enum) ? schema.enum.map((value) => (isRawNumber(value) ? value.rawJSON : value)) : undefined;
  if (values !== undefined && values.length <= 10 && values.every((value) => typeof value === "string" && value.length <= 32)) {
    return `one of: ${values.join(", ")}`;
  }
  if (typeof description !== "string") return "";
  const text = description.replace(/\s+/g, " ").trim();
  return text.length > 80 ? `${text.slice(0, 79)}…` : text;
}
