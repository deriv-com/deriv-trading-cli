import { cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, test } from "vitest";
import { cli, type CliOptions } from "./support/cli.js";

const NO_WS = "ws://127.0.0.1:1";
const OFFLINE: CliOptions = { auth: { apiBaseUrl: "http://127.0.0.1:1", authBaseUrl: "http://127.0.0.1:1" } };
const PINNED = new URL("../schemas/deriv-api-v2/", import.meta.url);
const NOT_LISTED = "That call isn't on the CLI's confirmed list.";
const CALLS_HINT = "Run `deriv schema` to see the calls.";
const NO_SCHEMAS = "This CLI was built without its API schemas, so it can't check or show calls. Reinstall it.";

const pinned = (name: string) => JSON.parse(readFileSync(new URL(name, PINNED), "utf8")) as unknown;
const schema = (argv: string[], options: CliOptions = OFFLINE) => cli(["schema", ...argv], NO_WS, options);
const error = (stderr: string) => (JSON.parse(stderr) as { error: { message: string; exitCode: number; hint?: string } }).error;

describe("deriv schema <call>", () => {
  test("[SCH-003] proposal prints its request and response schemas with its socket", async () => {
    const result = await schema(["proposal", "--output", "json"]);
    expect(result.stderr).toBe("");
    expect(result.code).toBe(0);
    const record = JSON.parse(result.stdout) as Record<string, unknown>;
    expect(Object.keys(record)).toEqual(["call", "socket", "use_instead", "request", "response"]);
    expect(record).toMatchObject({ call: "proposal", socket: "public", use_instead: null });
    expect(record.request).toEqual(pinned("proposal_request.schema.json"));
    expect(record.response).toEqual(pinned("proposal_response.schema.json"));
  });

  test("[SCH-003] a refused call's schema carries what to use instead", async () => {
    const result = await schema(["buy", "--output", "json"]);
    expect(result.code).toBe(0);
    const record = JSON.parse(result.stdout) as Record<string, unknown>;
    expect(record.use_instead).toBe("deriv trade buy");
    expect(record.socket).toBe("account");
    expect(record.request).toEqual(pinned("buy_request.schema.json"));
  });

  test("[SCH-003] a REST operation's schema has every local $ref resolved", async () => {
    const result = await schema(["GET", "/trading/v1/options/accounts", "--output", "json"]);
    expect(result.code).toBe(0);
    const record = JSON.parse(result.stdout) as Record<string, unknown>;
    expect(record).toMatchObject({ call: "GET /trading/v1/options/accounts", socket: "gateway", use_instead: null });
    expect(JSON.stringify(record.response)).not.toContain("$ref");
    expect(JSON.stringify(record.response)).toContain("account_id");
    const health = JSON.parse((await schema(["get", "/v1/health", "--output", "json"])).stdout) as Record<string, unknown>;
    expect(health.call).toBe("GET /v1/health");
  });

  test("[SCH-003] a $ref with a malformed percent escape is kept unresolved", async () => {
    const dir = mkdtempSync(join(tmpdir(), "deriv-schemas-"));
    cpSync(fileURLToPath(new URL("./fixtures/schemas/", import.meta.url)), dir, { recursive: true });
    const file = join(dir, "deriv-api-v2", "rest-api-openapi.json");
    const openapi = JSON.parse(readFileSync(file, "utf8")) as {
      paths: Record<string, { post: { responses: Record<string, { content: Record<string, { schema: unknown }> }> } }>;
    };
    openapi.paths["/test/v1/echo"]!.post.responses["200"]!.content["application/json"]!.schema = { $ref: "#/components/schemas/Rate%" };
    writeFileSync(file, JSON.stringify(openapi));
    const result = await schema(["POST", "/test/v1/echo", "--output", "json"], { ...OFFLINE, schemasDir: pathToFileURL(`${dir}/`) });
    expect(result.stderr).toBe("");
    expect(result.code).toBe(0);
    expect((JSON.parse(result.stdout) as { response: unknown }).response).toEqual({ $ref: "#/components/schemas/Rate%" });
  });

  test("[SCH-009] table output for a WebSocket call shows the call and socket rows with no use_instead row, one row per request field, then how to see the full schemas", async () => {
    const result = await schema(["ticks_history"], { ...OFFLINE, isTTY: true });
    expect(result.stderr).toBe("");
    expect(result.code).toBe(0);
    const lines = result.stdout.split("\n");
    expect(lines.slice(0, 3)).toEqual(["call    ticks_history", "socket  public", ""]);
    const header = lines.findIndex((line) => line.startsWith("field"));
    expect(lines[header]?.split(/\s{2,}/)).toEqual(["field", "type", "required", "details"]);
    const rows = lines.slice(header + 1, lines.indexOf("", header));
    const request = pinned("ticks_history_request.schema.json") as { properties: object };
    expect(rows.map((line) => line.split(/\s+/)[0])).toEqual(Object.keys(request.properties).filter((name) => name !== "req_id"));
    expect(Object.keys(request.properties)).toContain("req_id");
    expect(rows.some((line) => line.startsWith("req_id "))).toBe(false);
    expect(rows.some((line) => line.startsWith("passthrough "))).toBe(true);
    expect(
      rows
        .find((line) => line.startsWith("end "))
        ?.split(/\s{2,}/)
        .slice(0, 3),
    ).toEqual(["end", "string", "yes"]);
    expect(
      rows
        .find((line) => line.startsWith("count "))
        ?.split(/\s{2,}/)
        .slice(0, 3),
    ).toEqual(["count", "integer", "[Optional] An upper limit on ticks to receive. The server may cap this limit an…"]);
    expect(rows.find((line) => line.startsWith("style "))).toMatch(/one of: candles, ticks$/);
    expect(rows.find((line) => line.startsWith("subscribe "))).toMatch(/one of: 1$/);
    expect(rows.find((line) => line.startsWith("granularity "))).toMatch(/\[Optional\] Only applicable/);
    const start = rows.find((line) => line.startsWith("start ")) ?? "";
    expect(start.endsWith("…")).toBe(true);
    expect(start.slice(start.indexOf("[Optional]"))).toHaveLength(80);
    expect(result.stdout.endsWith("\nRun with --output json for the full request and response schemas.\n")).toBe(true);
    expect(result.stdout).not.toContain('"properties"');
    expect(result.stdout).not.toContain("This request takes no fields.");
    const json = JSON.parse((await schema(["ticks_history", "--output", "json"])).stdout) as { request: { properties: object } };
    expect(Object.keys(json.request.properties)).toContain("req_id");
  });

  test("[SCH-009] a refused call keeps its use_instead row, and JSON keeps a null use_instead", async () => {
    const buy = await schema(["buy"], { ...OFFLINE, isTTY: true });
    expect(buy.code).toBe(0);
    expect(buy.stdout).toContain("use_instead  deriv trade buy\n");
    const json = JSON.parse((await schema(["ticks_history", "--output", "json"])).stdout) as { use_instead: unknown };
    expect(json.use_instead).toBeNull();
  });

  test("[SCH-009] a oneOf field shows its branch types", async () => {
    const result = await schema(["ticks"], { ...OFFLINE, isTTY: true });
    expect(result.code).toBe(0);
    expect(
      result.stdout
        .split("\n")
        .find((line) => line.startsWith("ticks "))
        ?.split(/\s{2,}/)
        .slice(0, 3),
    ).toEqual(["ticks", "string or array", "yes"]);
  });

  test("[SCH-009] a oneOf branch given as a $ref shows the type it points to", async () => {
    const result = await schema(["forget_all"], { ...OFFLINE, isTTY: true });
    expect(result.code).toBe(0);
    const row = result.stdout.split("\n").find((line) => line.startsWith("forget_all "));
    expect(row?.split(/\s{2,}/).slice(0, 3)).toEqual(["forget_all", "string or array", "yes"]);
    const json = JSON.parse((await schema(["forget_all", "--output", "json"])).stdout) as { request: unknown };
    expect(json.request).toEqual(pinned("forget_all_request.schema.json"));
  });

  test("[SCH-009] a REST GET with no fields says so in place of the field table", async () => {
    const result = await schema(["GET", "/trading/v1/options/accounts"], { ...OFFLINE, isTTY: true });
    expect(result.code).toBe(0);
    expect(result.stdout).toBe(
      "call    GET /trading/v1/options/accounts\nsocket  gateway\n\nThis request takes no fields.\n\nRun with --output json for the full request and response schemas.\n",
    );
    for (const output of ["json", "ndjson"]) {
      const text = (await schema(["GET", "/trading/v1/options/accounts", "--output", output])).stdout;
      expect(text).not.toContain("takes no fields");
      expect(JSON.parse(text)).toMatchObject({
        call: "GET /trading/v1/options/accounts",
        request: { parameters: [{ in: "header", name: "Deriv-App-ID" }] },
      });
    }
  });

  test("[SCH-009] a templated REST path shows its path parameter and leaves out Deriv-App-ID", async () => {
    const result = await schema(["POST", "/trading/v1/options/accounts/DOT90000001/otp"], { ...OFFLINE, isTTY: true });
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("use_instead  deriv api ws (the URL is a secret)\n");
    const lines = result.stdout.split("\n");
    const header = lines.findIndex((line) => line.startsWith("field"));
    expect(lines.slice(header + 1, lines.indexOf("", header)).map((line) => line.split(/\s{2,}/))).toEqual([
      ["accountId", "string", "yes", "Options Trading account ID that OTP is requested for"],
    ]);
    expect(result.stdout).not.toContain("Deriv-App-ID");
  });

  test("[SCH-009] a REST POST shows one row per body field with its allowed values", async () => {
    const result = await schema(["POST", "/trading/v1/options/accounts"], { ...OFFLINE, isTTY: true });
    expect(result.code).toBe(0);
    const lines = result.stdout.split("\n");
    const header = lines.findIndex((line) => line.startsWith("field"));
    expect(lines.slice(header + 1, lines.indexOf("", header)).map((line) => line.split(/\s{2,}/))).toEqual([
      ["currency", "string", "yes", "one of: USD"],
      ["group", "string", "yes", "one of: row"],
      ["account_type", "string", "yes", "one of: demo, real"],
    ]);
    expect(result.stdout).not.toContain("Deriv-App-ID");
  });

  test("[SCH-009] a POST body given as a $ref shows its fields", async () => {
    const schemasDir = new URL("./fixtures/schemas/", import.meta.url);
    const result = await schema(["POST", "/test/v1/echo"], { ...OFFLINE, isTTY: true, schemasDir });
    expect(result.code).toBe(0);
    expect(result.stdout).toMatch(/\nname +string +yes/);
  });

  test("[SCH-009] json output keeps the full request and response", async () => {
    const result = await schema(["ticks_history", "--output", "json"]);
    expect(result.code).toBe(0);
    const record = JSON.parse(result.stdout) as Record<string, unknown>;
    expect(Object.keys(record)).toEqual(["call", "socket", "use_instead", "request", "response"]);
    expect(record.request).toEqual(pinned("ticks_history_request.schema.json"));
    expect(record.response).toEqual(pinned("ticks_history_response.schema.json"));
  });

  test("[SCH-003] ndjson is one line", async () => {
    const result = await schema(["time", "--output", "ndjson"]);
    expect(result.code).toBe(0);
    expect(result.stdout.split("\n")).toHaveLength(2);
    expect(JSON.parse(result.stdout)).toMatchObject({ call: "time" });
  });

  test("[SCH-003] a field added to the pinned copy shows", async () => {
    const dir = mkdtempSync(join(tmpdir(), "deriv-schemas-"));
    cpSync(fileURLToPath(new URL("../schemas/", import.meta.url)), dir, { recursive: true });
    const file = join(dir, "deriv-api-v2", "time_request.schema.json");
    const changed = JSON.parse(readFileSync(file, "utf8")) as { properties: Record<string, unknown> };
    changed.properties.new_field = { type: "string" };
    writeFileSync(file, JSON.stringify(changed));
    const result = await schema(["time", "--output", "json"], { ...OFFLINE, schemasDir: pathToFileURL(`${dir}/`) });
    expect(result.code).toBe(0);
    expect((JSON.parse(result.stdout) as { request: { properties: object } }).request.properties).toHaveProperty("new_field");
  });

  test("[SCH-001] deriv schema time works with no network", async () => {
    const result = await schema(["time", "--output", "json"]);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ call: "time", socket: "public" });
  });

  test("[SCH-001] numbers in a schema keep their digits", async () => {
    const result = await schema(["proposal", "--output", "json"]);
    expect(result.stdout).toContain('"maximum": 99999999');
  });

  test("[SCH-012] deriv schema sell shows the new price description", async () => {
    const result = await schema(["sell", "--output", "json"]);
    expect(result.stderr).toBe("");
    expect(result.code).toBe(0);
    const record = JSON.parse(result.stdout) as { request: { properties: { price: { description: string } } } };
    expect(record.request.properties.price.description).toContain("ignored for non-binary contract");
  });

  test("[SCH-012] deriv schema proposal shows the new proposal.id description", async () => {
    const result = await schema(["proposal", "--output", "json"]);
    expect(result.stderr).toBe("");
    expect(result.code).toBe(0);
    const record = JSON.parse(result.stdout) as { response: { properties: { proposal: { properties: { id: { description: string } } } } } };
    const description = record.response.properties.proposal.properties.id.description;
    expect(description).not.toContain("informational");
    expect(description).toContain("can be passed to `buy`");
  });
});

