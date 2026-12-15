import { existsSync, mkdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { cli, type CliOptions } from "./support/cli.js";
import {
  closeAccountServers,
  STORED_TOKEN,
  startAccountServers,
  writeConfig,
  type AccountServerOptions,
  type AccountServers,
} from "./support/accounts.js";
import { json } from "./support/http-stub.js";
import { asPrinted, CLEAN_TEXTS, HOLDS_SECRET } from "./support/leaks.js";
import { memoryKeychain } from "./support/keychain.js";

afterEach(closeAccountServers);

const SIGN_IN = "Sign in with `deriv auth login` to see the settings for each real account.\n";
const HINT_EDIT = 'To change a setting, edit this file and set the key, for example "max_stake": 1000.00.\n';
const HINT_CREATE = 'To change a setting, create this file with the key, for example {"max_stake": 1000.00}.\n';
const SEE_README = "See https://github.com/deriv-com/deriv-trading-cli#real-money-trading.\n";
const FORMATS = ["table", "json", "ndjson"];
const ACCOUNTS = [
  { account_id: "DOT90000001", account_type: "demo", status: "active", currency: "USD" },
  { account_id: "ROT90000002", account_type: "real", status: "active", currency: "USD" },
  { account_id: "ROT90000007", account_type: "real", status: "active", currency: "USD" },
  { account_id: "ROT90000008", account_type: "real", status: "disabled", currency: "USD" },
];

interface Setting {
  key: string;
  value: unknown;
  source: string;
  problem: string | null;
}

interface ConfigRecord {
  path: string;
  file_exists: boolean;
  settings: Setting[];
  accounts: Record<string, unknown>[] | null;
}

function run(argv: string[], started: AccountServers, extra: CliOptions = {}) {
  return cli(["config", ...argv], started.ws.url, { ...started.options, ...extra, auth: { ...started.options.auth, ...extra.auth } });
}

/** Servers with no stored token, so `deriv config list` runs signed out. */
function signedOut(options: AccountServerOptions = {}) {
  return startAccountServers({ ...options, auth: { keychain: memoryKeychain(), ...options.auth } });
}

const setting = (record: ConfigRecord, key: string) => record.settings.find((item) => item.key === key);
const configFile = (started: AccountServers) => join(started.configDir, "config.staging.json");

describe("deriv config", () => {
  test("[CFG-001] Help lists the subcommands", async () => {
    const result = await cli(["config", "--help", "--output", "json"], "ws://127.0.0.1:1");
    expect(result.code).toBe(0);
    const names = (JSON.parse(result.stdout) as { commands: { name: string }[] }).commands.map((command) => command.name.split(" ")[0]);
    expect(names.slice(0, 2)).toEqual(["list", "get"]);
    expect(names).not.toContain("set");
  });

  test("[CFG-001] root help lists config after trade", async () => {
    const result = await cli(["--help", "--output", "json"], "ws://127.0.0.1:1");
    const names = (JSON.parse(result.stdout) as { commands: { name: string }[] }).commands.map((command) => command.name.split(" ")[0]);
    expect(names.indexOf("config")).toBe(names.indexOf("trade") + 1);
  });

  test("[CFG-001] The file is never changed", async () => {
    const started = await startAccountServers({ accounts: ACCOUNTS });
    const path = writeConfig(started, { default_account: "ROT90000002", real_trading: true });
    const before = { bytes: readFileSync(path), mtimeMs: statSync(path).mtimeMs };
    for (const format of FORMATS) {
      expect((await run(["list", "--output", format], started)).code, format).toBe(0);
      expect((await run(["get", "max_stake", "--output", format], started)).code, format).toBe(0);
    }
    expect(readFileSync(path).equals(before.bytes)).toBe(true);
    expect(statSync(path).mtimeMs).toBe(before.mtimeMs);
  });

  test("[CFG-001] No file is created", async () => {
    const started = await startAccountServers({ accounts: ACCOUNTS });
    expect((await run(["list", "--output", "json"], started)).code).toBe(0);
    expect((await run(["get", "real_trading", "--output", "json"], started)).code).toBe(0);
    expect(existsSync(configFile(started))).toBe(false);
  });

  test("[CFG-001] Extra argument", async () => {
    const started = await startAccountServers();
    for (const argv of [
      ["list", "extra"],
      ["get", "max_stake", "extra"],
    ]) {
      const result = await run([...argv, "--output", "json"], started);
      expect(result.code, argv.join(" ")).toBe(2);
      expect((JSON.parse(result.stderr) as { error: { message: string } }).error.message).toBe("Too many arguments.");
    }
    expect(started.gateway.requests).toHaveLength(0);
  });
});

describe("deriv config list", () => {
  test("[CFG-002] No file, signed out", async () => {
    const started = await signedOut();
    const result = await run(["list", "--output", "json"], started);
    expect(result.code).toBe(0);
    const record = JSON.parse(result.stdout) as ConfigRecord;
    expect(record).toEqual({
      path: configFile(started),
      file_exists: false,
      settings: [
        { key: "default_account", value: null, source: "default", problem: null },
        { key: "real_trading", value: false, source: "default", problem: null },
        { key: "allow_real_with_yes", value: true, source: "default", problem: null },
        { key: "max_stake", value: 500, source: "default", problem: null },
      ],
      accounts: null,
    });
    expect(result.stdout).toContain('"value": 500.00');
    expect(result.stderr).toBe(SIGN_IN);
    expect(started.gateway.requests).toHaveLength(0);
    expect(started.ws.requests).toHaveLength(0);
  });

  test("[CFG-002] Values from the file", async () => {
    const started = await signedOut();
    writeConfig(started, { default_account: "ROT90000002", real_trading: ["ROT90000002"], max_stake: "1000.00" });
    const result = await run(["list", "--output", "json"], started);
    expect(result.code).toBe(0);
    const record = JSON.parse(result.stdout) as ConfigRecord;
    expect(record.file_exists).toBe(true);
    expect(record.settings).toEqual([
      { key: "default_account", value: "ROT90000002", source: "file", problem: null },
      { key: "real_trading", value: ["ROT90000002"], source: "file", problem: null },
      { key: "allow_real_with_yes", value: true, source: "default", problem: null },
      { key: "max_stake", value: 1000, source: "file", problem: null },
    ]);
    expect(result.stdout).toContain('"value": 1000.00');
  });

  test("[CFG-002] No stake limit", async () => {
    const started = await signedOut();
    writeConfig(started, { max_stake: false });
    const record = JSON.parse((await run(["list", "--output", "json"], started)).stdout) as ConfigRecord;
    expect(setting(record, "max_stake")).toEqual({ key: "max_stake", value: false, source: "file", problem: null });
  });

  test("[CFG-002] Table output", async () => {
    const started = await signedOut();
    writeConfig(started, { default_account: "ROT90000002", real_trading: ["ROT90000002"], max_stake: "1000.00" });
    const result = await run(["list", "--output", "table"], started);
    expect(result.code).toBe(0);
    const lines = result.stdout.trimEnd().split("\n");
    expect(lines[0]).toMatch(/^key\s+value\s+source\s+problem$/);
    expect(lines.find((line) => line.startsWith("max_stake"))).toMatch(/^max_stake\s+1000\.00\s+file$/);
    expect(lines.at(-1)).toBe(`Settings file: ${configFile(started)}`);
  });

  test("[CFG-002] Table output with no file", async () => {
    const started = await signedOut();
    const result = await run(["list", "--output", "table"], started);
    expect(result.code).toBe(0);
    expect(result.stdout.trimEnd().split("\n").at(-1)).toBe(`Settings file: ${configFile(started)} (not created yet)`);
  });

  test("[CFG-002] Table hint when the file exists", async () => {
    const started = await signedOut();
    writeConfig(started, { max_stake: "1000.00" });
    const result = await run(["list", "--output", "table"], started);
    expect(result.code).toBe(0);
    expect(result.stderr).toBe(`${SIGN_IN}${HINT_EDIT}${SEE_README}`);
    expect(result.stdout.trimEnd().split("\n").at(-1)).toBe(`Settings file: ${configFile(started)}`);
    expect(result.stdout).not.toContain("To change a setting");
  });

  test("[CFG-002] Table hint when there is no file", async () => {
    const started = await startAccountServers({ accounts: ACCOUNTS });
    const result = await run(["list", "--output", "table"], started);
    expect(result.code).toBe(0);
    expect(result.stderr).toBe(`${HINT_CREATE}${SEE_README}`);
    expect(result.stdout).not.toContain("To change a setting");
    expect(existsSync(configFile(started))).toBe(false);
  });

  test("[CFG-002] No hint in json or ndjson", async () => {
    const started = await startAccountServers({ accounts: ACCOUNTS });
    for (const exists of [false, true]) {
      if (exists) writeConfig(started, { real_trading: true });
      for (const format of ["json", "ndjson"]) {
        const result = await run(["list", "--output", format], started);
        expect(result.code, format).toBe(0);
        expect(result.stderr, `${format} ${exists}`).toBe("");
        expect(result.stdout, format).not.toContain("To change a setting");
      }
    }
  });

  test("[CFG-002] NDJSON is one line", async () => {
    const started = await startAccountServers({ accounts: ACCOUNTS });
    writeConfig(started, { real_trading: true, max_stake: "50.00" });
    const ndjson = await run(["list", "--output", "ndjson"], started);
    const asJson = await run(["list", "--output", "json"], started);
    expect(ndjson.code).toBe(0);
    expect(ndjson.stdout.endsWith("\n")).toBe(true);
    expect(ndjson.stdout.trimEnd().split("\n")).toHaveLength(1);
    expect(JSON.parse(ndjson.stdout)).toEqual(JSON.parse(asJson.stdout));
  });

  test("[CFG-002] Staging file", async () => {
    const started = await startAccountServers({ accounts: ACCOUNTS });
    const record = JSON.parse((await run(["list", "--output", "json"], started)).stdout) as ConfigRecord;
    expect(record.path.endsWith("config.staging.json")).toBe(true);
    expect(JSON.stringify({ ...record, path: "" })).not.toMatch(/staging|production/);
  });

  test("[CFG-003] Two real accounts and a demo account", async () => {
    const started = await startAccountServers({ accounts: ACCOUNTS });
    writeConfig(started, { real_trading: ["ROT90000002"] });
    const result = await run(["list", "--output", "json"], started);
    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
    const record = JSON.parse(result.stdout) as ConfigRecord;
    expect(record.accounts).toEqual([
      { account_id: "ROT90000002", currency: "USD", real_trading: true, allow_real_with_yes: true, max_stake: 500 },
      { account_id: "ROT90000007", currency: "USD", real_trading: false, allow_real_with_yes: true, max_stake: 500 },
    ]);
    expect(result.stdout).toContain('"max_stake": 500.00');
    expect(started.otpRequests()).toHaveLength(0);
  });

  test("[CFG-003] no active real account gives an empty list", async () => {
    const started = await startAccountServers({ accounts: [ACCOUNTS[0] ?? {}] });
    const record = JSON.parse((await run(["list", "--output", "json"], started)).stdout) as ConfigRecord;
    expect(record.accounts).toEqual([]);
  });

  test("[CFG-003] Accounts table", async () => {
    const started = await startAccountServers({ accounts: ACCOUNTS });
    writeConfig(started, { real_trading: ["ROT90000002"] });
    const result = await run(["list", "--output", "table"], started, { auth: { terminal: { stdin: true, stderr: true } } });
    expect(result.code).toBe(0);
    const lines = result.stdout.split("\n");
    expect(lines.find((line) => line.startsWith("account_id"))).toMatch(/^account_id\s+currency\s+real_trading\s+allow_real_with_yes\s+max_stake$/);
    expect(lines.find((line) => line.startsWith("ROT90000002"))?.replace(/\s{2,}/g, "  ")).toBe("ROT90000002  USD  true  true  500.00 USD (default)");
    expect(lines.some((line) => line.startsWith("DOT90000001"))).toBe(false);
    expect(result.stderr).not.toContain("REAL");
  });

  test("[CFG-003] Limit set in the file", async () => {
    const started = await startAccountServers({ accounts: ACCOUNTS });
    writeConfig(started, { max_stake: "1000.00" });
    const lines = (await run(["list", "--output", "table"], started)).stdout.split("\n");
    for (const id of ["ROT90000002", "ROT90000007"]) {
      expect(
        lines.find((line) => line.startsWith(id)),
        id,
      ).toMatch(/\s1000\.00 USD$/);
    }
  });

  test("[CFG-003] No limit in the accounts table", async () => {
    const started = await startAccountServers({ accounts: ACCOUNTS });
    writeConfig(started, { max_stake: false });
    const lines = (await run(["list", "--output", "table"], started)).stdout.split("\n");
    expect(lines.find((line) => line.startsWith("ROT90000002"))).toMatch(/\snone$/);
    const record = JSON.parse((await run(["list", "--output", "json"], started)).stdout) as ConfigRecord;
    expect(record.accounts?.map((account) => account.max_stake)).toEqual([false, false]);
  });

  test("[CFG-003] Token rejected", async () => {
    const started = await startAccountServers({ route: (_request, response) => (json(response, 401, {}), true) });
    const result = await run(["list", "--output", "json"], started);
    expect(result.code).toBe(3);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("deriv auth login");
  });

  test("[CFG-004] real_trading as text", async () => {
    const started = await signedOut();
    writeConfig(started, { real_trading: "true" });
    const record = JSON.parse((await run(["list", "--output", "json"], started)).stdout) as ConfigRecord;
    const realTrading = setting(record, "real_trading");
    expect(realTrading).toMatchObject({ value: false, source: "file" });
    expect(realTrading?.problem).toContain('Use true or a list of account IDs; "true" in quotes is text');
  });

  test("[CFG-004] Invalid max_stake", async () => {
    const started = await startAccountServers({ accounts: ACCOUNTS });
    writeConfig(started, { max_stake: "-1" });
    const record = JSON.parse((await run(["list", "--output", "json"], started)).stdout) as ConfigRecord;
    const maxStake = setting(record, "max_stake");
    expect(maxStake).toMatchObject({ value: null, source: "file" });
    expect(maxStake?.problem).toContain('Write an amount such as 1000.00 or "1000.00"');
    expect(maxStake?.problem).toContain("every real-account buy, auto start and auto resume is refused");
    expect(record.accounts?.map((account) => account.max_stake)).toEqual([null, null]);
    const lines = (await run(["list", "--output", "table"], started)).stdout.split("\n");
    expect(lines.find((line) => line.startsWith("ROT90000002"))).toMatch(/\sinvalid$/);
    expect(lines.find((line) => line.startsWith("max_stake"))).toContain("Write an amount");
  });

  test("[CFG-004] max_stake as text false", async () => {
    const started = await signedOut();
    writeConfig(started, { max_stake: "false" });
    const record = JSON.parse((await run(["list", "--output", "json"], started)).stdout) as ConfigRecord;
    const problem = setting(record, "max_stake")?.problem ?? "";
    expect(problem).toMatch(/^Write false without quotes/);
    expect(problem.endsWith("so every real-account buy, auto start and auto resume is refused until you fix it.")).toBe(true);
  });

  test("[CFG-004] A valid off value", async () => {
    const started = await signedOut();
    writeConfig(started, { allow_real_with_yes: [] });
    const record = JSON.parse((await run(["list", "--output", "json"], started)).stdout) as ConfigRecord;
    expect(setting(record, "allow_real_with_yes")).toEqual({ key: "allow_real_with_yes", value: false, source: "file", problem: null });
  });

  test("[CFG-004] allow_real_with_yes as an invalid value is off and shows the problem", async () => {
    const started = await startAccountServers({ accounts: ACCOUNTS });
    writeConfig(started, { allow_real_with_yes: "yes" });
    const record = JSON.parse((await run(["list", "--output", "json"], started)).stdout) as ConfigRecord;
    const allow = setting(record, "allow_real_with_yes");
    expect(allow).toMatchObject({ value: false, source: "file" });
    expect(allow?.problem).toBe(
      'Use true or a list of account IDs in quotes, such as ["ROT90000002"]; any other value means allow_real_with_yes is off.',
    );
    expect(record.accounts?.map((account) => account.allow_real_with_yes)).toEqual([false, false]);
  });

  const unknownId = (id: string) => `"${id}" isn't one of your real accounts. Run \`deriv accounts list\` to see them.`;

  test("[CFG-004] An account ID that isn't one of your real accounts", async () => {
    const started = await startAccountServers({ accounts: ACCOUNTS });
    writeConfig(started, { real_trading: ["<real ID>"], allow_real_with_yes: ["ROT90000003"] });
    const record = JSON.parse((await run(["list", "--output", "json"], started)).stdout) as ConfigRecord;
    expect(setting(record, "real_trading")).toEqual({ key: "real_trading", value: ["<real ID>"], source: "file", problem: unknownId("<real ID>") });
    expect(setting(record, "allow_real_with_yes")?.problem).toBe(unknownId("ROT90000003"));
    const lines = (await run(["list", "--output", "table"], started)).stdout.split("\n");
    expect(lines.find((line) => line.startsWith("real_trading"))).toContain(unknownId("<real ID>"));
  });

  test("[CFG-004] A known and an unknown account ID, with a demo and an inactive one", async () => {
    const started = await startAccountServers({ accounts: ACCOUNTS });
    writeConfig(started, { real_trading: ["ROT90000002", "ROT9000002", "DOT90000001", "ROT90000008"] });
    const record = JSON.parse((await run(["list", "--output", "json"], started)).stdout) as ConfigRecord;
    expect(setting(record, "real_trading")?.problem).toBe([unknownId("ROT9000002"), unknownId("DOT90000001")].join(" "));
    expect(setting(record, "real_trading")?.value).toEqual(["ROT90000002", "ROT9000002", "DOT90000001", "ROT90000008"]);
    expect(record.accounts?.find((account) => account.account_id === "ROT90000002")?.real_trading).toBe(true);
  });

  test("[CFG-004] true, false and an empty list have no unknown-ID problem", async () => {
    const started = await startAccountServers({ accounts: ACCOUNTS });
    for (const value of [true, false, []]) {
      writeConfig(started, { real_trading: value, allow_real_with_yes: value });
      const record = JSON.parse((await run(["list", "--output", "json"], started)).stdout) as ConfigRecord;
      expect(setting(record, "real_trading")?.problem, JSON.stringify(value)).toBeNull();
      expect(setting(record, "allow_real_with_yes")?.problem, JSON.stringify(value)).toBeNull();
    }
  });

  test("[CFG-004] Signed out, account IDs aren't checked", async () => {
    const started = await signedOut();
    writeConfig(started, { real_trading: ["<real ID>"], allow_real_with_yes: ["ROT90000003"] });
    const record = JSON.parse((await run(["list", "--output", "json"], started)).stdout) as ConfigRecord;
    expect(setting(record, "real_trading")?.problem).toBeNull();
    expect(setting(record, "allow_real_with_yes")?.problem).toBeNull();
    expect(started.gateway.requests).toHaveLength(0);
  });
});

describe("deriv config get", () => {
  test("[CFG-005] Default stake limit", async () => {
    const started = await startAccountServers({ accounts: ACCOUNTS });
    const result = await run(["get", "max_stake", "--output", "json"], started);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ key: "max_stake", value: 500, source: "default", problem: null, path: configFile(started) });
    expect(result.stdout).toContain('"value": 500.00');
    expect(started.gateway.requests).toHaveLength(0);
    expect(started.ws.requests).toHaveLength(0);
  });

  test("[CFG-005] A per-account list", async () => {
    const started = await signedOut();
    writeConfig(started, { allow_real_with_yes: ["ROT90000007"] });
    const result = await run(["get", "allow_real_with_yes", "--output", "json"], started);
    expect(JSON.parse(result.stdout)).toMatchObject({ value: ["ROT90000007"], source: "file" });
    expect(result.stderr).toBe("");
  });

  test("[CFG-005] Unknown key", async () => {
    const started = await signedOut();
    const result = await run(["get", "nosuchkey", "--output", "json"], started);
    expect(result.code).toBe(2);
    const { message } = (JSON.parse(result.stderr) as { error: { message: string } }).error;
    for (const key of ["default_account", "real_trading", "allow_real_with_yes", "max_stake", "path"]) expect(message, key).toContain(key);
    expect(result.stderr).not.toContain("nosuchkey");
  });

  test("[CFG-005] path in a table prints only the path", async () => {
    const started = await signedOut();
    for (const exists of [false, true]) {
      if (exists) writeConfig(started, { real_trading: true });
      const result = await run(["get", "path", "--output", "table"], started);
      expect(result.code, String(exists)).toBe(0);
      expect(result.stdout, String(exists)).toBe(`${configFile(started)}\n`);
      expect(result.stderr, String(exists)).toBe("");
    }
    expect(started.gateway.requests).toHaveLength(0);
    expect(started.ws.requests).toHaveLength(0);
  });

  test("[CFG-005] path when piped", async () => {
    const started = await signedOut();
    const result = await run(["get", "path"], started, { isTTY: false });
    expect(result.code).toBe(0);
    expect(result.stdout).toBe(`${configFile(started)}\n`);
  });

  test("[CFG-005] path in json and ndjson", async () => {
    const started = await startAccountServers({ accounts: ACCOUNTS });
    for (const format of ["json", "ndjson"]) {
      const result = await run(["get", "path", "--output", format], started);
      expect(result.code, format).toBe(0);
      expect(JSON.parse(result.stdout), format).toEqual({ path: configFile(started), file_exists: false });
    }
    expect((await run(["get", "path", "--output", "ndjson"], started)).stdout).toBe(
      `{"path":${JSON.stringify(configFile(started))},"file_exists":false}\n`,
    );
    expect(existsSync(configFile(started))).toBe(false);
    writeConfig(started, { max_stake: "50.00" });
    expect(JSON.parse((await run(["get", "path", "--output", "json"], started)).stdout)).toEqual({ path: configFile(started), file_exists: true });
    expect(started.gateway.requests).toHaveLength(0);
    expect(started.otpRequests()).toHaveLength(0);
  });
});

