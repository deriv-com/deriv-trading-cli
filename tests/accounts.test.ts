import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import type { ServerResponse } from "node:http";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { resolveAccount, type Account } from "../src/accounts.js";
import { TEST_CLIENT_ID, TEST_NOW, cli, freePort, testAuth, type CliOptions } from "./support/cli.js";
import { json, startHttpStub, type HttpStub } from "./support/http-stub.js";
import {
  ACCOUNTS_PATH,
  STORED_TOKEN,
  closeAccountServers,
  startAccountServers,
  type AccountServerOptions,
  type AccountServers,
  type RouteHandler,
} from "./support/accounts.js";
import { asPrinted, CLEAN_TEXTS, FORMATS, HOLDS_SECRET, LEAKS } from "./support/leaks.js";
import { memoryKeychain, unavailableKeychain, type MemoryKeychain } from "./support/keychain.js";

const NOT_SIGNED_IN = '{"error":{"code":"unauthorized","message":"Not signed in. Run `deriv auth login`.","exitCode":3}}\n';
const UNREACHABLE_NOTE = "Note: couldn't reach the OS keychain, so a token stored there wasn't checked.\n";
const UNREADABLE = "The Deriv API sent a reply that the CLI can't read.";
const UNKNOWN_ACCOUNT = "No active account has the ID given with --account. Run `deriv accounts list` to see your accounts.";
const ACCOUNT_COMMANDS = [
  ["accounts", "list"],
  ["accounts", "create", "--type", "demo"],
  ["accounts", "use", "DOT90000001"],
  ["accounts", "reset-demo"],
  ["balance"],
  ["portfolio"],
  ["statement"],
  ["profit-table"],
];

const TERMINAL: CliOptions = { auth: { terminal: { stdin: false, stderr: true } } };

const canDenyRead = process.platform !== "win32" && process.getuid?.() !== 0;

const README_LINK = "https://github.com/deriv-com/deriv-trading-cli#real-money-trading";
const NOT_JSON = "isn't valid JSON (look for a missing comma or quote)";
const WRONG_SHAPE = 'isn\'t in the expected shape: one JSON object, with "default_account" as an account ID in quotes';
const CANT_READ = "can't be read";
const configWarning = (path: string, problem: string) =>
  `Warning: the config file ${path} ${problem}, so no default account is marked. Fix it and keep your settings; delete it only as a last resort.`;
const realTradingWarning = (path: string, problem: string) =>
  `Warning: the config file ${path} ${problem}, so real_trading can't be read. Fix it and keep your settings; delete it only as a last resort.`;
const configError = (path: string, problem: string) =>
  `The config file ${path} ${problem}. Fix it and keep your settings, such as "real_trading"; delete it only as a last resort, then run \`deriv accounts use\` again.`;

/** Makes the config file unreadable as a directory, or with mode 000 where POSIX modes deny the read. */
const unreadableConfigs: [string, (path: string) => void][] = [
  ["a directory", (path) => mkdirSync(path)],
  ...(canDenyRead ? ([["mode 000", (path) => (writeFileSync(path, "{}"), chmodSync(path, 0o000))]] as [string, (path: string) => void][]) : []),
];

const demo = (id: string, status = "active") => ({ account_id: id, account_type: "demo", status, currency: "USD" });
const real = (id: string, status = "active") => ({ account_id: id, account_type: "real", status, currency: "USD" });

afterEach(closeAccountServers);

async function servers(options: AccountServerOptions = {}): Promise<AccountServers> {
  return startAccountServers(options);
}

function run(argv: string[], started: AccountServers, extra: CliOptions = {}) {
  return cli(argv, started.ws.url, { ...started.options, ...extra, auth: { ...started.options.auth, ...extra.auth } });
}

function message(stderr: string): string {
  return (JSON.parse(stderr) as { error: { message: string } }).error.message;
}

function saveDefault(started: AccountServers, id: string): void {
  writeFileSync(join(started.configDir, "config.staging.json"), JSON.stringify({ default_account: id }));
}

const otpIds = (started: AccountServers) => started.otpRequests().map((request) => request.path.split("/").at(-2));

describe("deriv accounts", () => {
  test("[ACCT-001] help lists list, create, use and reset-demo in that order", async () => {
    const result = await cli(["accounts", "--help", "--output", "json"], "ws://127.0.0.1:1");
    expect(result.code).toBe(0);
    const help = JSON.parse(result.stdout) as { commands: { name: string }[] };
    expect(help.commands.map(({ name }) => name.split(" ")[0]).filter((name) => name !== "help")).toEqual(["list", "create", "use", "reset-demo"]);
  });

  test("[ACCT-001] root help lists --account and the account commands", async () => {
    const result = await cli(["--help", "--output", "json"], "ws://127.0.0.1:1");
    const help = JSON.parse(result.stdout) as { options: { flags: string; description: string }[]; commands: { name: string }[] };
    expect(help.options.find(({ flags }) => flags === "--account <id>")?.description).toBe(
      "Account to use for this command. Default: the one saved with `deriv accounts use`, or your demo account. Commands that don't act on an account ignore it.",
    );
    const names = help.commands.map(({ name }) => name.split(" ")[0]);
    for (const name of ["accounts", "balance", "portfolio", "statement", "profit-table"]) expect(names).toContain(name);
  });

  test("[ACCT-001] rejects an extra argument with a fixed message and contacts no server", async () => {
    const started = await servers();
    const result = await run(["accounts", "list", "extra", "--output", "json"], started);
    expect(result.code).toBe(2);
    expect(message(result.stderr)).toBe("Too many arguments.");
    expect(result.stderr).not.toContain("extra");
    expect(started.gateway.requests).toHaveLength(0);
  });

  test("[ACCT-001] no subcommand, an unknown one or an unknown option is a usage error that contacts no server", async () => {
    const started = await servers();
    for (const argv of [["accounts"], ["accounts", "frobnicate"], ["accounts", "list", "--nope"]]) {
      const result = await run([...argv, "--output", "json"], started);
      expect(result.code, argv.join(" ")).toBe(2);
    }
    expect(started.gateway.requests).toHaveLength(0);
  });
});

describe("account commands use the sign-in", () => {
  test("[ACCT-002] exits 3 with Not signed in and contacts no server with no token", async () => {
    const started = await servers({ auth: { keychain: memoryKeychain() } });
    for (const argv of ACCOUNT_COMMANDS) {
      const result = await run([...argv, "--output", "json"], started);
      expect(result, argv.join(" ")).toMatchObject({ code: 3, stdout: "", stderr: NOT_SIGNED_IN });
    }
    expect(started.gateway.requests).toHaveLength(0);
    expect(started.ws.connections).toBe(0);
  });

  test("[ACCT-002] Not signed in: on a build with no client ID, as the public E2E suite runs it", async () => {
    const cases: [MemoryKeychain, string][] = [
      [memoryKeychain(), ""],
      [unavailableKeychain(), UNREACHABLE_NOTE],
    ];
    for (const [keychain, note] of cases) {
      const started = await servers({ auth: { clientId: undefined, keychain } });
      const result = await run(["balance", "--output", "json"], started);
      expect(result).toMatchObject({ code: 3, stdout: "", stderr: `${note}${NOT_SIGNED_IN}` });
      expect(started.gateway.requests).toHaveLength(0);
    }
  });

  test("[ACCT-002] sends the token as a bearer header with the client ID", async () => {
    const started = await servers();
    await run(["accounts", "list", "--output", "json"], started);
    expect(started.gateway.requests[0]?.headers.authorization).toBe(`Bearer ${STORED_TOKEN}`);
    expect(started.gateway.requests[0]?.headers["deriv-app-id"]).toBe(TEST_CLIENT_ID);
  });

  test("[ACCT-002] an unreadable credentials file exits 1 naming it and contacts no server", async () => {
    const started = await servers({ auth: { keychain: memoryKeychain() } });
    const path = join(started.configDir, "credentials.json");
    writeFileSync(path, JSON.stringify({ staging: "nope" }));
    const result = await run(["accounts", "list", "--output", "json"], started);
    expect(result.code).toBe(1);
    expect(message(result.stderr)).toContain(path);
    expect(started.gateway.requests).toHaveLength(0);
  });

  test("[ACCT-002] notes an unreachable keychain before Not signed in", async () => {
    const started = await servers({ auth: { keychain: unavailableKeychain() } });
    const result = await run(["portfolio", "--output", "json"], started);
    expect(result).toMatchObject({ code: 3, stderr: `${UNREACHABLE_NOTE}${NOT_SIGNED_IN}` });
  });

  test("[ACCT-002] an unreachable gateway exits 1 naming its host and opens no WebSocket", async () => {
    const apiBaseUrl = `http://127.0.0.1:${await freePort()}`;
    const started = await servers({ auth: { apiBaseUrl } });
    const result = await run(["statement", "--output", "json"], started);
    expect(result.code).toBe(1);
    expect(message(result.stderr)).toContain(new URL(apiBaseUrl).host);
    expect(started.ws.connections).toBe(0);
  });

  test("[ACCT-002] a 401 to the account list exits 3 and requests no one-time URL", async () => {
    const started = await servers({ route: (_request, response) => (json(response, 401, {}), true) });
    const result = await run(["balance", "--output", "json"], started);
    expect(result.code).toBe(3);
    expect(message(result.stderr)).toContain("deriv auth login");
    expect(started.otpRequests()).toHaveLength(0);
  });

  test("[ACCT-002] a build with no client ID exits 1 naming DERIV_CLI_CLIENT_ID and sends nothing", async () => {
    const started = await servers({ auth: { clientId: undefined } });
    const result = await run(["accounts", "list", "--output", "json"], started);
    expect(result.code).toBe(1);
    expect(message(result.stderr)).toContain("DERIV_CLI_CLIENT_ID");
    expect(started.gateway.requests).toHaveLength(0);
  });

  test("[CRED-003] a 401 for the stored token on deriv balance says to run deriv auth login", async () => {
    const started = await servers({ route: (_request, response) => (json(response, 401, {}), true) });
    const result = await run(["balance", "--output", "json"], started);
    expect(result.code).toBe(3);
    expect(message(result.stderr)).toContain("deriv auth login");
    expect(result.stderr).not.toContain("DERIV_TOKEN");
    expect(started.gateway.requests[0]?.headers.authorization).toBe(`Bearer ${STORED_TOKEN}`);
    expect(result.stderr).not.toContain(STORED_TOKEN);
  });
});

