import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, test } from "vitest";
import type { ErrorObject } from "ajv";
import {
  checkRestBody,
  checkRestRequest,
  checkWsPayload,
  didYouMean,
  fieldMessage,
  loadSchemas,
  matchRest,
  schemaErrors,
  type Schemas,
} from "../src/api-schemas.js";
import { CliError } from "../src/errors.js";

const PINNED = new URL("../schemas/deriv-api-v2/", import.meta.url);

function readJson(url: URL): unknown {
  return JSON.parse(readFileSync(url, "utf8"));
}

interface ConfirmedFile {
  ws: Record<string, { socket: string; refused?: string; use_instead?: string }>;
  rest: { method: string; path: string; refused?: string; use_instead?: string; sign_in?: boolean }[];
}

interface LooseConfirmed {
  ws: Record<string, Record<string, unknown>>;
  rest: Record<string, unknown>[];
}

const REFUSED_MESSAGES: Record<string, string> = {
  buy: "`deriv api` doesn't send buy: use `deriv trade buy` instead.",
  sell: "`deriv api` doesn't send sell: use `deriv trade sell` instead.",
  cancel: "`deriv api` doesn't send cancel: use `deriv trade cancel` instead.",
  contract_update: "`deriv api` doesn't send contract_update: use `deriv trade update` instead.",
  auto_start: "`deriv api` doesn't send auto_start: use `deriv auto start` instead.",
  auto_resume: "`deriv api` doesn't send auto_resume: use `deriv auto resume` instead.",
  logout: "`deriv api` doesn't send logout: use `deriv auth logout` instead.",
  "POST /trading/v1/options/accounts": "`deriv api` doesn't send this request: use `deriv accounts create` instead.",
  "POST /trading/v1/options/accounts/{account_id}/reset-demo-balance":
    "`deriv api` doesn't send this request: use `deriv accounts reset-demo` instead.",
  "POST /trading/v1/options/accounts/{accountId}/otp":
    "`deriv api` doesn't send this request: the one-time session URL is a secret the CLI never prints. Send account calls with `deriv api ws`.",
};