describe("an unreadable config file", () => {
  test("[CFG-006] JSON syntax error", async () => {
    const started = await startAccountServers({ accounts: ACCOUNTS });
    const path = writeConfig(started, '{"default_account":"ROT90000002" "real_trading":true}');
    const result = await run(["list", "--output", "json"], started);
    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    const { message } = (JSON.parse(result.stderr) as { error: { message: string } }).error;
    expect(message).toContain(path);
    expect(message).toContain("isn't valid JSON");
    expect(started.gateway.requests).toHaveLength(0);
  });

  test("[CFG-006] path on an unreadable file", async () => {
    const started = await startAccountServers({ accounts: ACCOUNTS });
    const path = writeConfig(started, '{"default_account":"ROT90000002" "real_trading":true}');
    const broken = await run(["get", "path"], started, { isTTY: false });
    expect(broken).toMatchObject({ code: 0, stdout: `${path}\n`, stderr: "" });
    expect(JSON.parse((await run(["get", "path", "--output", "json"], started)).stdout)).toEqual({ path, file_exists: true });
    rmSync(path);
    mkdirSync(path);
    const directory = await run(["get", "path", "--output", "table"], started);
    expect(directory).toMatchObject({ code: 0, stdout: `${path}\n`, stderr: "" });
    const json = await run(["get", "path", "--output", "json"], started);
    expect(json).toMatchObject({ code: 0, stderr: "" });
    expect(JSON.parse(json.stdout)).toEqual({ path, file_exists: false });
    const ndjson = await run(["get", "path", "--output", "ndjson"], started);
    expect(ndjson).toMatchObject({ code: 0, stderr: "" });
    expect(JSON.parse(ndjson.stdout)).toEqual({ path, file_exists: false });
    expect(started.gateway.requests).toHaveLength(0);
  });

  test("[CFG-006] get on an unreadable file", async () => {
    const started = await startAccountServers({ accounts: ACCOUNTS });
    mkdirSync(configFile(started));
    const result = await run(["get", "real_trading", "--output", "json"], started);
    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain(`The config file ${configFile(started)} can't be read.`);
    expect(result.stderr).not.toContain("EISDIR");
    expect(started.gateway.requests).toHaveLength(0);
  });
});