describe("deriv accounts list", () => {
  test.each(["table", "json"])("[ACCT-012] %s help describes Options accounts without contacting the gateway", async (format) => {
    const fetch = vi.spyOn(globalThis, "fetch");
    try {
      const result = await cli(["accounts", "list", "--help", "--output", format], "ws://127.0.0.1:1");
      const description = "List your Options accounts, and mark the one commands use.";
      expect(result.code).toBe(0);
      expect(result.stderr).toBe("");
      expect(fetch).not.toHaveBeenCalled();
      if (format === "table") expect(result.stdout).toContain(`\n${description}\n`);
      else expect(JSON.parse(result.stdout)).toHaveProperty("description", description);
    } finally {
      fetch.mockRestore();
    }
  });

  test("[ACCT-003] lists the accounts in order and marks the demo account in use", async () => {
    const started = await servers();
    const result = await run(["accounts", "list", "--output", "json"], started);
    expect(result.code).toBe(0);
    expect(started.gateway.requests.map(({ method, path }) => `${method} ${path}`)).toEqual([`GET ${ACCOUNTS_PATH}`]);
    const records = JSON.parse(result.stdout) as Record<string, unknown>[];
    expect(records.map((record) => [record.account_id, record.in_use, record.real_trading])).toEqual([
      ["DOT90000001", true, null],
      ["ROT90000002", false, false],
    ]);
    expect(result.stdout).toContain('"balance": 10000.00');
    expect(result.stderr).toBe("");
  });

  test("[ACCT-003] --account marks another account in use", async () => {
    const started = await servers();
    const result = await run(["accounts", "list", "--account", "ROT90000002", "--output", "json"], started);
    const records = JSON.parse(result.stdout) as Record<string, unknown>[];
    expect(records.map((record) => [record.account_id, record.in_use])).toEqual([
      ["ROT90000002", true],
      ["DOT90000001", false],
    ]);
  });

  test("[ACCT-003] marks nothing in use and exits 0 silently with several demo accounts", async () => {
    const several = await servers({ accounts: [demo("DOT90000001"), demo("DOT90000003")] });
    const result = await run(["accounts", "list", "--output", "json"], several);
    expect(result).toMatchObject({ code: 0, stderr: "" });
    expect((JSON.parse(result.stdout) as Record<string, unknown>[]).map((record) => record.in_use)).toEqual([false, false]);
  });

  test("[ACCT-003] a saved default that isn't active marks nothing, warns once and exits 0", async () => {
    const saved = await servers({ accounts: [demo("DOT90000001")] });
    saveDefault(saved, "ROT90000002");
    const stale = await run(["accounts", "list", "--output", "json"], saved);
    expect(stale.code).toBe(0);
    expect((JSON.parse(stale.stdout) as Record<string, unknown>[]).map((record) => record.in_use)).toEqual([false]);
    expect(stale.stderr).toBe(
      "Warning: the account ROT90000002 saved with `deriv accounts use` isn't active, so no account is marked. Run `deriv accounts use` with another account.\n",
    );
  });

  test("[ACCT-003] an unknown or inactive --account exits 2 and prints nothing", async () => {
    const started = await servers({ accounts: [demo("DOT90000001"), demo("DOT90000009", "disabled")] });
    for (const id of ["NOSUCH", "DOT90000009"]) {
      const result = await run(["accounts", "list", "--account", id, "--output", "json"], started);
      expect(result.code, id).toBe(2);
      expect(result.stdout, id).toBe("");
      expect(message(result.stderr)).toBe(UNKNOWN_ACCOUNT);
    }
  });

  test("[ACCT-003] --account marks that account over a saved default or an unreadable config", async () => {
    const started = await servers();
    saveDefault(started, "DOT90000001");
    const saved = await run(["accounts", "list", "--account", "ROT90000002", "--output", "json"], started);
    expect((JSON.parse(saved.stdout) as Record<string, unknown>[]).map((record) => record.in_use)).toEqual([true, false]);
    const path = join(started.configDir, "config.staging.json");
    writeFileSync(path, "not json");
    const unreadable = await run(["accounts", "list", "--account", "ROT90000002", "--output", "json"], started);
    expect(unreadable).toMatchObject({ code: 0, stderr: `${realTradingWarning(path, NOT_JSON)}\n` });
    expect(
      (JSON.parse(unreadable.stdout) as Record<string, unknown>[]).map((record) => [record.account_id, record.in_use, record.real_trading]),
    ).toEqual([
      ["ROT90000002", true, false],
      ["DOT90000001", false, null],
    ]);
  });

  test("[ACCT-003] an unreadable config.json marks nothing, warns once and exits 0", async () => {
    const started = await servers();
    const path = join(started.configDir, "config.staging.json");
    for (const [content, problem] of [
      ["not json", NOT_JSON],
      ['{"default_account":3}', WRONG_SHAPE],
    ] as const) {
      writeFileSync(path, content);
      const result = await run(["accounts", "list", "--output", "json"], started);
      expect(result.code, content).toBe(0);
      expect((JSON.parse(result.stdout) as Record<string, unknown>[]).map((record) => [record.in_use, record.real_trading])).toEqual([
        [false, null],
        [false, false],
      ]);
      expect(result.stderr).toBe(`${configWarning(path, problem)}\n`);
    }
  });

  test("[ACCT-003] a config.json that can't be read from disk marks nothing, warns once and exits 0", async () => {
    for (const [name, make] of unreadableConfigs) {
      const started = await servers();
      const path = join(started.configDir, "config.staging.json");
      make(path);
      const result = await run(["accounts", "list", "--output", "json"], started);
      expect(result.code, name).toBe(0);
      expect(
        (JSON.parse(result.stdout) as Record<string, unknown>[]).map((record) => record.in_use),
        name,
      ).toEqual([false, false]);
      expect(result.stderr, name).toBe(`${configWarning(path, CANT_READ)}\n`);
    }
  });

  test("[ACCT-003] marks the only demo account with one demo, and nothing with none", async () => {
    const one = await servers({ accounts: [demo("DOT90000001")] });
    const result = await run(["accounts", "list", "--output", "json"], one);
    expect((JSON.parse(result.stdout) as Record<string, unknown>[]).map((record) => record.in_use)).toEqual([true]);
    const none = await servers({ accounts: [real("ROT90000002"), demo("DOT90000009", "disabled")] });
    const noDemo = await run(["accounts", "list", "--output", "json"], none);
    expect(noDemo).toMatchObject({ code: 0, stderr: "" });
    expect((JSON.parse(noDemo.stdout) as Record<string, unknown>[]).map((record) => record.in_use)).toEqual([false, false]);
  });

  test("[ACCT-003] Demo account in use when nothing is saved", async () => {
    const started = await servers({ accounts: [real("ROT90000002"), demo("DOT90000001")] });
    const result = await run(["accounts", "list", "--output", "json"], started);
    expect(result.code).toBe(0);
    const records = JSON.parse(result.stdout) as Record<string, unknown>[];
    expect(records[0]).toMatchObject({ account_id: "DOT90000001", account_type: "demo", in_use: true, real_trading: null });
    expect(records.slice(1).map((record) => [record.account_id, record.in_use])).toEqual([["ROT90000002", false]]);
  });

  test("[ACCT-003] marks a saved default that is active", async () => {
    const started = await servers();
    saveDefault(started, "ROT90000002");
    const result = await run(["accounts", "list", "--output", "json"], started);
    expect((JSON.parse(result.stdout) as Record<string, unknown>[]).map((record) => [record.account_id, record.in_use])).toEqual([
      ["ROT90000002", true],
      ["DOT90000001", false],
    ]);
  });

  test("[ACCT-003] keeps the API's order after the account in use", async () => {
    const started = await servers({ accounts: [real("ROT90000002"), real("ROT90000007"), demo("DOT90000001")] });
    const result = await run(["accounts", "list", "--output", "json"], started);
    expect((JSON.parse(result.stdout) as Record<string, unknown>[]).map((record) => record.account_id)).toEqual([
      "DOT90000001",
      "ROT90000002",
      "ROT90000007",
    ]);
  });

  test("[ACCT-003] real_trading per account", async () => {
    const started = await servers({ accounts: [demo("DOT90000001"), real("ROT90000002"), real("ROT90000007")] });
    writeFileSync(join(started.configDir, "config.staging.json"), JSON.stringify({ real_trading: ["ROT90000002"] }));
    const result = await run(["accounts", "list", "--output", "json"], started);
    expect(result).toMatchObject({ code: 0, stderr: "" });
    expect((JSON.parse(result.stdout) as Record<string, unknown>[]).map((record) => [record.account_id, record.real_trading])).toEqual([
      ["DOT90000001", null],
      ["ROT90000002", true],
      ["ROT90000007", false],
    ]);
    writeFileSync(join(started.configDir, "config.staging.json"), JSON.stringify({ real_trading: true }));
    const all = await run(["accounts", "list", "--output", "json"], started);
    expect((JSON.parse(all.stdout) as Record<string, unknown>[]).map((record) => record.real_trading)).toEqual([null, true, true]);
  });

  test("[ACCT-003] Note for a refused real account in a table", async () => {
    const started = await servers({ accounts: [demo("DOT90000001"), real("ROT90000002"), real("ROT90000007")] });
    const table = await run(["accounts", "list", "--output", "table"], started);
    expect(table.code).toBe(0);
    expect(table.stderr).toBe(
      `Trades on ROT90000002, ROT90000007 are refused because real_trading is false. Run \`deriv config list\` to see your settings, and see ${README_LINK} to turn it on.\n`,
    );
    expect(table.stdout.split("\n")[0]).toContain("real_trading");
    const json = await run(["accounts", "list", "--output", "json"], started);
    expect(json.stderr).toBe("");
    writeFileSync(join(started.configDir, "config.staging.json"), JSON.stringify({ real_trading: true }));
    const on = await run(["accounts", "list", "--output", "table"], started);
    expect(on.stderr).toBe("");
  });

  test("[ACCT-003] Note for one refused real account", async () => {
    const started = await servers({ accounts: [demo("DOT90000001"), real("ROT90000002")] });
    const table = await run(["accounts", "list", "--output", "table"], started);
    expect(table.code).toBe(0);
    expect(table.stderr).toBe(
      `Trades on ROT90000002 are refused because real_trading is false. Run \`deriv config list\` to see your settings, and see ${README_LINK} to turn it on.\n`,
    );
  });

  test("[ACCT-003] no real_trading note with an unreadable file", async () => {
    const started = await servers();
    const path = join(started.configDir, "config.staging.json");
    writeFileSync(path, '{"default_account":"ROT90000002" "real_trading":true}');
    const result = await run(["accounts", "list", "--output", "table"], started);
    expect(result.code).toBe(0);
    expect(result.stderr).toBe(`${configWarning(path, NOT_JSON)}\n`);
    expect(result.stderr).not.toContain("refused because real_trading is false");
    expect(result.stdout.split("\n")[0]).toContain("real_trading");
  });

  test("[ACCT-003] --account on the list ignores an unreadable config file", async () => {
    const started = await servers();
    const path = join(started.configDir, "config.staging.json");
    writeFileSync(path, '{"default_account":"ROT90000002" "real_trading":true}');
    for (const format of ["table", "json"]) {
      const result = await run(["accounts", "list", "--account", "ROT90000002", "--output", format], started);
      expect(result.code, format).toBe(0);
      expect(result.stderr, format).toBe(`${realTradingWarning(path, NOT_JSON)}\n`);
      expect(result.stderr, format).not.toContain("refused because real_trading is false");
    }
  });

  test("[ACCT-003] prints [] for no accounts", async () => {
    const started = await servers({ accounts: [] });
    const result = await run(["accounts", "list", "--output", "json"], started);
    expect(result).toMatchObject({ code: 0, stdout: "[]\n" });
  });

  test("[ACCT-003] a reply whose data isn't a list of records exits 1", async () => {
    for (const listBody of ['{"data":{}}', '{"data":[3]}', '{"data":[{"account_type":"demo"}]}']) {
      const started = await servers({ listBody });
      const result = await run(["accounts", "list", "--output", "json"], started);
      expect(result.code, listBody).toBe(1);
      expect(message(result.stderr)).toBe(UNREADABLE);
    }
  });

  test("[ACCT-003] an account ID holding a control or format character exits 1", async () => {
    for (const id of ["ROT9000\\u202e0002", "ROT9000\\u001b[2K0002"]) {
      const listBody = JSON.stringify({ data: [demo("DOT90000001")] }).replace(
        "]}",
        `,{"account_id":"${id}","account_type":"real","status":"active","currency":"USD"}]}`,
      );
      const started = await servers({ listBody });
      const result = await run(["accounts", "list", "--output", "json"], started, TERMINAL);
      expect(result.code, id).toBe(1);
      expect(result.stdout, id).toBe("");
      expect(message(result.stderr)).toBe(UNREADABLE);
    }
  });

  test("[ACCT-003] an account type holding a control or format character exits 1", async () => {
    const listBody = JSON.stringify({ data: [demo("DOT90000001")] }).replace(
      "]}",
      ',{"account_id":"ROT90000002","account_type":"real\\u001b[2K","status":"active","currency":"USD"}]}',
    );
    const started = await servers({ listBody });
    const result = await run(["accounts", "list", "--output", "json"], started, TERMINAL);
    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    expect(message(result.stderr)).toBe(UNREADABLE);
  });
});

