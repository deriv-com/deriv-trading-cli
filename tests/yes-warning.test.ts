import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { cli, startCli, testAuth, type CliOptions } from "./support/cli.js";
import { json, startHttpStub } from "./support/http-stub.js";
import { closeAccountServers, fixtureReplies, startAccountServers, tradeRequests, writeConfig, type AccountServers } from "./support/accounts.js";

const ACCOUNTS = [
  { account_id: "DOT90000001", account_type: "demo", status: "active", currency: "USD" },
  { account_id: "ROT90000002", account_type: "real", status: "active", currency: "USD" },
  { account_id: "ROT90000003", account_type: "real", status: "active", currency: "USD" },
];
const BUY = ["trade", "buy", "R_100", "--type", "CALL", "--amount", "10", "--duration", "5t", "--output", "json"];
const WARNING = "Warning: --yes";

afterEach(closeAccountServers);

const accountWarning = (id: string, path: string) =>
  `Warning: --yes is placing real-money trades on ${id} without asking.\n` +
  "Scripts and AI agents using this setting can lose all the money in this\n" +
  `account. To stop it, remove ${id} from allow_real_with_yes in\n` +
  `${path}. This warning shows once.\n`;

const allWarning = (path: string) =>
  "Warning: --yes is placing real-money trades on all your real accounts without\n" +
  "asking. Scripts and AI agents using --yes can lose all the money in these\n" +
  `accounts. To stop it, set allow_real_with_yes to false in ${path}. This\n` +
  "warning shows once.\n";

/** Account servers whose `buy` records what stderr held when it arrived. */
async function servers() {
  const atBuy: string[] = [];
  const holder: { stderr?: () => string } = {};
  const started = await startAccountServers({
    accounts: ACCOUNTS,
    ws: (request, socket, text) => {
      if ("buy" in request) atBuy.push(holder.stderr?.() ?? "");
      fixtureReplies(request, socket, text);
    },
  });
  return { started, atBuy, holder };
}

/** Runs `argv` against the servers, in a terminal that answers y. */
async function run({ started, holder }: { started: AccountServers; holder: { stderr?: () => string } }, argv: string[], extra: CliOptions = {}) {
  const cli = startCli(argv, started.ws.url, {
    ...started.options,
    ...extra,
    auth: {
      ...started.options.auth,
      terminal: { stdin: true, stderr: true },
      prompts: { ...testAuth().prompts, confirmTrade: async () => "y", confirmTradeLive: async () => "y" },
    },
  });
  holder.stderr = cli.stderr;
  return { code: await cli.done, stderr: cli.stderr() };
}

const statePath = (started: AccountServers) => join(started.configDir, "yes-warned.staging.json");
const configFile = (started: AccountServers) => join(started.configDir, "config.staging.json");