describe("the pinned schema copy", () => {
  test("[SCH-001] release.json names a production tag and the zip's SHA-256", () => {
    const release = readJson(new URL("release.json", PINNED)) as { tag: string; sha256: string };
    expect(Object.keys(release).sort()).toEqual(["sha256", "tag"]);
    expect(release.tag).toMatch(/^production_v\d{8}_\d+$/);
    expect(release.sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  test("[SCH-001] every pinned file is a JSON object, and the OpenAPI file has openapi and paths", () => {
    const names = readdirSync(PINNED);
    expect(names.length).toBeGreaterThan(100);
    for (const name of names) {
      const value = readJson(new URL(name, PINNED));
      expect(typeof value === "object" && value !== null && !Array.isArray(value), name).toBe(true);
    }
    const openapi = readJson(new URL("rest-api-openapi.json", PINNED)) as Record<string, unknown>;
    expect(openapi).toHaveProperty("openapi");
    expect(openapi).toHaveProperty("paths");
  });
});

describe("schemas/confirmed.json", () => {
  const confirmed = readJson(new URL("../schemas/confirmed.json", import.meta.url)) as ConfirmedFile;
  const openapi = readJson(new URL("rest-api-openapi.json", PINNED)) as { paths: Record<string, Record<string, unknown>> };

  test("[SCH-002] every WebSocket call has both schema files and every REST operation is in the OpenAPI file", () => {
    const names = new Set(readdirSync(PINNED));
    for (const call of Object.keys(confirmed.ws)) {
      expect(names.has(`${call}_request.schema.json`), call).toBe(true);
      expect(names.has(`${call}_response.schema.json`), call).toBe(true);
    }
    for (const { method, path } of confirmed.rest) {
      expect(openapi.paths[path]?.[method.toLowerCase()], `${method} ${path}`).toBeDefined();
    }
  });

  test("[SCH-002] the public, account, refused and open REST sets are the confirmed ones", () => {
    const ws = Object.entries(confirmed.ws);
    const sorted = (list: string[]) => [...list].sort();
    expect(sorted(ws.filter(([, entry]) => entry.socket === "public").map(([call]) => call))).toEqual(
      sorted([
        "active_symbols",
        "contracts_for",
        "ticks_history",
        "proposal",
        "trading_times",
        "ticks",
        "contracts_list",
        "time",
        "auto_list_strategies",
      ]),
    );
    expect(ws.every(([, entry]) => entry.socket === "public" || entry.socket === "account")).toBe(true);
    expect(sorted(ws.filter(([, entry]) => entry.socket === "account" && entry.refused === undefined).map(([call]) => call))).toEqual(
      sorted([
        "portfolio",
        "proposal_open_contract",
        "contract_update_history",
        "statement",
        "profit_table",
        "balance",
        "transaction",
        "auto_get",
        "auto_list",
        "auto_pause",
        "auto_stop",
        "forget",
        "forget_all",
        "ping",
      ]),
    );
    const refused = [
      ...ws.filter(([, entry]) => entry.refused !== undefined).map(([call, entry]) => [call, entry.refused]),
      ...confirmed.rest.filter((entry) => entry.refused !== undefined).map((entry) => [`${entry.method} ${entry.path}`, entry.refused]),
    ];
    expect(Object.fromEntries(refused)).toEqual(REFUSED_MESSAGES);
    const open = confirmed.rest.filter((entry) => entry.refused === undefined);
    expect(open).toEqual([
      { method: "GET", path: "/trading/v1/options/accounts" },
      { method: "GET", path: "/v1/health", sign_in: false },
    ]);
  });

  test("[SCH-010] every refused entry has a short use_instead", () => {
    const useInstead = [
      ...Object.entries(confirmed.ws).map(([call, entry]) => [call, entry.use_instead]),
      ...confirmed.rest.map((entry) => [`${entry.method} ${entry.path}`, entry.use_instead]),
    ].filter(([, value]) => value !== undefined);
    expect(Object.fromEntries(useInstead)).toEqual({
      buy: "deriv trade buy",
      sell: "deriv trade sell",
      cancel: "deriv trade cancel",
      contract_update: "deriv trade update",
      auto_start: "deriv auto start",
      auto_resume: "deriv auto resume",
      logout: "deriv auth logout",
      "POST /trading/v1/options/accounts": "deriv accounts create",
      "POST /trading/v1/options/accounts/{account_id}/reset-demo-balance": "deriv accounts reset-demo",
      "POST /trading/v1/options/accounts/{accountId}/otp": "deriv api ws (the URL is a secret)",
    });
  });

  test.each([
    ["auto-strategies.json", "auto_list_strategies_response.schema.json"],
    ["auto-run.json", "auto_get_response.schema.json"],
  ])("[AUTO-002] the recorded %s validates against its pinned response schema", (name, schema) => {
    const reply = readJson(new URL(`./fixtures/${name}`, import.meta.url));
    expect(schemaErrors(readJson(new URL(schema, PINNED)), reply)).toEqual([]);
  });

  test("[SCH-002] no name or path is in an out-of-scope area", () => {
    const names = [...Object.keys(confirmed.ws), ...confirmed.rest.map((entry) => entry.path)];
    for (const name of names) expect(name).not.toMatch(/payment_agent|payment-agent|wallet|transfer|markup|nickname|bulk|legacy/);
  });
});

const NO_SCHEMAS = "This CLI was built without its API schemas, so it can't check or show calls. Reinstall it.";
const FIXTURE_SCHEMAS = new URL("./fixtures/schemas/", import.meta.url);

/** A temp copy of the fixture schemas, changed by `change`. */
function tempSchemas(change: (dir: string) => void = () => {}): URL {
  const dir = mkdtempSync(join(tmpdir(), "deriv-schemas-"));
  cpSync(fileURLToPath(FIXTURE_SCHEMAS), dir, { recursive: true });
  change(dir);
  return pathToFileURL(`${dir}/`);
}

function thrown(run: () => unknown): CliError {
  try {
    run();
  } catch (error) {
    if (error instanceof CliError) return error;
    throw error;
  }
  throw new Error("Nothing was thrown.");
}

describe("loadSchemas", () => {
  test.each([
    ["a missing folder", () => pathToFileURL(`${mkdtempSync(join(tmpdir(), "deriv-schemas-"))}/nothing/`)],
    ["a missing confirmed.json", () => tempSchemas((dir) => rmSync(join(dir, "confirmed.json")))],
    ["a missing OpenAPI file", () => tempSchemas((dir) => rmSync(join(dir, "deriv-api-v2", "rest-api-openapi.json")))],
    ["a confirmed.json that isn't JSON", () => tempSchemas((dir) => writeFileSync(join(dir, "confirmed.json"), "{"))],
  ])("[SCH-005] %s fails with the missing-copy message", (_name, dir) => {
    const error = thrown(() => loadSchemas(dir()));
    expect(error.exitCode).toBe(1);
    expect(error.message).toBe(NO_SCHEMAS);
  });

  test.each([
    ["a refused WebSocket call", (confirmed: ConfirmedFile) => delete confirmed.ws.buy?.use_instead],
    ["a refused REST request", (confirmed: ConfirmedFile) => delete confirmed.rest.find((entry) => entry.refused !== undefined)?.use_instead],
    ["a use_instead that isn't a string", (confirmed: ConfirmedFile) => Object.assign(confirmed.ws.logout ?? {}, { use_instead: 1 })],
  ])("[SCH-010] %s with no use_instead string is a broken copy", (_name, change) => {
    const dir = () =>
      tempSchemas((root) => {
        const file = join(root, "confirmed.json");
        const confirmed = readJson(pathToFileURL(file)) as ConfirmedFile;
        change(confirmed);
        writeFileSync(file, JSON.stringify(confirmed));
      });
    const error = thrown(() => loadSchemas(dir()));
    expect(error.exitCode).toBe(1);
    expect(error.message).toBe(NO_SCHEMAS);
  });

  test.each([
    ["a mistyped socket", (confirmed: ConfirmedFile) => Object.assign(confirmed.ws.time ?? {}, { socket: "publc" })],
    ["a REST entry with no path", (confirmed: ConfirmedFile) => delete (confirmed.rest[0] as Partial<ConfirmedFile["rest"][number]>).path],
    ["a REST method that isn't a string", (confirmed: ConfirmedFile) => Object.assign(confirmed.rest[0] ?? {}, { method: 1 })],
  ])("[SCH-005] confirmed.json with %s is a broken copy", (_name, change) => {
    const dir = tempSchemas((root) => {
      const file = join(root, "confirmed.json");
      const confirmed = readJson(pathToFileURL(file)) as ConfirmedFile;
      change(confirmed);
      writeFileSync(file, JSON.stringify(confirmed));
    });
    const error = thrown(() => loadSchemas(dir));
    expect(error.exitCode).toBe(1);
    expect(error.message).toBe(NO_SCHEMAS);
  });

  test.each([
    [
      '"refuse" in place of "refused" on buy',
      (confirmed: LooseConfirmed) => {
        const { refused, ...buy } = confirmed.ws.buy ?? {};
        confirmed.ws.buy = { ...buy, refuse: refused };
      },
    ],
    ['"refused": null', (confirmed: LooseConfirmed) => Object.assign(confirmed.ws.buy ?? {}, { refused: null })],
    ['"refused": ""', (confirmed: LooseConfirmed) => Object.assign(confirmed.ws.buy ?? {}, { refused: "" })],
    ["refused without use_instead", (confirmed: LooseConfirmed) => delete confirmed.ws.logout?.use_instead],
    ["use_instead without refused", (confirmed: LooseConfirmed) => Object.assign(confirmed.ws.time ?? {}, { use_instead: "deriv trade buy" })],
    ["an unknown key on a REST entry", (confirmed: LooseConfirmed) => Object.assign(confirmed.rest[0] ?? {}, { auth: false })],
    ['"sign_in": "no"', (confirmed: LooseConfirmed) => Object.assign(confirmed.rest[0] ?? {}, { sign_in: "no" })],
    [
      '"sign_in": false on a POST entry',
      (confirmed: LooseConfirmed) => Object.assign(confirmed.rest.find((entry) => entry.method === "POST") ?? {}, { sign_in: false }),
    ],
    ["an extra top-level key", (confirmed: LooseConfirmed) => Object.assign(confirmed, { version: 1 })],
  ])("[SCH-002] confirmed.json with %s fails closed with the missing-copy message", (_name, change) => {
    const dir = tempSchemas((root) => {
      const file = join(root, "confirmed.json");
      const confirmed = readJson(pathToFileURL(file)) as LooseConfirmed;
      change(confirmed);
      writeFileSync(file, JSON.stringify(confirmed));
    });
    const error = thrown(() => loadSchemas(dir));
    expect(error.exitCode).toBe(1);
    expect(error.message).toBe(NO_SCHEMAS);
  });

  test.each([
    ["missing", (dir: string) => rmSync(join(dir, "deriv-api-v2", "time_request.schema.json"))],
    ["not JSON", (dir: string) => writeFileSync(join(dir, "deriv-api-v2", "time_request.schema.json"), "{")],
  ])("[SCH-005] a per-call schema that is %s fails with the missing-copy message", (_name, change) => {
    const schemas = loadSchemas(tempSchemas(change));
    const error = thrown(() => checkWsPayload(schemas, '{"time":1}'));
    expect(error.exitCode).toBe(1);
    expect(error.message).toBe(NO_SCHEMAS);
  });
});

describe("matchRest", () => {
  const schemas = loadSchemas(new URL("../schemas/", import.meta.url));

  test("[GAPI-009] matches a path parameter to its template whatever its name", () => {
    expect(matchRest(schemas, "POST", "/trading/v1/options/accounts/DOT1/otp")?.path).toBe("/trading/v1/options/accounts/{accountId}/otp");
    expect(matchRest(schemas, "POST", "/trading/v1/options/accounts/DOT_9-1/reset-demo-balance")?.path).toBe(
      "/trading/v1/options/accounts/{account_id}/reset-demo-balance",
    );
    expect(matchRest(schemas, "GET", "/trading/v1/options/accounts")?.path).toBe("/trading/v1/options/accounts");
  });

  test.each([
    "/trading/v1/options/accounts?x=1",
    "/trading/v1/options/accounts#x",
    "//trading/v1/options/accounts",
    "/trading/v1/options/accounts/",
    "/trading/v1/options/./accounts",
    "/trading/v1/options/accounts/../accounts",
    "trading/v1/options/accounts",
    `/trading/v1/options/accounts/${"D".repeat(65)}/otp`,
    "/trading/v1/options/accounts/%2e%2e/otp",
  ])("[GAPI-009] %s matches nothing", (path) => {
    expect(matchRest(schemas, path.includes("otp") ? "POST" : "GET", path)).toBeUndefined();
  });

  test("[GAPI-009] the method must match", () => {
    expect(matchRest(schemas, "POST", "/v1/health")).toBeUndefined();
  });
});

describe("checkWsPayload, checkRestRequest and checkRestBody", () => {
  const schemas = loadSchemas(new URL("../schemas/", import.meta.url));
  const fixture = loadSchemas(FIXTURE_SCHEMAS);
  const checkRest = (from: Schemas, method: string, path: string, body: string | undefined) => {
    const entry = checkRestRequest(from, method, path, body !== undefined);
    return { entry, body: body === undefined ? undefined : checkRestBody(from, entry, body) };
  };
  const usageMessage = (run: () => unknown) => {
    const error = thrown(run);
    expect(error.exitCode).toBe(2);
    return error.message;
  };
  const ws = (text: string) => usageMessage(() => checkWsPayload(schemas, text));
  const rest = (method: string, path: string, body?: string, from = schemas) => usageMessage(() => checkRest(from, method, path, body));

  test("[GAPI-004] text that isn't JSON gets a fixed message that holds none of it", () => {
    const message = ws("tok-SECRET{");
    expect(message).toBe("The payload isn't valid JSON.");
  });

  test.each(["[1,2]", '"time"', "1", "null"])("[GAPI-004] %s isn't an object", (text) => {
    expect(ws(text)).toBe("The payload must be a JSON object, such as '{\"time\":1}'.");
  });

  test.each(['{"nosuchcall":1}', '{"payment_agent_list":1}', "{}", '{"subscribe":1}'])("[GAPI-002] %s names no confirmed call", (text) => {
    const message = ws(text);
    expect(message).toBe("The payload names no call on the CLI's confirmed list.");
    expect(thrown(() => checkWsPayload(schemas, text)).hint).toBe("Run `deriv schema` to see the calls.");
    expect(message).not.toContain("nosuchcall");
    expect(message).not.toContain("payment_agent_list");
  });

  test("[GAPI-002] two calls are refused", () => {
    expect(ws('{"time":1,"ping":1}')).toBe("The payload names more than one call. Send one call at a time.");
  });

  test("[GAPI-003] a refused call is named before an open one and before the count", () => {
    expect(ws('{"ping":1,"sell":1,"price":0}')).toBe("`deriv api` doesn't send sell: use `deriv trade sell` instead.");
    expect(ws('{"buy":"x"}')).toBe("`deriv api` doesn't send buy: use `deriv trade buy` instead.");
    expect(ws('{"logout":"yes please"}')).toBe("`deriv api` doesn't send logout: use `deriv auth logout` instead.");
  });

  test("[GAPI-004] req_id is the CLI's", () => {
    expect(ws('{"time":1,"req_id":7}')).toBe("Leave req_id out of the payload: the CLI adds it.");
  });

  test("[GAPI-004] a valid payload keeps its digits", () => {
    const checked = checkWsPayload(
      schemas,
      '{"proposal":1,"amount":10.50,"basis":"stake","contract_type":"CALL","currency":"USD","duration":5,"duration_unit":"t","underlying_symbol":"R_100"}',
    );
    expect(checked.call).toBe("proposal");
    expect(checked.entry).toEqual({ socket: "public" });
    expect(JSON.stringify(checked.payload)).toContain('"amount":10.50');
  });

  test("[GAPI-004] every open confirmed call declares its own name and required fields, so they pass the top-level key check", () => {
    const confirmed = readJson(new URL("../schemas/confirmed.json", import.meta.url)) as ConfirmedFile;
    for (const [call, entry] of Object.entries(confirmed.ws)) {
      if (entry.refused !== undefined) continue;
      const schema = readJson(new URL(`${call}_request.schema.json`, PINNED)) as { properties?: Record<string, unknown>; required?: string[] };
      expect(schema.properties, call).toBeDefined();
      for (const key of [call, ...(schema.required ?? [])]) expect(Object.keys(schema.properties ?? {}), call).toContain(key);
    }
    expect(checkWsPayload(schemas, '{"ticks":"R_100","subscribe":1}').call).toBe("ticks");
  });

  test("[GAPI-004] a top-level key the schema doesn't declare is refused even without additionalProperties: false", () => {
    const withoutKeys = (...keys: string[]) =>
      loadSchemas(
        tempSchemas((dir) => {
          const file = join(dir, "deriv-api-v2", "time_request.schema.json");
          const schema = readJson(pathToFileURL(file)) as Record<string, unknown>;
          for (const key of keys) delete schema[key];
          writeFileSync(file, JSON.stringify(schema));
        }),
      );
    const loose = withoutKeys("additionalProperties");
    const looseWs = (text: string) => usageMessage(() => checkWsPayload(loose, text));
    expect(looseWs('{"time":1,"subscribe":1}')).toBe("The payload has a field time doesn't take: `subscribe`.");
    const hidden = looseWs('{"time":1,"tok-SECRET-1":1}');
    expect(hidden).toBe("The payload has a field this call doesn't take.");
    expect(hidden).not.toContain("tok-SECRET-1");
    expect(checkWsPayload(loose, '{"time":1}').call).toBe("time");

    const noProperties = withoutKeys("additionalProperties", "properties");
    expect(checkWsPayload(noProperties, '{"time":1}').call).toBe("time");
    expect(usageMessage(() => checkWsPayload(noProperties, '{"time":1,"subscribe":1}'))).toBe(
      "The payload has a field time doesn't take: `subscribe`.",
    );
  });

  test("[GAPI-015] a payload missing several required fields names them all in schema order", () => {
    expect(ws('{"proposal":1,"amount":"ten"}')).toBe("The payload is missing the fields `contract_type`, `currency` and `underlying_symbol`.");
    expect(ws('{"proposal":1,"contract_type":"CALL","underlying_symbol":"R_100"}')).toBe("The payload is missing the field `currency`.");
    expect(ws('{"ticks_history":"R_100"}')).toBe("The payload is missing the field `end`.");
  });

  test("[GAPI-015] a --body missing several required fields names them all with the --body subject", () => {
    const twoFields = loadSchemas(
      tempSchemas((dir) => {
        const file = join(dir, "deriv-api-v2", "rest-api-openapi.json");
        const openapi = readJson(pathToFileURL(file)) as { components: { schemas: Record<string, Record<string, unknown>> } };
        const echo = openapi.components.schemas.EchoRequest ?? {};
        echo.properties = { ...(echo.properties as object), age: { type: "integer" } };
        echo.required = ["name", "age"];
        writeFileSync(file, JSON.stringify(openapi));
      }),
    );
    expect(rest("POST", "/test/v1/echo", "{}", twoFields)).toBe("--body is missing the fields `name` and `age`.");
    expect(rest("POST", "/test/v1/echo", '{"age":3}', twoFields)).toBe("--body is missing the field `name`.");
  });

  test("[GAPI-016] a schema error carries the deriv schema hint for its call, other usage errors don't", () => {
    expect(thrown(() => checkWsPayload(schemas, '{"proposal":1}')).hint).toBe("Run `deriv schema proposal` to see its fields.");
    expect(thrown(() => checkWsPayload(schemas, '{"time":2}')).hint).toBe("Run `deriv schema time` to see its fields.");
    expect(thrown(() => checkWsPayload(schemas, '{"time":1,"subscribe":1}')).hint).toBe("Run `deriv schema time` to see its fields.");
    expect(thrown(() => checkRest(fixture, "POST", "/test/v1/echo", "{}")).hint).toBe("Run `deriv schema POST /test/v1/echo` to see its fields.");
    for (const text of ["{", "[1]", '{"time":1,"req_id":7}', '{"buy":"x"}']) {
      expect(thrown(() => checkWsPayload(schemas, text)).hint, text).toBeUndefined();
    }
    expect(thrown(() => checkRest(fixture, "POST", "/test/v1/echo", undefined)).hint).toBeUndefined();
  });

  test("[GAPI-016] a REST hint names the template, never the typed path", () => {
    const template = "/trading/v1/options/accounts/{accountId}/otp";
    const open = loadSchemas(
      tempSchemas((dir) => {
        const confirmedFile = join(dir, "confirmed.json");
        const confirmed = readJson(pathToFileURL(confirmedFile)) as ConfirmedFile;
        confirmed.rest = confirmed.rest.map((entry) => (entry.path === template ? { method: "POST", path: template } : entry));
        writeFileSync(confirmedFile, JSON.stringify(confirmed));
        const openapiFile = join(dir, "deriv-api-v2", "rest-api-openapi.json");
        const openapi = readJson(pathToFileURL(openapiFile)) as { paths: Record<string, { post: Record<string, unknown> }> };
        const otp = openapi.paths[template];
        if (otp !== undefined) {
          otp.post.requestBody = { content: { "application/json": { schema: { $ref: "#/components/schemas/EchoRequest" } } } };
        }
        writeFileSync(openapiFile, JSON.stringify(openapi));
      }),
    );
    const error = thrown(() => checkRest(open, "POST", "/trading/v1/options/accounts/pat_SECRET/otp", "{}"));
    expect(error.message).toBe("--body is missing the field `name`.");
    expect(error.hint).toBe(`Run \`deriv schema POST ${template}\` to see its fields.`);
    expect(error.hint).not.toContain("pat_SECRET");
  });

  test.each([
    ['{"tick":"R_100"}', " Did you mean `ticks`?"],
    ['{"tikcs":"R_100"}', " Did you mean `ticks`?"],
    ['{"prtfolio":1}', " Did you mean `portfolio`?"],
    ['{"sel":1}', " Did you mean `sell`?"],
    ['{"nosuchcall":1}', ""],
    ['{"tick":1,"tims":1}', ""],
    ['{"tick-":1}', ""],
  ])("[GAPI-017] %s names no call and suggests%s", (text, suggestion) => {
    const message = ws(text);
    expect(message).toBe(`The payload names no call on the CLI's confirmed list.${suggestion}`);
    for (const typed of ["tick`", "tikcs", "prtfolio", "sel`", "nosuchcall", "tims", "tick-"]) expect(message).not.toContain(typed);
  });

  test("[GAPI-017] only confirmed names are suggested, never the key itself", () => {
    expect(didYouMean(schemas, ["payment_agent_lis"])).toBe("");
    expect(didYouMean(schemas, ["time"])).toBe("");
    expect(didYouMean(schemas, ["tick"])).toBe(" Did you mean `ticks`?");
  });

  test("[GAPI-018] an unknown key is named only when the pinned copy declares that name", () => {
    expect(ws('{"time":1,"pat_AbC123xyz":1}')).toBe("The payload has a field this call doesn't take.");
    expect(ws('{"time":1,"subscribe":1}')).toBe("The payload has a field time doesn't take: `subscribe`.");
    expect(ws('{"time":1,"colour":1}')).toBe("The payload has a field this call doesn't take.");
    const known = schemas.knownNames();
    for (const name of ["time", "ticks", "subscribe", "contract_type", "take_profit", "accountId", "account_id"])
      expect(known.has(name), name).toBe(true);
    expect(known.has("Deriv-App-ID")).toBe(false);
    expect(known.has("pat_AbC123xyz")).toBe(false);
    expect(schemas.knownNames()).toBe(known);
  });

  test("[GAPI-018] a path segment is shown only when it is a declared name or an index", () => {
    const proposalWith = (extra: object) =>
      JSON.stringify({
        proposal: 1,
        amount: 10,
        basis: "stake",
        contract_type: "MULTUP",
        currency: "USD",
        underlying_symbol: "R_100",
        ...extra,
      });
    const nested = ws(proposalWith({ limit_order: { pat_AbC123xyz: 1 } }));
    expect(nested).not.toContain("pat_AbC123xyz");
    const error: ErrorObject = { keyword: "type", instancePath: "/pat_AbC123xyz/0/limit_order", schemaPath: "", params: { type: "string" } };
    expect(fieldMessage(error, "proposal", schemas.knownNames())).toBe("`/*/0/limit_order` must be a string.");
  });

  test("[GAPI-002] a REST request that isn't listed names no path", () => {
    const message = rest("GET", "/payment-agents/v1/agents");
    expect(message).toBe("That request isn't on the CLI's confirmed list.");
    expect(thrown(() => checkRest(schemas, "GET", "/payment-agents/v1/agents", undefined)).hint).toBe("Run `deriv schema` to see the calls.");
    expect(rest("GET", "/trading/v1/options/accounts/../accounts")).toBe(message);
  });

  test("[GAPI-003] each refused REST operation names what to use instead", () => {
    expect(rest("POST", "/trading/v1/options/accounts", '{"account_type":"demo"}')).toBe(
      "`deriv api` doesn't send this request: use `deriv accounts create` instead.",
    );
    expect(rest("POST", "/trading/v1/options/accounts/DOT90000001/reset-demo-balance")).toBe(
      "`deriv api` doesn't send this request: use `deriv accounts reset-demo` instead.",
    );
    expect(rest("POST", "/trading/v1/options/accounts/DOT1/otp")).toBe(
      "`deriv api` doesn't send this request: the one-time session URL is a secret the CLI never prints. Send account calls with `deriv api ws`.",
    );
  });

  test("[GAPI-004] a body on a GET is refused", () => {
    expect(rest("GET", "/trading/v1/options/accounts", "{}")).toBe("GET requests take no --body.");
  });

  test("[GAPI-004] a POST body is required, parsed and checked against its schema", () => {
    expect(rest("POST", "/test/v1/echo", undefined, fixture)).toBe("This request needs --body.");
    expect(rest("POST", "/test/v1/echo", "tok-SECRET{", fixture)).toBe("--body isn't valid JSON.");
    expect(rest("POST", "/test/v1/echo", "[1]", fixture)).toBe("--body must be a JSON object.");
    expect(rest("POST", "/test/v1/echo", '{"name":5}', fixture)).toBe("`/name` must be a string.");
    expect(rest("POST", "/test/v1/echo", "{}", fixture)).toBe("--body is missing the field `name`.");
    const checked = checkRest(fixture, "POST", "/test/v1/echo", '{"name":"Ada"}');
    expect(checked.entry.path).toBe("/test/v1/echo");
    expect(checked.body).toEqual({ name: "Ada" });
  });

  test("[GAPI-009] an open GET returns its entry", () => {
    expect(checkRest(schemas, "GET", "/v1/health", undefined).entry).toEqual({ method: "GET", path: "/v1/health", sign_in: false });
  });
});

describe("fieldMessage", () => {
  const schemas = loadSchemas(new URL("../schemas/", import.meta.url));
  const proposal = {
    proposal: 1,
    amount: 10,
    basis: "stake",
    contract_type: "CALL",
    currency: "USD",
    duration: 5,
    duration_unit: "t",
    underlying_symbol: "R_100",
  };
  const message = (payload: object) => {
    const error = thrown(() => checkWsPayload(schemas, JSON.stringify(payload)));
    expect(error.exitCode).toBe(2);
    return error.message;
  };

  test.each([
    [{ ...proposal, amount: "ten" }, "`/amount` must be a number."],
    [{ ...proposal, duration: 1.5 }, "`/duration` must be an integer."],
    [{ ...proposal, basis: "x" }, "`/basis` must be one of: stake."],
    [{ ...proposal, contract_type: "X" }, "`/contract_type` must be one of the allowed values."],
    [{ ...proposal, barrier: "tok-SECRET-1" }, "`/barrier` doesn't have the format this call expects."],
    [{ ...proposal, currency: undefined }, "The payload is missing the field `currency`."],
    [{ ...proposal, contract_type: "MULTUP", limit_order: { take_profit: "x" } }, "`/limit_order/take_profit` must be a number."],
    [{ time: 1, subscribe: 1 }, "The payload has a field time doesn't take: `subscribe`."],
    [{ time: 1, colour: 1 }, "The payload has a field this call doesn't take."],
    [{ time: 1, "tok-SECRET-1": 1 }, "The payload has a field this call doesn't take."],
    [{ ticks: 5 }, "`/ticks` doesn't match what this call expects."],
    [{ ticks: ["R_100", 5] }, "`/ticks` doesn't match what this call expects."],
    [{ time: 2 }, "`/time` must be one of: 1."],
  ])("[GAPI-004] %j → %s", (payload, expected) => {
    const text = message(payload);
    expect(text).toBe(expected);
    for (const value of ["ten", "tok-SECRET-1", "1.5"]) expect(text).not.toContain(value);
  });

  test("[GAPI-004] a nested missing field names its path", () => {
    const error: ErrorObject = { keyword: "required", instancePath: "/limit_order", schemaPath: "", params: { missingProperty: "stop_loss" } };
    expect(fieldMessage(error, "proposal", new Set(["limit_order"]))).toBe("`/limit_order` is missing the field `stop_loss`.");
  });

  test("[GAPI-004] an unsafe path segment is shown as *", () => {
    const error: ErrorObject = { keyword: "type", instancePath: "/tok-SECRET-1/x", schemaPath: "", params: { type: "string" } };
    expect(fieldMessage(error, "proposal", new Set(["x"]))).toBe("`/*/x` must be a string.");
  });

  test.each([
    ["minLength", { limit: 2 }, "`/a` must be at least 2 characters."],
    ["maxItems", { limit: 3 }, "`/a` must have at most 3 items."],
    ["uniqueItems", { i: 0, j: 1 }, "`/a` must not repeat an item."],
    ["maximum", { comparison: "<=", limit: 9 }, "`/a` must be at most 9."],
    ["exclusiveMinimum", { comparison: ">", limit: 0 }, "`/a` must be greater than 0."],
    ["type", { type: ["string", "null"] }, "`/a` must be a string or null."],
    ["if", { failingKeyword: "then" }, "`/a` doesn't match what this call expects."],
  ])("[GAPI-004] %s gets its rule", (keyword, params, expected) => {
    expect(fieldMessage({ keyword, instancePath: "/a", schemaPath: "", params }, "proposal", new Set(["a"]))).toBe(expected);
  });

  test("[GAPI-004] a draft-04 schema reads a boolean exclusiveMinimum as draft-04", () => {
    const schema = {
      $schema: "http://json-schema.org/draft-04/schema#",
      type: "object",
      properties: { stake: { type: "number", minimum: 0, exclusiveMinimum: true } },
    };
    const [error] = schemaErrors(schema, { stake: 0 });
    expect(error).toBeDefined();
    expect(fieldMessage(error as ErrorObject, "proposal", new Set(["stake"]))).toBe("`/stake` must be greater than 0.");
    expect(schemaErrors(schema, { stake: 0.01 })).toEqual([]);
  });
});

describe("the pinned release", () => {
  const TAG = /^production_v(\d{8})_(\d+)$/;
  const compareTags = (a: string, b: string): number => {
    const [, dayA = "", numberA = ""] = TAG.exec(a) ?? [];
    const [, dayB = "", numberB = ""] = TAG.exec(b) ?? [];
    return dayA.localeCompare(dayB) || Number(numberA) - Number(numberB);
  };
  const schemas = loadSchemas(new URL("../schemas/", import.meta.url));

  test("[SCH-011] release.json is production_v20261112_0 or later", () => {
    const { tag } = readJson(new URL("release.json", PINNED)) as { tag: string };
    expect(tag).toMatch(TAG);
    expect(compareTags(tag, "production_v20261112_0")).toBeGreaterThanOrEqual(0);
  });

  test("[SCH-011] the pinned portfolio takes a contract type the old enum didn't list", () => {
    const text = '{"portfolio":1,"contract_type":["NEWTYPE"]}';
    const checked = checkWsPayload(schemas, text);
    expect(checked.call).toBe("portfolio");
    expect(JSON.stringify(checked.payload)).toBe(text);
  });

  test.each([
    ['{"portfolio":1,"contract_type":"CALL"}', "`/contract_type` must be a list."],
    ['{"portfolio":1,"contract_type":[1]}', "`/contract_type/0` must be a string."],
  ])("[SCH-011] the pinned portfolio still refuses a contract_type that isn't an array of strings: %s", (text, message) => {
    const error = thrown(() => checkWsPayload(schemas, text));
    expect(error.exitCode).toBe(2);
    expect(error.message).toBe(message);
  });

  test("[SCH-012] release.json is production_v20261119_0 or later", () => {
    const { tag } = readJson(new URL("release.json", PINNED)) as { tag: string };
    expect(tag).toMatch(TAG);
    expect(compareTags(tag, "production_v20261119_0")).toBeGreaterThanOrEqual(0);
  });

  test("[SCH-012] the pinned sell price says it is ignored for non-binary contracts", () => {
    const sell = readJson(new URL("sell_request.schema.json", PINNED)) as { properties: { price: { description: string } } };
    expect(sell.properties.price.description).toContain("ignored for non-binary contract");
  });

  test("[SCH-012] the pinned proposal schema still accepts a proposal payload", () => {
    const text =
      '{"proposal":1,"amount":10,"basis":"stake","contract_type":"CALL","currency":"USD","duration":5,"duration_unit":"t","underlying_symbol":"R_100"}';
    const checked = checkWsPayload(schemas, text);
    expect(checked.call).toBe("proposal");
    expect(JSON.stringify(checked.payload)).toBe(text);
  });

  test("[SYNC-001] release.json is production_v20261125_0 or later", () => {
    const { tag } = readJson(new URL("release.json", PINNED)) as { tag: string };
    expect(tag).toMatch(TAG);
    expect(compareTags(tag, "production_v20261125_0")).toBeGreaterThanOrEqual(0);
  });

  test("[SYNC-002] the pinned auto_start template requires basis stake", () => {
    const start = readJson(new URL("auto_start_request.schema.json", PINNED)) as {
      properties: { contract_template: { required: string[]; properties: { basis: { enum: string[] } } } };
    };
    const template = start.properties.contract_template;
    expect(template.required).toContain("basis");
    expect(template.properties.basis.enum).toEqual(["stake"]);
  });

  test("[PIN-001] release.json is production_v20261202_0 or later", () => {
    const { tag } = readJson(new URL("release.json", PINNED)) as { tag: string };
    expect(tag).toMatch(TAG);
    expect(compareTags(tag, "production_v20261202_0")).toBeGreaterThanOrEqual(0);
  });

  test("[STK-001] release.json is production_v20261209_0 or later", () => {
    const { tag } = readJson(new URL("release.json", PINNED)) as { tag: string };
    expect(tag).toMatch(TAG);
    expect(compareTags(tag, "production_v20261209_0")).toBeGreaterThanOrEqual(0);
  });

  test("[STK-002] the pinned proposal request accepts basis stake and refuses payout", () => {
    const base = {
      proposal: 1,
      amount: 10,
      contract_type: "CALL",
      currency: "USD",
      duration: 5,
      duration_unit: "t",
      underlying_symbol: "R_100",
    };
    expect(schemaErrors(schemas.json("proposal_request.schema.json"), { ...base, basis: "stake" })).toEqual([]);
    const errors = schemaErrors(schemas.json("proposal_request.schema.json"), { ...base, basis: "payout" });
    const error = errors.find((candidate) => candidate.instancePath === "/basis");
    expect(error).toBeDefined();
    expect(fieldMessage(error as ErrorObject, "proposal", schemas.knownNames(), "The request")).toBe("`/basis` must be one of: stake.");
  });

  test("[STK-002] the pinned buy request accepts parameters.basis stake and refuses payout", () => {
    const base = {
      buy: "1",
      price: 10,
      parameters: {
        amount: 10,
        contract_type: "CALL",
        currency: "USD",
        duration: 5,
        duration_unit: "t",
        underlying_symbol: "R_100",
      },
    };
    expect(schemaErrors(schemas.json("buy_request.schema.json"), { ...base, parameters: { ...base.parameters, basis: "stake" } })).toEqual([]);
    const errors = schemaErrors(schemas.json("buy_request.schema.json"), { ...base, parameters: { ...base.parameters, basis: "payout" } });
    const error = errors.find((candidate) => candidate.instancePath === "/parameters/basis");
    expect(error).toBeDefined();
    expect(fieldMessage(error as ErrorObject, "buy", schemas.knownNames(), "The request")).toBe("`/parameters/basis` must be one of: stake.");
  });

  const autoStartWith = (contractType: string) => ({
    auto_start: 1,
    strategy_id: "martingale",
    strategy_parameters: { initial_stake: 10 },
    contract_template: {
      underlying_symbol: "R_100",
      contract_type: contractType,
      duration: 5,
      duration_unit: "t",
      amount: 10,
      basis: "stake",
      currency: "USD",
    },
  });
  const startErrors = (contractType: string) => schemaErrors(schemas.json("auto_start_request.schema.json"), autoStartWith(contractType));

  test.each(["NEWTYPE", "CALL"])("[PIN-002] the pinned auto_start request accepts the uppercase contract type %s", (contractType) => {
    expect(startErrors(contractType)).toEqual([]);
  });

  test.each([
    ["a lowercase contract type", "newtype"],
    ["a 33-letter uppercase contract type", "A".repeat(33)],
  ])("[PIN-002] the pinned auto_start request refuses %s", (_name, contractType) => {
    const errors = startErrors(contractType);
    expect(errors.length).toBeGreaterThan(0);
    const error = errors.find((candidate) => candidate.instancePath === "/contract_template/contract_type");
    expect(error).toBeDefined();
    expect(fieldMessage(error as ErrorObject, "auto_start", schemas.knownNames(), "The request")).toBe(
      "`/contract_template/contract_type` doesn't have the format this call expects.",
    );
  });

  test("[SYNC-003] the pinned active symbols item has no underlying_symbol_type", () => {
    const symbols = readJson(new URL("active_symbols_response.schema.json", PINNED)) as {
      properties: { active_symbols: { items: { required: string[]; properties: Record<string, unknown> } } };
    };
    const item = symbols.properties.active_symbols.items;
    expect(item.required).not.toContain("underlying_symbol_type");
    expect(item.properties).not.toHaveProperty("underlying_symbol_type");
  });
});