describe("a user with no Options accounts", () => {
  const NO_ACCOUNTS = "This Deriv user has no Options accounts yet. Create one with `deriv accounts create --type demo`.";
  const listNotFound =
    (body = "Not Found"): RouteHandler =>
    (request, response) => {
      if (request.method !== "GET" || request.path !== ACCOUNTS_PATH) return false;
      response.writeHead(404, { "Content-Type": "text/plain" }).end(body);
      return true;
    };

  test("[ACCT-011] [CLO-003] accounts list keeps its demo account hint and structured empty output", async () => {
    const auth = testAuth({
      keychain: memoryKeychain({
        staging: JSON.stringify({ accessToken: STORED_TOKEN, expiresAt: null, scopes: ["trade", "account_manage"], environment: "staging" }),
      }),
    });
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("Not Found", { status: 404 }));
    try {
      for (const [format, stdout] of [
        ["table", "You have no Options accounts yet. Create a demo one with `deriv accounts create --type demo`.\n"],
        ["json", "[]\n"],
        ["ndjson", ""],
      ] as const) {
        const result = await cli(["accounts", "list", "--output", format], "ws://127.0.0.1:1", { auth });
        expect(result).toEqual({ code: 0, stdout, stderr: "" });
      }
      expect(fetch).toHaveBeenCalledTimes(3);
    } finally {
      fetch.mockRestore();
    }
  });

  test("[ACCT-011] accounts list --account with no accounts exits 2 with the --account message", async () => {
    const started = await servers({ route: listNotFound() });
    for (const format of ["json", "table"]) {
      const result = await run(["accounts", "list", "--account", "ROT123", "--output", format], started);
      expect(result.code, format).toBe(2);
      expect(result.stdout, format).toBe("");
      expect(result.stderr, format).toContain(UNKNOWN_ACCOUNT);
    }
  });

  test("[ACCT-011] accounts list with no accounts warns about an unreadable config file before the data", async () => {
    const started = await servers({ route: listNotFound() });
    const path = join(started.configDir, "config.staging.json");
    writeFileSync(path, "not json");
    for (const [format, stdout] of [
      ["json", "[]\n"],
      ["ndjson", ""],
      ["table", "You have no Options accounts yet. Create a demo one with `deriv accounts create --type demo`.\n"],
    ] as const) {
      const result = await run(["accounts", "list", "--output", format], started);
      expect(result, format).toMatchObject({ code: 0, stdout, stderr: `${configWarning(path, NOT_JSON)}\n` });
    }
  });

  test("[ACCT-011] a 404 that is an API error is still an empty list", async () => {
    const route: RouteHandler = (request, response) => {
      if (request.method !== "GET" || request.path !== ACCOUNTS_PATH) return false;
      json(response, 404, { errors: [{ code: "NotFound", message: "No accounts." }] });
      return true;
    };
    const started = await servers({ route });
    expect(await run(["accounts", "list", "--output", "json"], started)).toMatchObject({ code: 0, stdout: "[]\n" });
  });

  test("[ACCT-005] balance, with and without --account, exits 1 with the no-accounts message and requests no one-time URL", async () => {
    const started = await servers({ route: listNotFound() });
    for (const argv of [["balance"], ["balance", "--account", "ROT90000002"]]) {
      const result = await run([...argv, "--output", "json"], started);
      expect(result.code, argv.join(" ")).toBe(1);
      expect(message(result.stderr)).toBe(NO_ACCOUNTS);
    }
    expect(started.otpRequests()).toHaveLength(0);
  });

  test("[ACCT-011] accounts use and reset-demo exit 1 with the no-accounts message", async () => {
    const started = await servers({ route: listNotFound() });
    for (const argv of [
      ["accounts", "use", "DOT90000001"],
      ["accounts", "reset-demo"],
      ["accounts", "reset-demo", "DOT90000001"],
    ]) {
      const result = await run([...argv, "--output", "json"], started);
      expect(result.code, argv.join(" ")).toBe(1);
      expect(message(result.stderr)).toBe(NO_ACCOUNTS);
    }
    expect(started.requests("POST")).toHaveLength(0);
    expect(existsSync(join(started.configDir, "config.staging.json"))).toBe(false);
  });

  test("[ACCT-011] accounts create works while the list replies 404", async () => {
    const started = await servers({ route: listNotFound() });
    const result = await run(["accounts", "create", "--type", "demo", "--output", "json"], started);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ account_id: "DOT90000003" });
  });

  test("[ACCT-011] a 500 on the list still fails with the gateway's message", async () => {
    const route: RouteHandler = (request, response) => {
      if (request.method !== "GET" || request.path !== ACCOUNTS_PATH) return false;
      response.writeHead(500, { "Content-Type": "text/plain" }).end("Internal error");
      return true;
    };
    const started = await servers({ route });
    const result = await run(["accounts", "list", "--output", "json"], started);
    expect(result.code).toBe(1);
    expect(message(result.stderr)).toBe("The Deriv API returned HTTP 500: Internal error");
  });

  test("[ACCT-005] resolveAccount gives no-accounts first for an empty list, whatever was requested", () => {
    const auth = testAuth();
    expect(resolveAccount(auth, [])).toEqual({ reason: "no-accounts" });
    expect(resolveAccount(auth, [], "ROT90000002")).toEqual({ reason: "no-accounts" });
  });
});

