import type { ErrorObject } from "ajv";
import { fieldMessage, parseObject, schemaErrors } from "./api-schemas.js";
import { CliError, usage } from "./errors.js";
import { ExitCode } from "./exit-codes.js";
import { isPlainObject } from "./objects.js";
import type { Payload } from "./public-api.js";
import { parseReply, rawNumber, type JsonValue, type RawNumber } from "./raw-json.js";

/** One `--param name=value`, its value as typed. */
export type ParamEntry = [name: string, value: string];

/** Where the strategy parameters come from: `--params`, each `--param`, and `--amount`. */
export interface ParamSources {
  params?: Payload;
  paramList?: readonly ParamEntry[];
  amount?: RawNumber;
}

const PARAM_NAME = /^\w{1,64}$/;
const JSON_NUMBER = /^-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?$/;
const JSON_INTEGER = /^-?(0|[1-9]\d*)$/;
const CANT_CHECK = "The Deriv API sent a strategy the CLI can't check, so nothing was started.";

/** The commander parser for a repeatable `--param name=value`. */
export function parseParamOption(value: string, previous: ParamEntry[] = []): ParamEntry[] {
  const at = value.indexOf("=");
  const name = value.slice(0, at);
  if (at < 0 || !PARAM_NAME.test(name)) throw usage("Enter each parameter as name=value, such as initial_stake=10.00.");
  if (previous.some(([given]) => given === name)) throw usage("Give each parameter once.");
  return [...previous, [name, value.slice(at + 1)]];
}

/** The commander parser for `--params`: a JSON object, given once, its numbers keeping their digits. */
export function parseParamsJson(text: string, previous?: Payload): Payload {
  if (previous !== undefined) throw usage("Give --params once; put all the parameters in one JSON object, or use --param for each.");
  parseObject(text, "--params isn't valid JSON.", `--params must be a JSON object, such as '{"initial_stake":"10.00"}'.`);
  return parseReply(text) as Payload;
}

/** Refuses a name given in both `--param` and `--params`, and `--amount` with an `initial_stake` parameter. */
export function checkParamSources({ params = {}, paramList = [], amount }: ParamSources): void {
  if (paramList.some(([name]) => Object.hasOwn(params, name))) throw usage("Give each parameter once, with --param or in --params.");
  if (amount !== undefined && (Object.hasOwn(params, "initial_stake") || paramList.some(([name]) => name === "initial_stake"))) {
    throw usage("Give the initial stake with --amount or initial_stake, not both.");
  }
}

/** Merges `--params`, each `--param` typed by the schema, then `--amount` as `initial_stake`; returns the value to send and a plain copy to validate. */
export function buildStrategyParams(schema: unknown, sources: ParamSources, strategyId?: string): { send: Payload; plain: Record<string, unknown> } {
  strategyErrors(schema, {});
  const properties = isPlainObject(schema) && isPlainObject(schema.properties) ? schema.properties : {};
  const hint = strategyId === undefined ? undefined : parametersHint(strategyId);
  const send: Payload = { ...sources.params };
  for (const [name, value] of sources.paramList ?? []) {
    send[name] = Object.hasOwn(properties, name) ? typed(name, value, properties[name], Object.keys(properties), hint) : value;
  }
  if (sources.amount !== undefined) {
    if (!Object.hasOwn(properties, "initial_stake")) throw usage("This strategy takes no initial_stake, so leave out --amount.");
    send.initial_stake = typed("initial_stake", sources.amount.rawJSON, properties.initial_stake, Object.keys(properties), hint);
  }
  return { send, plain: plainParams(send) };
}

/** A plain copy of the parameters, with each raw number as a JSON number, for checking what will be sent. */
export function plainParams(params: Payload): Record<string, unknown> {
  return JSON.parse(JSON.stringify(params)) as Record<string, unknown>;
}

/** A `--param` value as the schema's type for `name` wants it. */
function typed(name: string, value: string, property: unknown, known: readonly string[], hint: string | undefined): JsonValue {
  const type = isPlainObject(property) ? property.type : undefined;
  const wrongType = () => usage(fieldMessage(typeError(name, String(type)), "this strategy", new Set(known)), hint);
  switch (type) {
    case "string":
      return value;
    case "number":
    case "integer":
      if (!(type === "number" ? JSON_NUMBER : JSON_INTEGER).test(value)) throw wrongType();
      return rawNumber(value);
    case "boolean":
      if (value !== "true" && value !== "false") throw wrongType();
      return value === "true";
    default:
      throw usage(`Give \`${name}\` in --params.`, hint);
  }
}

function typeError(name: string, type: string): ErrorObject {
  return { keyword: "type", instancePath: `/${name}`, schemaPath: "", params: { type } };
}

/** Checks the plain parameters against the strategy's `parameters` schema, reporting the first problem without repeating any value or undeclared name. */
export function checkStrategyParams(schema: unknown, plain: Record<string, unknown>, strategyId: string): void {
  const [error] = strategyErrors(schema, plain);
  if (error === undefined || !isPlainObject(schema)) return;
  const hint = parametersHint(strategyId);
  const required = Array.isArray(schema.required) ? schema.required : [];
  const missing = required
    .filter((name): name is string => typeof name === "string" && PARAM_NAME.test(name) && !Object.hasOwn(plain, name))
    .map((name) => `\`${name}\``);
  if (missing.length === 1) throw usage(`The strategy needs the parameter ${missing.join("")}.`, hint);
  if (missing.length > 1) throw usage(`The strategy needs the parameters ${missing.slice(0, -1).join(", ")} and ${missing.at(-1) ?? ""}.`, hint);
  if (error.keyword === "additionalProperties" && error.instancePath === "") {
    throw usage("One of the parameters isn't one this strategy takes.", hint);
  }
  const known = new Set(isPlainObject(schema.properties) ? Object.keys(schema.properties) : []);
  throw usage(fieldMessage(error, "this strategy", known, "The strategy parameters"), hint);
}

const plainSchemas = new WeakMap<object, unknown>();

/** Validates against a strategy's schema, read with plain numbers so ajv can compile it; exits 1 when it isn't a schema the CLI can compile. */
function strategyErrors(schema: unknown, plain: Record<string, unknown>): ErrorObject[] {
  if (!isPlainObject(schema)) throw new CliError(ExitCode.Unexpected, CANT_CHECK);
  let copy = plainSchemas.get(schema);
  if (copy === undefined) plainSchemas.set(schema, (copy = JSON.parse(JSON.stringify(schema))));
  try {
    return schemaErrors(copy, plain);
  } catch {
    throw new CliError(ExitCode.Unexpected, CANT_CHECK);
  }
}

export function parametersHint(strategyId: string): string {
  return `Run \`deriv auto strategies ${strategyId}\` to see its parameters.`;
}