describe("deriv schema help", () => {
  test("[GAPI-019] help shows the three forms and examples", async () => {
    const result = await schema(["--help"], { ...OFFLINE, isTTY: true });
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("Usage: deriv schema [options] [<call> | <METHOD> <path>]");
    expect(result.stdout).toContain("call-or-method");
    for (const example of ["  deriv schema\n", "  deriv schema ticks\n", "  deriv schema GET /trading/v1/options/accounts\n"]) {
      expect(result.stdout).toContain(example);
    }
  });

  test("[GAPI-019] JSON help still parses and has no examples", async () => {
    const result = await schema(["--help", "--output", "json"]);
    expect(result.code).toBe(0);
    const help = JSON.parse(result.stdout) as { usage: string };
    expect(help.usage).toBe("deriv schema [options] [<call> | <METHOD> <path>]");
    expect(result.stdout).not.toContain("Examples:");
  });
});

describe("deriv schema with no argument", () => {
  test("[SCH-010] the automation calls point to deriv auto", async () => {
    const rows = JSON.parse((await schema(["--output", "json"])).stdout) as { call: string; socket: string; use_instead: string | null }[];
    expect(rows).toContainEqual({ call: "auto_start", socket: "account", use_instead: "deriv auto start" });
    expect(rows).toContainEqual({ call: "auto_resume", socket: "account", use_instead: "deriv auto resume" });
    expect(rows.map((row) => row.use_instead)).not.toContain("nothing yet (automated trading)");
  });

  test("[SCH-004] lists the WebSocket calls alphabetically, then the REST operations in file order", async () => {
    const result = await schema(["--output", "json"]);
    expect(result.code).toBe(0);
    const rows = JSON.parse(result.stdout) as { call: string; socket: string; use_instead: string | null }[];
    expect(rows).toContainEqual({ call: "time", socket: "public", use_instead: null });
    expect(rows).toContainEqual({ call: "buy", socket: "account", use_instead: "deriv trade buy" });
    expect(rows).toContainEqual({
      call: "POST /trading/v1/options/accounts/{accountId}/otp",
      socket: "gateway",
      use_instead: "deriv api ws (the URL is a secret)",
    });
    expect(rows).toContainEqual({ call: "GET /trading/v1/options/accounts", socket: "gateway", use_instead: null });
    const confirmed = JSON.parse(readFileSync(new URL("../schemas/confirmed.json", import.meta.url), "utf8")) as {
      ws: Record<string, unknown>;
      rest: { method: string; path: string }[];
    };
    const ws = Object.keys(confirmed.ws).sort();
    expect(rows.map((row) => row.call)).toEqual([...ws, ...confirmed.rest.map((entry) => `${entry.method} ${entry.path}`)]);
  });

  test.each([
    ["/trading/v1/options/accounts/{account_id}/reset-demo-balance", "/trading/v1/options/accounts/DOT90000001/reset-demo-balance"],
    ["/trading/v1/options/accounts/{accountId}/otp", "/trading/v1/options/accounts/DOT90000001/otp"],
  ])("[SCH-004] the listed template %s and a concrete ID both print its schema", async (template, concrete) => {
    for (const path of [template, concrete]) {
      const result = await schema(["POST", path, "--output", "json"]);
      expect(result.stderr).toBe("");
      expect(result.code).toBe(0);
      expect(JSON.parse(result.stdout)).toMatchObject({ call: `POST ${template}`, socket: "gateway" });
    }
  });
});