describe("deriv accounts create", () => {
  const createReply = (status: number, data: unknown) =>
    servers({
      route: (request, response) => request.method === "POST" && request.path === ACCOUNTS_PATH && (json(response, status, { data }), true),
    });

  test("[ACCT-004] posts the type, currency and group and prints the new account", async () => {
    const started = await servers();
    const result = await run(["accounts", "create", "--type", "demo", "--output", "json"], started);
    expect(result.code).toBe(0);
    const posts = started.requests("POST", ACCOUNTS_PATH);
    expect(posts).toHaveLength(1);
    expect(posts[0]?.body).toBe('{"account_type":"demo","currency":"USD","group":"row"}');
    expect(posts[0]?.headers["content-type"]).toBe("application/json");
    expect(JSON.parse(result.stdout)).toMatchObject({ account_id: "DOT90000003", account_type: "demo" });
    expect(result.stdout).toContain('"balance": 10000.00');
    expect(existsSync(join(started.configDir, "config.staging.json"))).toBe(false);
    expect(existsSync(join(started.configDir, "config.json"))).toBe(false);
  });

  test("[ACCT-004] a missing or unlisted option value is a usage error that sends nothing", async () => {
    const started = await servers();
    const cases: [string[], string | undefined][] = [
      [["accounts", "create"], undefined],
      [["accounts", "create", "--type", "gold"], "Invalid value for --type <type>."],
      [["accounts", "create", "--type", "demo", "--currency", "EUR"], "Invalid value for --currency <currency>."],
      [["accounts", "create", "--type", "demo", "--group", "eu"], "Invalid value for --group <group>."],
    ];
    for (const [argv, start] of cases) {
      const result = await run([...argv, "--output", "json"], started);
      expect(result.code, argv.join(" ")).toBe(2);
      if (start !== undefined) expect(message(result.stderr).startsWith(start), result.stderr).toBe(true);
    }
    const currency = await run(["accounts", "create", "--type", "demo", "--currency", "EUR", "--output", "json"], started);
    expect(message(currency.stderr)).toContain("USD");
    expect(started.gateway.requests).toHaveLength(0);
  });

  test("[ACCT-004] a 2xx reply with no data exits 0 with the requested record and a note, and no banner", async () => {
    const NO_ID = "The Deriv API didn't return the new account's ID. Run `deriv accounts list` to see it.\n";
    const replies: [string, (response: ServerResponse) => void][] = [
      ["empty 201", (response) => response.writeHead(201).end()],
      ["blank 201", (response) => json(response, 201, " \n ")],
      ["204", (response) => response.writeHead(204).end()],
      ["201 with no data", (response) => json(response, 201, {})],
    ];
    for (const [name, reply] of replies) {
      const started = await servers({
        route: (request, response) => request.method === "POST" && request.path === ACCOUNTS_PATH && (reply(response), true),
      });
      const result = await run(["accounts", "create", "--type", "real", "--output", "json"], started, {
        auth: { terminal: { stdin: false, stderr: true } },
      });
      expect(result.code, name).toBe(0);
      expect(JSON.parse(result.stdout), name).toEqual({ account_type: "real", currency: "USD", group: "row" });
      expect(result.stderr, name).toBe(NO_ID);
    }
    const started = await servers({
      route: (request, response) => request.method === "POST" && request.path === ACCOUNTS_PATH && (response.writeHead(201).end(), true),
    });
    const ndjson = await run(["accounts", "create", "--type", "demo", "--output", "ndjson"], started);
    expect(ndjson).toMatchObject({ code: 0, stdout: '{"account_type":"demo","currency":"USD","group":"row"}\n', stderr: NO_ID });
    const table = await run(["accounts", "create", "--type", "demo", "--output", "table"], started);
    expect(table.code).toBe(0);
    for (const value of ["demo", "USD", "row"]) expect(table.stdout).toContain(value);
  });

  test("[ACCT-004] [ACEX-001] a 200 for an account that already exists prints that one record and notes it on stderr", async () => {
    const existingDemo = { account_id: "DOT90000001", account_type: "demo", status: "active", currency: "USD", group: "row" };
    const demoServer = await createReply(200, existingDemo);
    const demoNote = "You already have a demo account, so no new account was created.\n";
    const demoResult = await run(["accounts", "create", "--type", "demo", "--output", "json"], demoServer, TERMINAL);
    expect(demoResult).toMatchObject({ code: 0, stderr: demoNote });
    expect(JSON.parse(demoResult.stdout)).toEqual(existingDemo);

    const demoTable = await run(["accounts", "create", "--type", "demo", "--output", "table"], demoServer, TERMINAL);
    expect(demoTable).toMatchObject({ code: 0, stderr: demoNote });
    expect(demoTable.stdout).toMatch(/^account_id +DOT90000001$/m);

    const demoNdjson = await run(["accounts", "create", "--type", "demo", "--output", "ndjson"], demoServer, TERMINAL);
    expect(demoNdjson).toMatchObject({ code: 0, stderr: demoNote });
    expect(demoNdjson.stdout.trim().split("\n")).toHaveLength(1);
    expect(JSON.parse(demoNdjson.stdout)).toEqual(existingDemo);

    const existingReal = real("ROT90000002");
    const realServer = await createReply(200, existingReal);
    const realResult = await run(["accounts", "create", "--type", "real", "--output", "json"], realServer, TERMINAL);
    expect(realResult.code).toBe(0);
    expect(realResult.stderr).toBe("Using REAL account ROT90000002: real money.\nYou already have a real account, so no new account was created.\n");
    expect(JSON.parse(realResult.stdout)).toEqual(existingReal);

    const realNonTerminal = await run(["accounts", "create", "--type", "real", "--output", "json"], realServer);
    expect(realNonTerminal.code).toBe(0);
    expect(realNonTerminal.stderr).toBe("You already have a real account, so no new account was created.\n");
    expect(JSON.parse(realNonTerminal.stdout)).toEqual(existingReal);
  });

  test("[ACCT-004] [ACEX-002] a 201 list of one record prints that record in every output format with no existing-account note", async () => {
    const started = await servers();
    const jsonResult = await run(["accounts", "create", "--type", "demo", "--output", "json"], started);
    expect(jsonResult.code).toBe(0);
    expect(jsonResult.stderr).toBe("");
    expect(JSON.parse(jsonResult.stdout)).toMatchObject({ account_id: "DOT90000003" });
    const ndjson = await run(["accounts", "create", "--type", "demo", "--output", "ndjson"], started);
    expect(ndjson.code).toBe(0);
    expect(ndjson.stderr).toBe("");
    expect(ndjson.stdout.trim().split("\n")).toHaveLength(1);
    expect(JSON.parse(ndjson.stdout)).toMatchObject({ account_id: "DOT90000003" });
    const table = await run(["accounts", "create", "--type", "demo", "--output", "table"], started);
    expect(table.code).toBe(0);
    expect(table.stderr).toBe("");
    expect(table.stdout).toMatch(/^account_id +DOT90000003$/m);

    const realServer = await createReply(201, [real("ROT90000005")]);
    const realResult = await run(["accounts", "create", "--type", "real", "--output", "json"], realServer, TERMINAL);
    expect(realResult.code).toBe(0);
    expect(realResult.stderr).toBe("Using REAL account ROT90000005: real money.\n");
    expect(JSON.parse(realResult.stdout)).toMatchObject({ account_id: "ROT90000005" });
  });

  test("[ACCT-004] a 201 list of no records or several prints the list with a hint, exits 0, and no banner", async () => {
    const HINT = "Run `deriv accounts list` to see your accounts.\n";
    const auth = testAuth({
      ...TERMINAL.auth,
      keychain: memoryKeychain({
        staging: JSON.stringify({ accessToken: STORED_TOKEN, expiresAt: null, scopes: ["trade", "account_manage"], environment: "staging" }),
      }),
    });
    const several = [real("ROT90000005"), real("ROT90000006")];
    const fetch = vi.spyOn(globalThis, "fetch");
    try {
      for (const [format, data, stdout, stderr] of [
        ["json", [], "[]\n", HINT],
        ["ndjson", [], "", HINT],
        ["json", several, `${JSON.stringify(several, null, 2)}\n`, HINT],
        ["table", [], "", `No results.\n${HINT}`],
      ] as const) {
        fetch.mockResolvedValueOnce(Response.json({ data }, { status: 201 }));
        const result = await cli(["accounts", "create", "--type", "real", "--output", format], "ws://127.0.0.1:1", { auth });
        expect(result, format).toEqual({ code: 0, stdout, stderr });
      }
    } finally {
      fetch.mockRestore();
    }
  });

  test("[ACCT-004] a 2xx reply whose data isn't an object or a list of records exits 1 as unreadable", async () => {
    for (const body of ['{"data":[1]}', '{"data":"x"}', '{"data":null}', '{"data":3}', '{"data":']) {
      const started = await servers({
        route: (request, response) => request.method === "POST" && request.path === ACCOUNTS_PATH && (json(response, 201, body), true),
      });
      const result = await run(["accounts", "create", "--type", "demo", "--output", "json"], started);
      expect(result.code, body).toBe(1);
      expect(message(result.stderr), body).toBe(UNREADABLE);
      expect(result.stdout, body).toBe("");
    }
  });

  test("[ACCT-004] a 403 exits 4 naming the account_manage scope", async () => {
    const started = await servers({
      route: (request, response) =>
        request.method === "POST" &&
        (json(response, 403, {}, { "WWW-Authenticate": 'Bearer error="insufficient_scope", scope="account_manage"' }), true),
    });
    const result = await run(["accounts", "create", "--type", "real", "--output", "json"], started);
    expect(result.code).toBe(4);
    expect(message(result.stderr)).toBe("Your token is missing the account_manage scope. Run `deriv auth login` to sign in again.");
  });
});