describe("the one-time --yes warning", () => {
  test("[CLS-008] the warning's prefix is bold yellow when stderr is a terminal and plain when it is not", async () => {
    const table = [...BUY.slice(0, -2), "--output", "table", "--account", "ROT90000002", "--yes"];
    const colored = await servers();
    writeConfig(colored.started, { real_trading: true });
    const withColor = await run(colored, table, { isErrTTY: true, styling: { env: {} } });
    expect(withColor.code).toBe(0);
    expect(withColor.stderr).toContain("\x1b[1m\x1b[33mWarning:\x1b[39m\x1b[22m --yes is placing real-money trades");
    const redirected = await servers();
    writeConfig(redirected.started, { real_trading: true });
    const plain = await run(redirected, table, { isTTY: true, isErrTTY: false, styling: { env: {} } });
    expect(plain.stderr).toContain("Warning: --yes is placing real-money trades");
    expect(plain.stderr).not.toContain("\x1b[");
  });

  test("[TSAF-009] Warned the first time, before the buy, and the state file lists the account", async () => {
    const s = await servers();
    writeConfig(s.started, { real_trading: true, allow_real_with_yes: ["ROT90000002"] });
    const result = await run(s, [...BUY, "--account", "ROT90000002", "--yes"]);
    expect(result.code).toBe(0);
    expect(result.stderr).toContain(accountWarning("ROT90000002", configFile(s.started)));
    expect(s.atBuy[0]).toContain(accountWarning("ROT90000002", configFile(s.started)));
    expect(JSON.parse(readFileSync(statePath(s.started), "utf8"))).toEqual({ accounts: ["ROT90000002"], all: false });
  });

  test("[TSAF-009] With no allow_real_with_yes in the file, the default warns once for all real accounts", async () => {
    const s = await servers();
    writeConfig(s.started, { real_trading: true });
    const first = await run(s, [...BUY, "--account", "ROT90000002", "--yes"]);
    expect(first.code).toBe(0);
    expect(first.stderr).toContain(allWarning(configFile(s.started)));
    expect(JSON.parse(readFileSync(statePath(s.started), "utf8"))).toEqual({ accounts: [], all: true });
    const other = await run(s, [...BUY, "--account", "ROT90000003", "--yes"]);
    expect(other.code).toBe(0);
    expect(other.stderr).not.toContain(WARNING);
  });

  test("[AUTH-021] After a sign-out and a sign-in, the default warns again for all real accounts", async () => {
    const s = await servers();
    writeConfig(s.started, { real_trading: true });
    await run(s, [...BUY, "--account", "ROT90000002", "--yes"]);
    expect(JSON.parse(readFileSync(statePath(s.started), "utf8"))).toEqual({ accounts: [], all: true });
    const signedOut = await cli(["auth", "logout", "--output", "json"], s.started.ws.url, s.started.options);
    expect(signedOut.code).toBe(0);
    const authServer = await startHttpStub((request, response) =>
      json(
        response,
        200,
        request.path === "/oauth2/token" ? { access_token: "tok-1", expires_in: 3600, scope: "trade account_manage", token_type: "Bearer" } : {},
      ),
    );
    try {
      const openBrowser = async (url: string) => {
        const opened = new URL(url);
        const callback = new URL(opened.searchParams.get("redirect_uri") ?? "");
        callback.hostname = "127.0.0.1";
        callback.search = new URLSearchParams({ code: "code-1", state: opened.searchParams.get("state") ?? "" }).toString();
        void fetch(callback).then((page) => page.text());
      };
      const signedIn = await cli(["auth", "login", "--output", "json"], s.started.ws.url, {
        ...s.started.options,
        auth: { ...s.started.options.auth, authBaseUrl: authServer.url, issuer: authServer.url, openBrowser },
      });
      expect(signedIn.code).toBe(0);
    } finally {
      await authServer.close();
    }
    writeConfig(s.started, { real_trading: true });
    const after = await run(s, [...BUY, "--account", "ROT90000002", "--yes"]);
    expect(after.code).toBe(0);
    expect(after.stderr).toContain(allWarning(configFile(s.started)));
  });

  test("[TSAF-009] A --yes buy refused by the stake limit writes no warning and records nothing, so the next --yes buy warns", async () => {
    const s = await servers();
    writeConfig(s.started, { real_trading: true, allow_real_with_yes: ["ROT90000002"], max_stake: 5 });
    const refused = await run(s, [...BUY, "--account", "ROT90000002", "--yes"]);
    expect(refused.code).toBe(2);
    expect(refused.stderr).not.toContain(WARNING);
    expect(tradeRequests(s.started.ws)).toHaveLength(0);
    expect(existsSync(statePath(s.started))).toBe(false);
    writeConfig(s.started, { real_trading: true, allow_real_with_yes: ["ROT90000002"] });
    const next = await run(s, [...BUY, "--account", "ROT90000002", "--yes"]);
    expect(next.code).toBe(0);
    expect(next.stderr).toContain(accountWarning("ROT90000002", configFile(s.started)));
    expect(JSON.parse(readFileSync(statePath(s.started), "utf8"))).toEqual({ accounts: ["ROT90000002"], all: false });
  });

  test("[TSAF-009] Not warned again", async () => {
    const s = await servers();
    writeConfig(s.started, { real_trading: true, allow_real_with_yes: ["ROT90000002"] });
    await run(s, [...BUY, "--account", "ROT90000002", "--yes"]);
    const again = await run(s, [...BUY, "--account", "ROT90000002", "--yes"]);
    expect(again.code).toBe(0);
    expect(again.stderr).not.toContain(WARNING);
    expect(tradeRequests(s.started.ws)).toHaveLength(2);
  });

  test("[TSAF-009] Warned again after removing and adding the account", async () => {
    const s = await servers();
    writeConfig(s.started, { real_trading: true, allow_real_with_yes: ["ROT90000002"] });
    await run(s, [...BUY, "--account", "ROT90000002", "--yes"]);
    writeConfig(s.started, { real_trading: true });
    expect((await run(s, [...BUY, "--account", "ROT90000002"])).code).toBe(0);
    writeConfig(s.started, { real_trading: true, allow_real_with_yes: ["ROT90000002"] });
    const again = await run(s, [...BUY, "--account", "ROT90000002", "--yes"]);
    expect(again.stderr).toContain(accountWarning("ROT90000002", configFile(s.started)));
  });

  test("[TSAF-009] Warned again after the account is removed, a --yes trade is refused, and the account is added again", async () => {
    const s = await servers();
    writeConfig(s.started, { real_trading: true, allow_real_with_yes: ["ROT90000002"] });
    await run(s, [...BUY, "--account", "ROT90000002", "--yes"]);
    writeConfig(s.started, { real_trading: true, allow_real_with_yes: [] });
    expect((await run(s, [...BUY, "--account", "ROT90000002", "--yes"])).code).toBe(2);
    writeConfig(s.started, { real_trading: true, allow_real_with_yes: ["ROT90000002"] });
    const again = await run(s, [...BUY, "--account", "ROT90000002", "--yes"]);
    expect(again.stderr).toContain(accountWarning("ROT90000002", configFile(s.started)));
  });

  test("[TSAF-009] Warned again for all accounts after true is turned off, a --yes trade is refused, and true is set again", async () => {
    const s = await servers();
    writeConfig(s.started, { real_trading: true, allow_real_with_yes: true });
    await run(s, [...BUY, "--account", "ROT90000002", "--yes"]);
    writeConfig(s.started, { real_trading: true, allow_real_with_yes: false });
    expect((await run(s, [...BUY, "--account", "ROT90000002", "--yes"])).code).toBe(2);
    writeConfig(s.started, { real_trading: true, allow_real_with_yes: true });
    expect((await run(s, [...BUY, "--account", "ROT90000002", "--yes"])).stderr).toContain(allWarning(configFile(s.started)));
  });

  test("[TSAF-009] The setting becomes true: one warning for all real accounts", async () => {
    const s = await servers();
    writeConfig(s.started, { real_trading: true, allow_real_with_yes: ["ROT90000002"] });
    await run(s, [...BUY, "--account", "ROT90000002", "--yes"]);
    writeConfig(s.started, { real_trading: true, allow_real_with_yes: true });
    const all = await run(s, [...BUY, "--account", "ROT90000002", "--yes"]);
    expect(all.stderr).toContain(allWarning(configFile(s.started)));
    const other = await run(s, [...BUY, "--account", "ROT90000003", "--yes"]);
    expect(other.code).toBe(0);
    expect(other.stderr).not.toContain(WARNING);
  });

  test("[TSAF-009] Warned again after true is set again", async () => {
    const s = await servers();
    writeConfig(s.started, { real_trading: true, allow_real_with_yes: true });
    expect((await run(s, [...BUY, "--account", "ROT90000002", "--yes"])).stderr).toContain(allWarning(configFile(s.started)));
    writeConfig(s.started, { real_trading: true, allow_real_with_yes: ["ROT90000002"] });
    await run(s, [...BUY, "--account", "ROT90000002"]);
    writeConfig(s.started, { real_trading: true, allow_real_with_yes: true });
    expect((await run(s, [...BUY, "--account", "ROT90000002", "--yes"])).stderr).toContain(allWarning(configFile(s.started)));
  });

  test("[TSAF-009] State file that can't be written: the warning shows, the buy goes on, and it shows again", async () => {
    const s = await servers();
    writeConfig(s.started, { real_trading: true, allow_real_with_yes: ["ROT90000002"] });
    mkdirSync(statePath(s.started));
    for (let i = 0; i < 2; i++) {
      const result = await run(s, [...BUY, "--account", "ROT90000002", "--yes"]);
      expect(result.code).toBe(0);
      expect(result.stderr).toContain(accountWarning("ROT90000002", configFile(s.started)));
    }
    expect(tradeRequests(s.started.ws)).toHaveLength(2);
  });

  test("[TSAF-009] Dry run and demo write no warning and create no state file", async () => {
    const s = await servers();
    writeConfig(s.started, { real_trading: true, allow_real_with_yes: ["ROT90000002"] });
    const dryRun = await run(s, [...BUY, "--account", "ROT90000002", "--yes", "--dry-run"]);
    const demo = await run(s, [...BUY, "--yes"]);
    for (const result of [dryRun, demo]) {
      expect(result.code).toBe(0);
      expect(result.stderr).not.toContain(WARNING);
    }
    expect(existsSync(statePath(s.started))).toBe(false);
  });

  test("[TSAF-009] A real-account dry run forgets an account no longer allowed, so --yes warns again", async () => {
    const s = await servers();
    writeFileSync(statePath(s.started), JSON.stringify({ accounts: ["ROT90000002"], all: false }));
    writeConfig(s.started, { real_trading: true });
    const dryRun = await run(s, [...BUY, "--account", "ROT90000002", "--dry-run"]);
    expect(dryRun.code).toBe(0);
    expect(dryRun.stderr).not.toContain(WARNING);
    expect(JSON.parse(readFileSync(statePath(s.started), "utf8"))).toEqual({ accounts: [], all: false });
    writeConfig(s.started, { real_trading: true, allow_real_with_yes: ["ROT90000002"] });
    const again = await run(s, [...BUY, "--account", "ROT90000002", "--yes"]);
    expect(again.stderr).toContain(accountWarning("ROT90000002", configFile(s.started)));
  });

  test("[TSAF-009] a published build keeps the state in yes-warned.json", async () => {
    const s = await servers();
    s.started.keychain.entries.set("production", s.started.keychain.entries.get("staging") ?? "");
    writeConfig(s.started, { real_trading: true, allow_real_with_yes: ["ROT90000002"] }, "config.json");
    const started = { ...s.started, options: { ...s.started.options, auth: { ...s.started.options.auth, environment: "production" as const } } };
    const result = await run({ started, holder: s.holder }, [...BUY, "--account", "ROT90000002", "--yes"]);
    expect(result.stderr).toContain(accountWarning("ROT90000002", join(s.started.configDir, "config.json")));
    expect(existsSync(join(s.started.configDir, "yes-warned.json"))).toBe(true);
  });
});