describe("secrets in deriv config list", () => {
  const withCurrency = (currency: string) => [{ ...ACCOUNTS[0] }, { ...ACCOUNTS[1], currency }];

  test.each([STORED_TOKEN, "tok%2DSECRET%2D1", "50% tok%2DSECRET%2D1"])(
    "[CRED-006] config list writes nothing when an account in the gateway reply holds %j",
    async (leak) => {
      for (const format of FORMATS) {
        const started = await startAccountServers({ accounts: withCurrency(leak) });
        const result = await run(["list", "--output", format], started);
        expect(result.code, format).toBe(1);
        expect(result.stdout, format).toBe("");
        expect(result.stderr, format).toContain(HOLDS_SECRET);
        expect(result.stderr, format).not.toContain(leak);
        await closeAccountServers();
      }
    },
  );

  test("[CRED-006] config list prints a clean account reply with a stray percent sign and digits unchanged", async () => {
    for (const clean of CLEAN_TEXTS) {
      for (const format of FORMATS) {
        const started = await startAccountServers({ accounts: withCurrency(clean) });
        const result = await run(["list", "--output", format], started);
        expect(result.code, format).toBe(0);
        expect(result.stdout, format).toContain(asPrinted(clean, format));
        await closeAccountServers();
      }
    }
  });
});

describe("deriv config list in a terminal", () => {
  const STYLING = { isTTY: true, styling: { env: { NO_COLOR: "1" } } };

  test("[CLS-003] the settings table has borders, and a piped run has none", async () => {
    const started = await signedOut();
    const terminal = await run(["list"], started, STYLING);
    expect(terminal.code).toBe(0);
    expect(terminal.stdout.split("\n")[0]).toMatch(/^╭─+┬─+┬─+┬─+╮$/);
    expect(terminal.stdout).toContain("│ key ");
    const piped = await run(["list", "--output", "table"], started);
    expect(piped.code).toBe(0);
    expect(piped.stdout).not.toMatch(/[╭╮╰╯│├┤┬┴┼─]/);
    expect(piped.stdout).toMatch(/^key\s+value\s+source/);
  });
});