describe("choosing the account", () => {
  test("[ACCT-005] uses the only active demo account with no option and nothing saved", async () => {
    const started = await servers();
    const result = await run(["balance", "--output", "json"], started);
    expect(result.code).toBe(0);
    expect(otpIds(started)).toEqual(["DOT90000001"]);
  });

  test("[ACCT-005] uses the saved default", async () => {
    const started = await servers();
    saveDefault(started, "ROT90000002");
    await run(["balance", "--output", "json"], started);
    expect(otpIds(started)).toEqual(["ROT90000002"]);
  });

  test("[ACCT-005] --account overrides the saved default", async () => {
    const started = await servers();
    saveDefault(started, "ROT90000002");
    await run(["balance", "--account", "DOT90000001", "--output", "json"], started);
    expect(otpIds(started)).toEqual(["DOT90000001"]);
  });

  test("[ACCT-005] an unknown --account is a usage error that doesn't repeat it", async () => {
    const started = await servers();
    const result = await run(["balance", "--account", "NOPE123", "--output", "json"], started);
    expect(result.code).toBe(2);
    expect(JSON.parse(result.stderr)).toMatchObject({
      error: {
        code: "usage_error",
        message: "No active account has the ID given with --account. Run `deriv accounts list` to see your accounts.",
      },
    });
    expect(result.stderr).not.toContain("NOPE123");
    expect(started.otpRequests()).toHaveLength(0);
  });

  test("[ACCT-005] an inactive --account is a usage error", async () => {
    const started = await servers({ accounts: [demo("DOT90000001"), demo("DOT90000009", "disabled")] });
    const result = await run(["portfolio", "--account", "DOT90000009", "--output", "json"], started);
    expect(result.code).toBe(2);
    expect(started.otpRequests()).toHaveLength(0);
  });

  test("[ACCT-005] a saved default that isn't active is a usage error naming it", async () => {
    const started = await servers({ accounts: [demo("DOT90000001")] });
    saveDefault(started, "ROT90000002");
    const result = await run(["balance", "--output", "json"], started);
    expect(result.code).toBe(2);
    expect(message(result.stderr)).toBe(
      "The account ROT90000002 saved with `deriv accounts use` isn't active. Run `deriv accounts use` with another account, or pass --account.",
    );
    expect(started.otpRequests()).toHaveLength(0);
  });

  test("[ACCT-005] no active demo account suggests creating one", async () => {
    const started = await servers({ accounts: [real("ROT90000002"), demo("DOT90000009", "disabled")] });
    const result = await run(["balance", "--output", "json"], started);
    expect(result.code).toBe(2);
    expect(message(result.stderr)).toBe("You have no active demo account. Run `deriv accounts create --type demo` to create one.");
    expect(started.otpRequests()).toHaveLength(0);
  });

  test("[ACCT-005] several active demo accounts are named in order", async () => {
    const started = await servers({ accounts: [demo("DOT90000001"), real("ROT90000002"), demo("DOT90000003")] });
    const result = await run(["balance", "--output", "json"], started);
    expect(result.code).toBe(2);
    expect(message(result.stderr)).toBe(
      "You have several active demo accounts: DOT90000001, DOT90000003. Choose one with --account <id> or `deriv accounts use <id>`.",
    );
    expect(started.otpRequests()).toHaveLength(0);
  });
});

describe("resolveAccount", () => {
  const account = (id: string, type: string, active = true): Account => ({ id, type, active, record: { account_id: id } });
  const accounts = [account("DOT90000001", "demo"), account("ROT90000002", "real"), account("DOT90000009", "demo", false)];
  const authWith = (config?: string) => {
    const auth = testAuth();
    if (config !== undefined) writeFileSync(join(auth.configDir, "config.staging.json"), config);
    return auth;
  };

  test("[ACCT-005] returns the requested, saved or only demo account", () => {
    const [demoAccount, realAccount] = accounts;
    expect(resolveAccount(authWith(), accounts, "ROT90000002")).toEqual({ account: realAccount });
    expect(resolveAccount(authWith('{"default_account":"ROT90000002"}'), accounts)).toEqual({ account: realAccount });
    expect(resolveAccount(authWith(), accounts)).toEqual({ account: demoAccount });
  });

  test("[ACCT-005] requested-not-found for an unknown or inactive requested ID", () => {
    for (const id of ["NOSUCH", "DOT90000009"]) {
      expect(resolveAccount(authWith(), accounts, id), id).toEqual({ reason: "requested-not-found" });
    }
  });

  test("[ACCT-005] saved-inactive with the saved ID", () => {
    expect(resolveAccount(authWith('{"default_account":"DOT90000009"}'), accounts)).toEqual({ reason: "saved-inactive", id: "DOT90000009" });
  });

  test("[ACCT-005] unreadable-config with the path, and no config read with a requested ID", () => {
    for (const config of ["not json", '{"default_account":["DOT1"]}']) {
      const auth = authWith(config);
      expect(resolveAccount(auth, accounts), config).toMatchObject({
        reason: "unreadable-config",
        path: join(auth.configDir, "config.staging.json"),
      });
      expect(resolveAccount(auth, accounts, "DOT90000001"), config).toEqual({ account: accounts[0] });
    }
    const directory = testAuth();
    mkdirSync(join(directory.configDir, "config.staging.json"));
    expect(resolveAccount(directory, accounts)).toEqual({
      reason: "unreadable-config",
      path: join(directory.configDir, "config.staging.json"),
      problem: "read",
    });
  });

  test("[ACCT-005] no-demo with no active demo account", () => {
    expect(resolveAccount(authWith(), [account("ROT90000002", "real"), account("DOT90000009", "demo", false)])).toEqual({ reason: "no-demo" });
  });

  test("[ACCT-005] several-demos with the IDs in order", () => {
    const demos = [account("DOT90000003", "demo"), account("DOT90000001", "demo")];
    expect(resolveAccount(authWith(), demos)).toEqual({ reason: "several-demos", ids: ["DOT90000003", "DOT90000001"] });
  });
});