describe("deriv schema errors", () => {
  test("[SCH-005] a call that isn't listed exits 2 without repeating it", async () => {
    const result = await schema(["payment_agent_list", "--output", "json"]);
    expect(result.code).toBe(2);
    expect(error(result.stderr).message).toBe(NOT_LISTED);
    expect(error(result.stderr).hint).toBe(CALLS_HINT);
    expect(result.stderr).not.toContain("payment_agent_list");
    const rest = await schema(["GET", "/payment-agents/v1/agents", "--output", "json"]);
    expect(rest.code).toBe(2);
    expect(error(rest.stderr).message).toBe(NOT_LISTED);
    expect(error(rest.stderr).hint).toBe(CALLS_HINT);
  });

  test("[SCH-005] in a terminal, a call that isn't listed points to deriv schema instead of deriv --help", async () => {
    const result = await schema(["tick"], { ...OFFLINE, isTTY: true });
    expect(result.code).toBe(2);
    expect(result.stderr).toBe(`Error: ${NOT_LISTED} Did you mean \`ticks\`?\n${CALLS_HINT}\n`);
    expect(result.stderr).not.toContain("deriv --help");
  });

  test.each([
    ["tick", " Did you mean `ticks`?"],
    ["portfoli", " Did you mean `portfolio`?"],
    ["nosuchcall", ""],
    ["tick-", ""],
  ])("[GAPI-017] deriv schema %s exits 2 and suggests%s", async (call, suggestion) => {
    const result = await schema([call, "--output", "json"]);
    expect(result.code).toBe(2);
    expect(error(result.stderr).message).toBe(`${NOT_LISTED}${suggestion}`);
    expect(error(result.stderr).message).not.toContain(`\`${call}\``);
  });

  test("[SCH-005] three arguments are too many", async () => {
    const result = await schema(["GET", "/v1/health", "extra", "--output", "json"]);
    expect(result.code).toBe(2);
    expect(error(result.stderr).message).toBe("Too many arguments.");
  });

  test("[SCH-005] an empty schema folder exits 1", async () => {
    const empty = pathToFileURL(`${mkdtempSync(join(tmpdir(), "deriv-schemas-"))}/`);
    for (const argv of [[], ["time"]]) {
      const result = await schema([...argv, "--output", "json"], { ...OFFLINE, schemasDir: empty });
      expect(result.code).toBe(1);
      expect(error(result.stderr).message).toBe(NO_SCHEMAS);
    }
  });
});

describe("deriv schema in a terminal", () => {
  test("[CLS-003] a call's tables have borders in a terminal and none when piped", async () => {
    const terminal = await schema(["ticks_history"], { ...OFFLINE, isTTY: true, styling: { env: { NO_COLOR: "1" } } });
    expect(terminal.code).toBe(0);
    expect(terminal.stdout.split("\n")[0]).toMatch(/^╭─+┬─+╮$/);
    expect(terminal.stdout).toContain("│ field ");
    const piped = await schema(["ticks_history", "--output", "table"]);
    expect(piped.code).toBe(0);
    expect(piped.stdout).not.toMatch(/[╭╮╰╯│├┤┬┴┼─]/);
  });
});