describe("deriv accounts use", () => {
  const configFile = (started: AccountServers) => join(started.configDir, "config.staging.json");

  test("[ACCT-006] saves a real account and prints it in json and ndjson", async () => {
    const started = await servers();
    const result = await run(["accounts", "use", "ROT90000002", "--output", "json"], started);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ account_id: "ROT90000002", account_type: "real" });
    expect(JSON.parse(readFileSync(configFile(started), "utf8"))).toEqual({ default_account: "ROT90000002" });
    const ndjson = await run(["accounts", "use", "ROT90000002", "--output", "ndjson"], started);
    expect(ndjson.stdout).toBe('{"account_id":"ROT90000002","account_type":"real"}\n');
    expect(readFileSync(configFile(started), "utf8")).not.toContain(STORED_TOKEN);
  });

  test("[ACCT-006] prints a confirmation in a table", async () => {
    const started = await servers();
    const result = await run(["accounts", "use", "DOT90000001", "--output", "table"], started);
    expect(result).toMatchObject({ code: 0, stdout: "✓ Commands now use account DOT90000001 (demo) by default.\n" });
  });

  test("[ACCT-006] keeps the other environment's entry", async () => {
    const started = await servers();
    const published = join(started.configDir, "config.json");
    writeFileSync(published, JSON.stringify({ default_account: "ROT1" }));
    await run(["accounts", "use", "DOT90000001", "--output", "json"], started);
    expect(JSON.parse(readFileSync(published, "utf8"))).toEqual({ default_account: "ROT1" });
    expect(JSON.parse(readFileSync(configFile(started), "utf8"))).toEqual({ default_account: "DOT90000001" });
  });

  test("[ACCT-006] Published build file name", async () => {
    const started = await servers({ auth: { environment: "production" } });
    started.keychain.entries.set("production", started.keychain.entries.get("staging") ?? "");
    const result = await run(["accounts", "use", "DOT90000001", "--output", "json"], started);
    expect(result.code).toBe(0);
    const text = readFileSync(join(started.configDir, "config.json"), "utf8");
    expect(JSON.parse(text)).toEqual({ default_account: "DOT90000001" });
    expect(text).not.toMatch(/production|staging/);
    expect(existsSync(configFile(started))).toBe(false);
  });

  test("[ACCT-006] an unknown or inactive ID exits 2 without repeating it and changes nothing", async () => {
    const started = await servers({ accounts: [demo("DOT90000001"), demo("DOT90000009", "disabled")] });
    for (const id of ["NOPE123", "DOT90000009"]) {
      const result = await run(["accounts", "use", id, "--output", "json"], started);
      expect(result.code, id).toBe(2);
      expect(message(result.stderr)).toBe("No active account has that ID. Run `deriv accounts list` to see your accounts.");
      expect(result.stderr).not.toContain(id);
    }
    expect(existsSync(configFile(started))).toBe(false);
  });

  test("[ACCT-006] an unreadable config.json exits 1 naming it, unless --account is given", async () => {
    const started = await servers();
    writeFileSync(configFile(started), "not json");
    const result = await run(["balance", "--output", "json"], started);
    expect(result.code).toBe(1);
    expect(message(result.stderr)).toBe(configError(configFile(started), NOT_JSON));
    expect(started.otpRequests()).toHaveLength(0);
    const withAccount = await run(["balance", "--account", "DOT90000001", "--output", "json"], started);
    expect(withAccount.code).toBe(0);
    expect(otpIds(started)).toEqual(["DOT90000001"]);
  });

  test("[ACCT-006] a config.json that can't be read from disk exits 1 with the config message and no file system error", async () => {
    for (const [name, make] of unreadableConfigs) {
      const started = await servers();
      make(configFile(started));
      const result = await run(["balance", "--output", "json"], started);
      expect(result.code, name).toBe(1);
      expect(message(result.stderr), name).toBe(configError(configFile(started), CANT_READ));
      expect(result.stderr, name).not.toMatch(/EISDIR|EACCES|EPERM/);
      expect(started.otpRequests(), name).toHaveLength(0);
    }
  });

  test.skipIf(!canDenyRead)("[ACCT-006] replaces a config.json with mode 000", async () => {
    const started = await servers();
    writeFileSync(configFile(started), "{}");
    chmodSync(configFile(started), 0o000);
    const result = await run(["accounts", "use", "DOT90000001", "--output", "json"], started);
    expect(result.code).toBe(0);
    expect(JSON.parse(readFileSync(configFile(started), "utf8"))).toEqual({ default_account: "DOT90000001" });
  });

  test("[ACCT-006] a directory in config.json's place exits 1 saying it can't be saved, with no file system error", async () => {
    const started = await servers();
    mkdirSync(join(configFile(started), "inside"), { recursive: true });
    const result = await run(["accounts", "use", "DOT90000001", "--output", "json"], started);
    expect(result.code).toBe(1);
    expect(message(result.stderr)).toBe(
      `The CLI can't save the config file ${configFile(started)}. Delete it, then run \`deriv accounts use\` again.`,
    );
    expect(result.stderr).not.toMatch(/EISDIR|ENOTEMPTY|EEXIST|EPERM/);
  });

  test("[ACCT-006] keeps other environments and unknown keys, and accounts list then reads the file without a warning", async () => {
    const started = await servers();
    writeFileSync(configFile(started), JSON.stringify({ default_account: "ROT90000002", settings: {} }));
    const list = await run(["accounts", "list", "--output", "json"], started);
    expect(list).toMatchObject({ code: 0, stderr: "" });
    const used = await run(["accounts", "use", "DOT90000001", "--output", "json"], started);
    expect(used.code).toBe(0);
    expect(JSON.parse(readFileSync(configFile(started), "utf8"))).toEqual({ default_account: "DOT90000001", settings: {} });
    const after = await run(["accounts", "list", "--output", "json"], started);
    expect(after).toMatchObject({ code: 0, stderr: "" });
    expect((JSON.parse(after.stdout) as { account_id: string; in_use: boolean }[]).find((row) => row.in_use)?.account_id).toBe("DOT90000001");
  });

  test("[ACCT-006] keeps other keys in this environment's entry", async () => {
    const started = await servers();
    writeFileSync(configFile(started), JSON.stringify({ default_account: "DOT90000001", real_trading: true, max_stake: "100.00" }));
    const result = await run(["accounts", "use", "ROT90000002", "--output", "json"], started);
    expect(result.code).toBe(0);
    expect(JSON.parse(readFileSync(configFile(started), "utf8"))).toEqual({
      default_account: "ROT90000002",
      real_trading: true,
      max_stake: "100.00",
    });
  });

  test("[ACCT-006] an own entry whose account isn't a string is unreadable, and accounts use replaces it", async () => {
    const started = await servers();
    writeFileSync(configFile(started), JSON.stringify({ default_account: 5 }));
    const result = await run(["balance", "--output", "json"], started);
    expect(result.code).toBe(1);
    expect(message(result.stderr)).toBe(configError(configFile(started), WRONG_SHAPE));
    const used = await run(["accounts", "use", "DOT90000001", "--output", "json"], started);
    expect(used.code).toBe(0);
    expect(JSON.parse(readFileSync(configFile(started), "utf8"))).toEqual({ default_account: "DOT90000001" });
  });

  test("[ACCT-006] a wrongly shaped own entry next to another environment is unreadable, and accounts use replaces only that entry", async () => {
    const started = await servers();
    writeFileSync(configFile(started), JSON.stringify({ default_account: null, real_trading: ["ROT1"] }));
    const result = await run(["balance", "--output", "json"], started);
    expect(result.code).toBe(1);
    expect(message(result.stderr)).toBe(configError(configFile(started), WRONG_SHAPE));
    const used = await run(["accounts", "use", "DOT90000001", "--output", "json"], started);
    expect(used.code).toBe(0);
    expect(JSON.parse(readFileSync(configFile(started), "utf8"))).toEqual({ default_account: "DOT90000001", real_trading: ["ROT1"] });
    const after = await run(["accounts", "list", "--output", "json"], started);
    expect(after).toMatchObject({ code: 0, stderr: "" });
    expect((JSON.parse(after.stdout) as { account_id: string; in_use: boolean }[]).find((row) => row.in_use)?.account_id).toBe("DOT90000001");
  });

  test("[ACCT-006] replaces a config.json that is a JSON array", async () => {
    const started = await servers();
    writeFileSync(configFile(started), JSON.stringify([{ default_account: "ROT90000002" }]));
    const result = await run(["accounts", "use", "DOT90000001", "--output", "json"], started);
    expect(result.code).toBe(0);
    expect(JSON.parse(readFileSync(configFile(started), "utf8"))).toEqual({ default_account: "DOT90000001" });
  });

  test("[ACCT-006] accounts use refuses a JSON syntax error", async () => {
    const started = await servers();
    const broken = '{"default_account":"ROT90000002" "real_trading":true}';
    writeFileSync(configFile(started), broken);
    const result = await run(["accounts", "use", "DOT90000001", "--output", "json"], started);
    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    expect(message(result.stderr)).toBe(configError(configFile(started), NOT_JSON));
    expect(readFileSync(configFile(started), "utf8")).toBe(broken);
    expect(started.gateway.requests).toHaveLength(0);
  });
});

describe("deriv accounts reset-demo", () => {
  const resets = (started: AccountServers) => started.requests("POST", "/reset-demo-balance").map(({ path }) => path);
  const resetReply =
    (reply: (response: ServerResponse) => void): RouteHandler =>
    (request, response) =>
      request.method === "POST" && request.path.endsWith("/reset-demo-balance") && (reply(response), true);

  test("[ACCT-007] resets the chosen demo account and prints it", async () => {
    const started = await servers();
    const result = await run(["accounts", "reset-demo", "--output", "json"], started);
    expect(result.code).toBe(0);
    expect(resets(started)).toEqual([`${ACCOUNTS_PATH}/DOT90000001/reset-demo-balance`]);
    const record = JSON.parse(result.stdout) as Record<string, unknown>;
    expect(Object.keys(record).slice(0, 2)).toEqual(["account_id", "account_type"]);
    expect(record).toMatchObject({ account_id: "DOT90000001", account_type: "demo" });
    expect(result.stdout).toContain('"balance": 10000.00');
  });

  test("[ACCT-007] an ID and a different --account is a usage error that sends no request", async () => {
    const started = await servers({ accounts: [demo("DOT90000001"), demo("DOT90000003")] });
    const result = await run(["accounts", "reset-demo", "DOT90000003", "--account", "DOT90000001", "--output", "json"], started);
    expect(result).toMatchObject({ code: 2, stdout: "" });
    expect(message(result.stderr)).toBe("Give the account once: as reset-demo's argument or with --account.");
    expect(started.gateway.requests).toHaveLength(0);
  });

  test("[ACCT-007] an ID and the same --account resets that account", async () => {
    const started = await servers({ accounts: [demo("DOT90000001"), demo("DOT90000003")] });
    const result = await run(["accounts", "reset-demo", "DOT90000003", "--account", "DOT90000003", "--output", "json"], started);
    expect(result.code).toBe(0);
    expect(resets(started)).toEqual([`${ACCOUNTS_PATH}/DOT90000003/reset-demo-balance`]);
  });

  test("[ACCT-007] --account alone resets that account", async () => {
    const started = await servers({ accounts: [demo("DOT90000001"), demo("DOT90000003")] });
    const result = await run(["accounts", "reset-demo", "--account", "DOT90000003", "--output", "json"], started);
    expect(result.code).toBe(0);
    expect(resets(started)).toEqual([`${ACCOUNTS_PATH}/DOT90000003/reset-demo-balance`]);
  });

  test("[ACCT-007] a 204 or an empty or blank 200 reply prints the account record and exits 0", async () => {
    const replies: [string, (response: ServerResponse) => void][] = [
      ["204", (response) => response.writeHead(204).end()],
      ["empty 200", (response) => response.writeHead(200).end()],
      ["blank 200", (response) => json(response, 200, " \n")],
    ];
    for (const [name, reply] of replies) {
      const started = await servers({ route: resetReply(reply) });
      const result = await run(["accounts", "reset-demo", "--output", "json"], started);
      expect(result.code, name).toBe(0);
      expect(JSON.parse(result.stdout), name).toEqual({ account_id: "DOT90000001", account_type: "demo" });
      expect(resets(started), name).toHaveLength(1);
    }
  });

  test("[ACCT-007] a 200 reply that isn't JSON exits 1 as unreadable", async () => {
    const started = await servers({ route: resetReply((response) => json(response, 200, "not json")) });
    const result = await run(["accounts", "reset-demo", "--output", "json"], started);
    expect(result.code).toBe(1);
    expect(message(result.stderr)).toBe(UNREADABLE);
  });

  test("[ACCT-007] an unknown positional ID exits 2 without repeating it", async () => {
    const started = await servers();
    const result = await run(["accounts", "reset-demo", "NOPE123", "--output", "json"], started);
    expect(result.code).toBe(2);
    expect(result.stderr).not.toContain("NOPE123");
    expect(resets(started)).toEqual([]);
  });

  test("[ACCT-007] refuses a real account given as the argument, sending only the list request", async () => {
    const started = await servers();
    const result = await run(["accounts", "reset-demo", "ROT90000002", "--output", "json"], started);
    expect(result.code).toBe(2);
    expect(message(result.stderr)).toBe("`deriv accounts reset-demo` resets demo accounts only; ROT90000002 is a real account.");
    expect(started.gateway.requests.map(({ method, path }) => `${method} ${path}`)).toEqual([`GET ${ACCOUNTS_PATH}`]);
  });

  test("[ACCT-007] refuses a saved real default without sending the reset request", async () => {
    const started = await servers();
    saveDefault(started, "ROT90000002");
    const result = await run(["accounts", "reset-demo", "--output", "json"], started);
    expect(result.code).toBe(2);
    expect(resets(started)).toEqual([]);
  });
});

describe("the REAL banner on account commands", () => {
  const banner = (id: string) => `Using REAL account ${id}: real money.\n`;
  const count = (text: string, part: string) => text.split(part).length - 1;
  const createdReal =
    (id: string): RouteHandler =>
    (request, response) =>
      request.method === "POST" &&
      request.path === ACCOUNTS_PATH &&
      (json(response, 201, { data: [{ account_id: id, account_type: "real", status: "active", currency: "USD" }] }), true);

  test("[ACCT-008] accounts use and accounts list --account print it once for a real account in a terminal", async () => {
    const started = await servers();
    for (const argv of [
      ["accounts", "use", "ROT90000002"],
      ["accounts", "list", "--account", "ROT90000002"],
    ]) {
      const result = await run([...argv, "--output", "json"], started, TERMINAL);
      expect(result.code, argv.join(" ")).toBe(0);
      expect(count(result.stderr, banner("ROT90000002")), argv.join(" ")).toBe(1);
    }
  });

  test("[ACCT-008] accounts list prints it once for a saved real default in a terminal, and none in a script", async () => {
    const started = await servers();
    saveDefault(started, "ROT90000002");
    const terminal = await run(["accounts", "list", "--output", "json"], started, TERMINAL);
    expect(terminal.code).toBe(0);
    expect(terminal.stderr).toBe(banner("ROT90000002"));
    const script = await run(["accounts", "list", "--output", "json"], started);
    expect(script).toMatchObject({ code: 0, stderr: "" });
  });

  test("[ACCT-008] accounts create --type real prints it once naming the new account in a terminal", async () => {
    const started = await servers({ route: createdReal("ROT90000005") });
    const result = await run(["accounts", "create", "--type", "real", "--output", "json"], started, TERMINAL);
    expect(result.code).toBe(0);
    expect(result.stderr).toBe(banner("ROT90000005"));
  });

  test("[ACCT-008] no banner with stderr not a terminal", async () => {
    const started = await servers({ route: createdReal("ROT90000005") });
    for (const argv of [
      ["accounts", "use", "ROT90000002"],
      ["accounts", "list", "--account", "ROT90000002"],
      ["accounts", "create", "--type", "real"],
    ]) {
      const result = await run([...argv, "--output", "json"], started);
      expect(result, argv.join(" ")).toMatchObject({ code: 0, stderr: "" });
    }
  });

  test("[ACCT-008] no banner for a demo account in a terminal", async () => {
    const started = await servers();
    for (const argv of [
      ["accounts", "use", "DOT90000001"],
      ["accounts", "list", "--account", "DOT90000001"],
      ["accounts", "list"],
      ["accounts", "create", "--type", "demo"],
      ["accounts", "reset-demo"],
    ]) {
      const result = await run([...argv, "--output", "json"], started, TERMINAL);
      expect(result, argv.join(" ")).toMatchObject({ code: 0, stderr: "" });
    }
  });
});

describe("token refresh in account commands", () => {
  const iso = (offsetMs: number) => new Date(TEST_NOW + offsetMs).toISOString();
  const ROTATED = { access_token: "at-2", expires_in: 3600, refresh_token: "rt-2", token_type: "Bearer" };
  const entry = (extra: object = {}) => ({
    accessToken: "at-1",
    expiresAt: iso(-1000),
    refreshToken: "rt-1",
    refreshExpiresAt: iso(86_400_000),
    scopes: ["trade", "account_manage", "offline_access"],
    environment: "staging",
    ...extra,
  });
  const authServers: HttpStub[] = [];

  afterEach(async () => {
    for (const stub of authServers.splice(0)) await stub.close();
  });

  async function refreshing(stored: object = entry(), options: AccountServerOptions = {}) {
    const authServer = await startHttpStub((request, response) =>
      request.path === "/oauth2/token" ? json(response, 200, ROTATED) : json(response, 404, {}),
    );
    authServers.push(authServer);
    const keychain = memoryKeychain({ staging: JSON.stringify(stored) });
    const started = await servers({ ...options, auth: { keychain, authBaseUrl: authServer.url, issuer: authServer.url } });
    const tokenRequests = () => authServer.requests.filter((request) => request.path === "/oauth2/token");
    return { started, keychain, authServer, tokenRequests };
  }

  const bearers = (started: AccountServers) =>
    started.gateway.requests.map((request) => `${request.method} ${request.path.split("/").at(-1)} ${request.headers.authorization}`);

  test("[AUTH-030] one refresh carries from the account list to the one-time URL request and the rest of the command", async () => {
    const { started, keychain, tokenRequests } = await refreshing();
    const result = await run(["balance", "--output", "json"], started);
    expect(result.code).toBe(0);
    expect(tokenRequests()).toHaveLength(1);
    expect(bearers(started)).toEqual(["GET accounts Bearer at-2", "POST otp Bearer at-2"]);
    expect(JSON.parse(keychain.entries.get("staging") ?? "")).toMatchObject({ accessToken: "at-2", refreshToken: "rt-2" });
  });

  test("[AUTH-030] a 401 on the account list refreshes once and every later request uses the new token", async () => {
    const route: RouteHandler = (request, response) => (request.headers.authorization === "Bearer at-1" ? (json(response, 401, {}), true) : false);
    const { started, tokenRequests } = await refreshing(entry({ expiresAt: iso(3_600_000) }), { route });
    const result = await run(["balance", "--output", "json"], started);
    expect(result.code).toBe(0);
    expect(tokenRequests()).toHaveLength(1);
    expect(bearers(started)).toEqual(["GET accounts Bearer at-1", "GET accounts Bearer at-2", "POST otp Bearer at-2"]);
  });

  test("[AUTH-030] accounts create and reset-demo refresh before their gateway request", async () => {
    for (const argv of [
      ["accounts", "create", "--type", "demo"],
      ["accounts", "reset-demo"],
    ]) {
      const { started, tokenRequests } = await refreshing();
      const result = await run([...argv, "--output", "json"], started);
      expect(result.code, argv.join(" ")).toBe(0);
      expect(tokenRequests(), argv.join(" ")).toHaveLength(1);
      expect(
        bearers(started).every((line) => line.endsWith("Bearer at-2")),
        argv.join(" "),
      ).toBe(true);
    }
  });

  test("[AUTH-030] deriv api rest refreshes an expired access token and sends the new one", async () => {
    const { started, tokenRequests } = await refreshing();
    const result = await cli(["api", "rest", "GET", ACCOUNTS_PATH, "--output", "json"], "ws://127.0.0.1:1", {
      ...started.options,
      auth: { ...started.options.auth },
    });
    expect(result.code).toBe(0);
    expect(tokenRequests()).toHaveLength(1);
    expect(bearers(started)).toEqual(["GET accounts Bearer at-2"]);
  });

  test("[CRED-004] deriv api rest refuses a reply that echoes an old or rotated token", async () => {
    for (const secret of ["at-1", "rt-1", "at-2", "rt-2"]) {
      const body = JSON.stringify({ data: [{ account_id: "DOT90000001", note: secret }] });
      const { started } = await refreshing(entry(), {
        route: (request, response) => (request.path === ACCOUNTS_PATH ? (json(response, 200, body), true) : false),
      });
      const result = await cli(["api", "rest", "GET", ACCOUNTS_PATH, "--output", "json"], "ws://127.0.0.1:1", { ...started.options });
      expect(result.code, secret).toBe(1);
      expect(result.stdout, secret).toBe("");
      expect(result.stderr, secret).not.toContain(secret);
    }
  });

  test("[CRED-004] account commands never show an old or rotated token, even when the gateway echoes one", async () => {
    for (const secret of ["at-1", "rt-1", "at-2", "rt-2"]) {
      for (const format of ["table", "json", "ndjson"]) {
        const { started } = await refreshing(entry(), {
          route: (request, response) =>
            request.method === "POST" && request.path === ACCOUNTS_PATH
              ? (json(response, 500, { error: { code: "X", message: `failed for ${secret}` } }), true)
              : false,
        });
        const result = await run(["accounts", "create", "--type", "demo", "--output", format], started);
        expect(result.code, `${secret} ${format}`).toBe(1);
        expect(result.stdout + result.stderr, `${secret} ${format}`).not.toMatch(/at-1|rt-1|at-2|rt-2/);
      }
    }
  });

  test("[AUTH-031] a refused refresh exits 3 and sends nothing to the gateway", async () => {
    const authServer = await startHttpStub((_request, response) => json(response, 400, { error: "invalid_grant" }));
    authServers.push(authServer);
    const started = await servers({
      auth: { keychain: memoryKeychain({ staging: JSON.stringify(entry()) }), authBaseUrl: authServer.url, issuer: authServer.url },
    });
    const result = await run(["accounts", "list", "--output", "json"], started);
    expect(result.code).toBe(3);
    expect(message(result.stderr)).toBe("Your sign-in isn't valid or has expired. Run `deriv auth login`.");
    expect(started.gateway.requests).toEqual([]);
  });
});

describe("secrets in account replies", () => {
  const tokenLeaks = [...LEAKS.slice(0, 2), ...LEAKS.filter((leak) => leak.text("").includes("\\u"))];
  const account = (group: string) => ({
    account_id: "DOT90000001",
    account_type: "demo",
    status: "active",
    currency: "USD",
    group,
    balance: 10000.0,
  });
  const CREATED_NOTE =
    "The account was created, but the Deriv API's reply holds a secret, so the CLI won't print it. Run `deriv accounts list` to see it.\n";
  const RESET_NOTE =
    "The demo balance was reset, but the Deriv API's reply holds a secret, so the CLI won't print it. Run `deriv balance` to see it.\n";
  const COMMANDS = [
    {
      argv: ["accounts", "list"],
      route:
        (group: string): RouteHandler =>
        (request, response) =>
          request.method === "GET" && (json(response, 200, JSON.stringify({ data: [account(group)] })), true),
    },
    {
      argv: ["accounts", "create", "--type", "demo"],
      note: CREATED_NOTE,
      route:
        (group: string): RouteHandler =>
        (request, response) =>
          request.method === "POST" && (json(response, 201, JSON.stringify({ data: [account(group)] })), true),
    },
    {
      argv: ["accounts", "reset-demo"],
      note: RESET_NOTE,
      route:
        (group: string): RouteHandler =>
        (request, response) =>
          request.method === "POST" &&
          request.path.endsWith("/reset-demo-balance") &&
          (json(response, 200, JSON.stringify({ data: { balance: 10000.0, currency: "USD", group } })), true),
    },
  ];

  test.each(COMMANDS.flatMap((command) => tokenLeaks.map((leak) => [command.argv.join(" "), leak.label, command, leak] as const)))(
    "[CRED-006] [ASES-005] %s prints nothing when a record holds %s in any format",
    async (_name, _label, command, leak) => {
      for (const format of FORMATS) {
        const started = await startAccountServers({ route: command.route(leak.text("")) });
        const result = await cli([...command.argv, "--output", format], started.ws.url, started.options);
        expect(result.stdout, format).toBe("");
        expect(result.stderr, format).not.toContain(leak.text(""));
        if (command.note === undefined) {
          expect(result.code, format).toBe(1);
          expect(result.stderr, format).toContain(HOLDS_SECRET);
        } else {
          expect(result.code, format).toBe(0);
          expect(result.stderr, format).toContain(command.note);
          expect(result.stderr, format).not.toContain(HOLDS_SECRET);
        }
        await closeAccountServers();
      }
    },
  );

  test("[CRED-006] accounts create --type real exits 0 with the note when the new account's ID holds the token", async () => {
    const realAccount = { ...account("row"), account_id: STORED_TOKEN, account_type: "real" };
    for (const format of FORMATS) {
      const started = await startAccountServers({
        route: (request, response) => request.method === "POST" && (json(response, 201, JSON.stringify({ data: [realAccount] })), true),
      });
      const result = await run(["accounts", "create", "--type", "real", "--output", format], started, TERMINAL);
      expect(result.code, format).toBe(0);
      expect(result.stdout, format).toBe("");
      expect(result.stderr, format).toContain(CREATED_NOTE);
      expect(result.stderr, format).not.toContain(HOLDS_SECRET);
      expect(result.stderr, format).not.toContain(STORED_TOKEN);
      await closeAccountServers();
    }
  });

  test("[CRED-006] [ASES-005] accounts create --type real prints no banner when another field of the reply holds the token", async () => {
    const realAccount = { ...account("row"), account_id: "ROT90000005", account_type: "real", currency: STORED_TOKEN };
    for (const format of FORMATS) {
      const started = await startAccountServers({
        route: (request, response) => request.method === "POST" && (json(response, 201, JSON.stringify({ data: [realAccount] })), true),
      });
      const result = await run(["accounts", "create", "--type", "real", "--output", format], started, TERMINAL);
      expect(result.code, format).toBe(0);
      expect(result.stdout, format).toBe("");
      expect(result.stderr, format).toBe(CREATED_NOTE);
      await closeAccountServers();
    }
  });

  test("[CRED-006] [ACEX-001] accounts create exits 0 with the existing-account secret note when a 200 single-record reply holds a secret", async () => {
    const EXISTING_DEMO_SECRET_NOTE =
      "You already have a demo account, but the Deriv API's reply holds a secret, so the CLI won't print it. Run `deriv accounts list` to see it.\n";
    const EXISTING_REAL_SECRET_NOTE =
      "You already have a real account, but the Deriv API's reply holds a secret, so the CLI won't print it. Run `deriv accounts list` to see it.\n";
    const cases = [
      {
        type: "demo",
        record: { ...account("row"), account_id: STORED_TOKEN },
        note: EXISTING_DEMO_SECRET_NOTE,
        terminal: undefined,
      },
      {
        type: "real",
        record: { ...account("row"), account_id: "ROT90000005", account_type: "real", currency: STORED_TOKEN },
        note: EXISTING_REAL_SECRET_NOTE,
        terminal: TERMINAL,
      },
    ] as const;
    for (const { type, record, note, terminal } of cases) {
      for (const format of FORMATS) {
        const started = await startAccountServers({
          route: (request, response) => request.method === "POST" && (json(response, 200, JSON.stringify({ data: record })), true),
        });
        const result = await run(["accounts", "create", "--type", type, "--output", format], started, terminal);
        const label = `${type} ${format}`;
        expect(result.code, label).toBe(0);
        expect(result.stdout, label).toBe("");
        expect(result.stderr, label).toBe(note);
        expect(result.stderr, label).not.toContain("Using REAL account");
        expect(result.stderr, label).not.toContain(CREATED_NOTE);
        expect(result.stderr, label).not.toContain(HOLDS_SECRET);
        expect(result.stderr, label).not.toContain(STORED_TOKEN);
        await closeAccountServers();
      }
    }
  });

  test.each(COMMANDS)("[CRED-006] [ASES-005] $argv prints a record with a stray percent sign, digits or backslash unchanged", async (command) => {
    for (const clean of CLEAN_TEXTS) {
      for (const format of FORMATS) {
        const started = await startAccountServers({ route: command.route(clean) });
        const result = await cli([...command.argv, "--output", format], started.ws.url, started.options);
        expect(result.code, `${format} ${clean}`).toBe(0);
        expect(result.stdout, `${format} ${clean}`).toContain(asPrinted(clean, format));
        await closeAccountServers();
      }
    }
  });

  test.each(tokenLeaks.map((leak) => [leak.label, leak] as const))(
    "[ASES-005] an API error from the gateway whose code is %s exits 1 with the secret message",
    async (_label, leak) => {
      for (const format of FORMATS) {
        const started = await startAccountServers({
          route: (request, response) =>
            request.method === "GET" && (json(response, 400, { errors: [{ code: leak.text(""), message: "bad" }] }), true),
        });
        const result = await cli(["accounts", "list", "--output", format], started.ws.url, started.options);
        expect(result.code, format).toBe(1);
        expect(result.stdout, format).toBe("");
        expect(result.stderr, format).toContain(HOLDS_SECRET);
        expect(result.stderr, format).not.toContain(leak.text(""));
        await closeAccountServers();
      }
    },
  );

  test("[ASES-005] a clean code stays on a gateway error whose message holds the token", async () => {
    const started = await startAccountServers({
      route: (request, response) =>
        request.method === "GET" && (json(response, 400, { errors: [{ code: "InvalidToken", message: `bad ${STORED_TOKEN}` }] }), true),
    });
    const result = await cli(["accounts", "list", "--output", "json"], started.ws.url, started.options);
    expect(result.code).toBe(1);
    expect(JSON.parse(result.stderr).error).toMatchObject({
      code: "api_error",
      apiCode: "InvalidToken",
      message: "The Deriv API returned an error.",
    });
  });
});

describe("styled account output", () => {
  const STYLING = { isTTY: true, styling: { env: { NO_COLOR: "1" } } };
  const ESC = String.fromCharCode(27);

  test("[CLS-003] accounts create draws a bordered record with a [DEMO] label in a terminal and plain output when piped", async () => {
    const terminal = await run(["accounts", "create", "--type", "demo"], await servers(), STYLING);
    expect(terminal.code).toBe(0);
    expect(terminal.stdout.split("\n")[0]).toMatch(/^╭─+┬─+╮$/);
    expect(terminal.stdout).toContain("[DEMO] DOT90000003");
    const piped = await run(["accounts", "create", "--type", "demo", "--output", "table"], await servers());
    expect(piped.code).toBe(0);
    expect(piped.stdout).not.toMatch(/[╭╮╰╯│├┤┬┴┼─]/);
    expect(piped.stdout).not.toContain("[DEMO]");
    expect(piped.stdout).toContain("DOT90000003");
  });

  test("[CLS-009] accounts use writes its success line green in a terminal and plain when piped", async () => {
    const started = await servers({ accounts: [demo("DOT90000001")] });
    const colored = await run(["accounts", "use", "DOT90000001"], started, { isTTY: true, styling: { env: {} } });
    expect(colored.code).toBe(0);
    expect(colored.stdout).toBe(`${ESC}[32m✓ Commands now use account DOT90000001 (demo) by default.${ESC}[39m\n`);
    const piped = await run(["accounts", "use", "DOT90000001", "--output", "table"], started);
    expect(piped.stdout).toBe("✓ Commands now use account DOT90000001 (demo) by default.\n");
  });

  test("[CLS-007] accounts list labels a demo account and marks the account in use in a terminal", async () => {
    const started = await servers({ accounts: [demo("DOT90000001"), real("ROT90000002")] });
    const result = await run(["accounts", "list"], started, STYLING);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("[DEMO] DOT90000001");
    expect(result.stdout).toContain("│ ROT90000002 ");
  });
});
