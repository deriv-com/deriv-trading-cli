import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { buyCard } from "../src/real-money-card.js";
import { BUILT_IN_SAFETY } from "../src/trade-safety.js";

const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");

function section(heading: string, level = "##"): string {
  const start = readme.indexOf(`\n${level} ${heading}\n`);
  expect(start, heading).toBeGreaterThan(-1);
  const end = readme.indexOf("\n## ", start + 1);
  return readme.slice(start, end === -1 ? undefined : end);
}

test("[CLE-009] Usage installs the CLI globally from npm and the README never runs npx deriv", () => {
  const usage = section("Usage");
  const blocks = [...usage.matchAll(/```bash\n([\s\S]*?)```/g)].map(([, body]) => body ?? "");
  const lineIn = (block: string | undefined) => (command: string) => (block ?? "").split("\n").findIndex((line) => line.trim() === command);
  const published = blocks.find((block) => block.split("\n").some((line) => line.trim() === "npm install -g @deriv-com/trading-cli"));
  expect(published).toBeDefined();
  expect(blocks[0]).toBe(published);
  const publishedLines = published!.split("\n");
  expect(publishedLines.findIndex((line) => line.startsWith("deriv --help"))).toBeGreaterThan(
    lineIn(published)("npm install -g @deriv-com/trading-cli"),
  );
  expect(readme).not.toMatch(/\bnpx\b[^\n`]*\b(deriv|@deriv-com\/trading-cli)\b/);
});

test("[CLE-009] Usage keeps the clone install for contributors", () => {
  const usage = section("Usage");
  const blocks = [...usage.matchAll(/```bash\n([\s\S]*?)```/g)].map(([, body]) => body ?? "");
  const install = blocks.find((block) => block.split("\n").some((line) => line.trim() === "npm install -g ."));
  expect(install).toBeDefined();
  const lines = install!.split("\n");
  const at = (command: string) => lines.findIndex((line) => line.trim() === command);
  const help = lines.findIndex((line) => line.startsWith("deriv --help"));
  expect(at("npm ci")).toBeGreaterThan(-1);
  expect(at("npm install -g .")).toBeGreaterThan(at("npm ci"));
  expect(help).toBeGreaterThan(at("npm install -g ."));
  expect(usage).toContain("npm run build");
});

test("[GAPI-013] Generic API calls comes after Trading and shows each command", () => {
  expect(readme.indexOf("\n## Generic API calls\n")).toBeGreaterThan(readme.indexOf("\n## Trading\n"));
  const generic = section("Generic API calls");
  for (const example of [`deriv api ws '{"time":1}'`, "deriv api rest GET /trading/v1/options/accounts", "deriv schema proposal --output json"])
    expect(generic).toContain(example);
  expect(generic).toContain("deriv api rest GET /v1/health");
  expect(generic).toMatch(/offline/);
  expect(generic.replace(/\s+/g, " ")).toContain("`1.0` and `1e0` count as `1`.");
  expect(generic.replace(/\s+/g, " ")).toMatch(/`forget` or `forget_all` payload reaches only that connection.*`deriv shell`/);
});

test("[GAPI-013] the section names every refused call with what to use instead", () => {
  const rows = section("Generic API calls")
    .split("\n")
    .filter((line) => line.startsWith("| "));
  const refused: [string, string][] = [
    ["`buy`", "`deriv trade buy`"],
    ["`sell`", "`deriv trade sell`"],
    ["`cancel`", "`deriv trade cancel`"],
    ["`contract_update`", "`deriv trade update`"],
    ["`auto_start`", "`deriv auto start`"],
    ["`auto_resume`", "`deriv auto resume`"],
    ["`logout`", "`deriv auth logout`"],
    ["`POST /trading/v1/options/accounts`", "`deriv accounts create`"],
    ["`POST /trading/v1/options/accounts/{account_id}/reset-demo-balance`", "`deriv accounts reset-demo`"],
    ["`POST /trading/v1/options/accounts/{accountId}/otp`", "`deriv api ws`"],
  ];
  for (const [call, instead] of refused) {
    const row = rows.find((line) => line.startsWith(`| ${call} |`));
    expect(row, call).toBeDefined();
    expect(row, call).toContain(instead);
  }
  expect(section("Generic API calls").replace(/\s+/g, " ")).toContain(
    "`auto_pause` and `auto_stop` stay open, real accounts included, because they only stop or pause purchases.",
  );
});

test("[GAPI-013] exit code 2 covers refused, unknown and invalid calls", () => {
  const row = readme.split("\n").find((line) => line.startsWith("| `2` |"));
  expect(row).toContain("`deriv api` refuses");
  expect(row).toContain("isn't on the confirmed list");
  expect(row).toContain("invalid payload");
});

test("[GAPI-013] Tooling explains the schema sync and the drift check", () => {
  const schemas = section("Tooling");
  const text = schemas.replace(/\s+/g, " ");
  expect(schemas).toContain("### Schemas");
  expect(schemas).toContain("npm run sync-schemas");
  expect(schemas).toContain("npm run check-schemas");
  expect(schemas).not.toContain(["DERIV_API_V2", "READ_TOKEN"].join("_"));
  expect(text).toContain("It reads the public `deriv-com/deriv-api-schemas` mirror");
  expect(text).toContain("It needs a `gh` login (any account, with no access to `deriv-api-v2`)");
  expect(text).toContain("needs `unzip` on your `PATH`");
  expect(text).toContain("The daily `Schemas drift check` workflow runs the same check.");
  expect(text).toContain("While the copy is behind, it opens one issue and keeps it updated.");
  expect(text).toContain("Once a pull request that updates the schemas has merged, its next run closes the issue.");
  for (const gone of [["chore", "sync-schemas"].join("/"), "Sync API schemas", "GitHub App", "org read App", "sync pull request"]) {
    expect(schemas, gone).not.toContain(gone);
  }
});

test("[SCH-014] Tooling says how the drift issue is titled and found", () => {
  const text = section("Tooling").replace(/\s+/g, " ");
  expect(text).toContain("API schemas are behind production_v20261119_0");
  expect(text).toContain("`schemas-drift`");
  expect(text).toContain(
    'when the check names no latest release (for example, the mirror can\'t be read), the issue is titled "The schemas drift check failed on <date>".',
  );
  expect(text).toContain('A republished release is titled "API schemas republished on <date>: <tag>"');
  expect(text).toContain("The daily `Schemas drift check` workflow runs the same check.");
  expect(text).toContain("While the copy is behind, it opens one issue and keeps it updated.");
  expect(text).toContain(
    "A later run keeps the title unless it names a release and gives a different title. A republished release keeps the date in its title.",
  );
});

test("[GAPI-020] the README explains the payload forms, the schema hint, did you mean and the schema summary", () => {
  const generic = section("Generic API calls").replace(/\s+/g, " ");
  for (const text of [
    "`-`, which reads the payload from stdin",
    "`@<file>`, which reads the payload from that file",
    'deriv api ws "@payload.json"',
    "Files saved by PowerShell, in UTF-8 with a byte-order mark or in UTF-16, are read correctly.",
    "Can't read the payload file.",
    "The payload is missing the fields `contract_type`, `currency` and `underlying_symbol`.",
    "Run `deriv schema proposal` to see its fields.",
    "Did you mean `ticks`?",
    "The payload names no call on the CLI's confirmed list.",
    "Run `deriv schema` to see the calls.",
    "Pipe the body into the command when you use --body -.",
    "Run with `--output json` for the full request and response schemas",
    "a token pasted in as a field name is never shown",
    "For `deriv api rest`, it names the request the way `deriv schema` lists it.",
    "Every `POST` on the confirmed list is refused today, so `--body` takes effect once a confirmed `POST` takes a body.",
  ]) {
    expect(generic, text).toContain(text);
  }
  expect(generic).not.toContain("deriv schema POST /trading/v1/options/accounts");
  expect(generic).not.toMatch(/deriv api rest POST \S+ --body/);
});

test("[AUTO-015] the Automated trading section comes after Trading and names the commands, options and rules", () => {
  expect(readme.indexOf("\n## Automated trading\n")).toBeGreaterThan(readme.indexOf("\n## Trading\n"));
  expect(readme.indexOf("\n## Automated trading\n")).toBeLessThan(readme.indexOf("\n## Generic API calls\n"));
  const auto = section("Automated trading");
  const text = auto.replace(/\s+/g, " ");
  for (const name of [
    "deriv auto strategies",
    "deriv auto start",
    "deriv auto list",
    "deriv auto get",
    "deriv auto pause",
    "deriv auto resume",
    "deriv auto stop",
    "--param",
    "--params",
    "--follow",
    "--dry-run",
    "--yes",
    "max_stake",
    "initial_stake",
    "deriv auto stop <run_id>",
  ]) {
    expect(auto, name).toContain(name);
  }
  for (const rule of [
    "keeps buying on Deriv's server after the command ends",
    "Ctrl+C ends only the stream",
    "`--follow` writes only updates for the followed run. A stream message with no run record, or with a record for another run, is skipped. The stream ends when the run's `status` is `stopped`, on an API error, when the connection closes, or on Ctrl+C.",
    "Once a run has started, `deriv auto start --follow` exits `0` even if following fails",
    "Stopped following run r2: The connection to the Deriv API closed. The run started and keeps going on Deriv's server: run `deriv auto get r2` to see it, or `deriv auto stop r2` to stop it.",
    "Real-money trading",
    "Start martingale on Volatility 100 Index · CALL · 5 ticks",
    'A strategy with no `max_stake` parameter works only on demo, unless `"max_stake": false`',
    '`"max_stake": false` removes the limit and all these checks, as it does for `buy`',
    "the CLI keeps every buy in the run at or below `max_stake`",
    "--multiplier works with Multipliers only. For a strategy's multiplier, use --param multiplier=<value>.",
    'it says "Nothing was sent: run `deriv auto pause <run_id>` again." instead',
    "When the CLI can't read the reply, the command exits `1`, prints no record and says the same: the run may have paused or stopped, so run `deriv auto get <run_id>` to check.",
    "When the reply holds a secret, Deriv has accepted the request, so the command exits `0`, prints no record and writes a note to stderr, so a script doesn't send it again:",
    "When the reply of `start` or `resume` holds a secret, Deriv has accepted the request, so the command exits `0`, prints no record and writes a note to stderr, so a script that retries on exit `1` doesn't start a second run.",
    "`--amount` is the strategy's `initial_stake`",
    "is also sent as the contract template's `amount`, so it must be an amount",
    "exits `2` before it signs in, on every account and with `--dry-run` too",
    "Every run's template holds `basis` `stake`, and a run with no `initial_stake` gets no `amount`",
    "`--take-profit` and `--stop-loss` apply to each contract",
    "When a strategy has `stop_loss`, Deriv's server stops the run once the loss reaches that threshold. The last stake can take the loss above it.",
    "Deriv's server applies the strategy's `max_stake` parameter to each contract. It limits each stake, not the run's total.",
    "`deriv auto list` shows",
    "Before the CLI starts sending the request, Ctrl+C ends the command at once and nothing is sent",
    'At the question, Ctrl+C exits `1` with "Cancelled. Nothing was started."',
    "the CLI can't show the question safely",
    "this check applies to the real-account question alone: a run on a demo account, or on a real account with `--yes`, resumes without it",
    "On every account, and before the stake checks, the CLI checks the run's currency",
    "`pause` and `stop` ask nothing",
    "The `initial_stake` must be within the limit",
    "When the schema has an `initial_stake` property, you have to give it",
    "`deriv auto resume` has no schema to read",
    'A stake limit of 0 is refused here too. With `"max_stake": false`, none of these checks apply, as for `start`.',
    "Give `--params` once too",
    "`--dry-run --follow` exits `2`",
    "resumes a paused run only",
  ]) {
    expect(text, rule).toContain(rule);
  }
  expect(text).not.toContain("the contract template gets no amount");
});

test("[SYNC-005] the README says a run with no initial_stake gets basis stake and no amount", () => {
  const text = section("Automated trading").replace(/\s+/g, " ");
  expect(text).toContain("Every run's template holds `basis` `stake`, and a run with no `initial_stake` gets no `amount`");
  expect(text).not.toContain("gets no `amount` in its template");
  expect(text).not.toContain("`amount`, with `basis` `stake`");
});

test("[TRD-027] the trade buy row names no contract types for take profit and stop loss", () => {
  const row = readme.split("\n").find((line) => line.startsWith("| `deriv trade buy <symbol>` |")) ?? "";
  expect(row).toContain("`--take-profit <amount>`");
  expect(row).toContain("`--stop-loss <amount>`");
  expect(row).toContain("the Deriv API decides which contract types take them");
  expect(row).not.toContain("(Multipliers and Accumulators)");
});

test("[STK-003] the deriv quote row names --basis stake as the only value", () => {
  const row = readme.split("\n").find((line) => line.startsWith("| `deriv quote <symbol>` |")) ?? "";
  expect(row).toContain("`--basis stake` (the only value)");
  expect(row).not.toContain("(`stake`)");
});

test("[AUTO-019] the Automated trading section names no contract types for take profit and stop loss", () => {
  const text = section("Automated trading").replace(/\s+/g, " ");
  expect(text).toContain("`--take-profit` and `--stop-loss` apply to each contract");
  expect(text).not.toContain("for Multipliers and Accumulators");
});

test("[AUTO-015] the max_stake setting covers each stake of a run", () => {
  const text = readme.replace(/\s+/g, " ");
  expect(text).toContain(
    "It applies to each stake of a run too: `deriv auto start` and `deriv auto resume` keep every buy in the run at or below it, through the strategy's `max_stake` parameter.",
  );
  expect(text).toContain("the highest stake each buy of a `deriv auto start` or `deriv auto resume` run may pay");
});

test("[AUTO-015] the README explains confirmed pause and stop acknowledgements", () => {
  const text = section("Automated trading").replace(/\s+/g, " ");
  expect(text).toContain(
    "When Deriv confirms the pause or stop, the CLI prints the run record on stdout and writes `Run <run_id> paused.` or `Run <run_id> stopped.` to stderr.",
  );
});

test("[AUTO-015] refused calls name deriv auto, and the README no longer says automated trading isn't in the CLI", () => {
  expect(readme).not.toContain("automated trading isn't in the CLI yet");
  const row = readme.split("\n").find((line) => line.startsWith("| `2` |"));
  expect(row).toContain("real-account trade or run is refused");
  expect(readme.replace(/\s+/g, " ")).toMatch(/`trade_refused`[^.]*run/);
});

test("[TSAF-010] the README starts Trading with the built-in safety paragraph the help prints", () => {
  const trading = section("Trading");
  const start = trading.indexOf("\n### Built-in safety\n");
  expect(start).toBeGreaterThan(-1);
  expect(trading.indexOf("\n### ")).toBe(start);
  const body = trading.slice(start + "\n### Built-in safety\n".length, trading.indexOf("\n### ", start + 1));
  const paragraph = (body.trim().split("\n\n")[0] ?? "").replace(/\s+/g, " ");
  expect(paragraph).toBe(BUILT_IN_SAFETY);
  expect(paragraph).toContain(
    "The limit applies to each stake. When a run has a stop loss, Deriv stops it once the loss reaches that threshold. The last stake can take the loss above it.",
  );
});

test("[TSAF-002] the README's deal cancellation buy card is the card the CLI writes", () => {
  const card = buyCard({
    accountId: "ROT90000002",
    contractType: "MULTUP",
    symbolName: "Volatility 100 Index",
    askPrice: "14.16",
    currency: "USD",
    multiplier: "100",
    dealCancellation: "60m",
    cancellationFee: "4.16",
  });
  expect(readme).toContain(card.map((line) => `  ${line}`).join("\n"));
  expect(readme.replace(/\s+/g, " ")).toContain("no card is shown and the command exits `1` with nothing sent");
});

test("[AUTO-006] the Automated trading section shows the start card and the new start note", () => {
  const auto = section("Automated trading");
  expect(auto).toContain("REAL MONEY · Account ROT90000002\n  Start martingale on Volatility 100 Index · CALL · 5 ticks\n");
  expect(auto).toContain("Start this run with real money? (y/N)");
  expect(auto).not.toContain("on REAL account");
  expect(auto.replace(/\s+/g, " ")).toContain(
    "The `start` card also lists every other strategy parameter the run sends, such as `Stake grows x10 after a loss` or `Up to 20 contracts`, while the `resume` card doesn't.",
  );
  expect(auto).toContain("Run <run_id> started. Stop it any time: deriv auto stop <run_id>");
});

test("[AUTO-006] the README lists the session URL refusal of `deriv auto start` and its exit code", () => {
  const text = section("Automated trading").replace(/\s+/g, " ");
  expect(text).toContain(
    "is refused with exit `2` and \"A strategy parameter holds a one-time session URL, so the CLI won't show or send it.\". It's refused on demo and real accounts, with or without `--yes` or `--dry-run`, before any start card, question or `--dry-run` output and before anything is sent.",
  );
  const row = section("Exit codes")
    .split("\n")
    .find((line) => line.startsWith("| `2` |"));
  expect(row).toContain("a strategy parameter of `deriv auto start` holds a one-time session URL");
});

test("[TSAF-011] the README lists the safety rules for AI agents after Generic API calls", () => {
  const agents = section("For AI agents that drive the CLI");
  expect(readme.indexOf("\n## For AI agents that drive the CLI\n")).toBeGreaterThan(readme.indexOf("\n## Generic API calls\n"));
  const rules = agents.split("\n").filter((line) => line.startsWith("- "));
  expect(rules).toHaveLength(6);
  const text = agents.replace(/\s+/g, " ");
  for (const rule of [
    "Use the demo account unless the user has explicitly chosen real.",
    "Before any real trade, show the user the account, stake and maximum loss, and get a clear yes for that trade.",
    "Place one trade per approval: no loops or batches under one approval.",
    "Never add `--yes` or change `allow_real_with_yes` or `real_trading` on its own.",
    "Never ask the user to paste a token into the chat.",
    "Not present its analysis as investment advice.",
  ]) {
    expect(text, rule).toContain(rule);
  }
});

test("[TSAF-005] the buy card shows a live quote, and Ctrl+C after the trade is sent prints a message", () => {
  const trading = section("Trading").replace(/\s+/g, " ");
  expect(trading).toMatch(/the `buy` card shows a live quote/i);
  expect(trading).toMatch(/follow the latest price while the question waits/);
  expect(trading).toMatch(/`y` buys at the price on the card/);
  expect(trading).toMatch(/a price that rises above `max_stake` refuses the buy/i);
  expect(trading).toMatch(/Ctrl\+C after the trade is sent exits `1` with "Stopped waiting for the Deriv API's reply\."/);
  expect(trading).toMatch(/Stopped waiting for the Deriv API's reply\.".*`deriv portfolio` or `deriv statement`/);
  expect(trading).not.toContain("ends the process at once, with no message");
  expect(trading).toMatch(/"Cancelled\. Nothing was traded\." with no `Error:`/);
});

test("[TSAF-012] [CLX-003] the Exit codes section says a cancelled real-money question has no Error: prefix", () => {
  const codes = section("Exit codes").replace(/\s+/g, " ");
  expect(codes).toMatch(
    /starts with `Error:`, except a cancelled real-money question \("Cancelled\. Nothing was traded\.", "Cancelled\. Nothing was started\." or "Cancelled\. Nothing was resumed\."\), which is its message alone with no `Error:`/,
  );
});

test("[TRD-017] The sell card in the README follows the market price, and y sells at the market price", () => {
  const trading = section("Trading").replace(/\s+/g, " ");
  expect(trading).toMatch(/the `sell` card follows the market price and the profit or loss while the question waits/i);
  expect(trading).toMatch(/`y` sells at the market price/);
});

test("[TRD-017] The sell card's profit or loss in the README counts the deal cancellation fee", () => {
  const trading = section("Trading").replace(/\s+/g, " ");
  expect(trading).toMatch(/the `sell` card's profit or loss is what you get less what you paid for the contract, deal cancellation fee included/i);
  expect(trading).toMatch(/`deriv trade watch`, the tables and the JSON keep the API's `profit`, which leaves the fee out/);
});

test("[TRD-017] --price in the trade command table applies to every contract type except Multipliers and Accumulators", () => {
  const row = section("Trading")
    .split("\n")
    .find((line) => line.startsWith("| `deriv trade sell <contract_id>` |"));
  expect(row).toBeDefined();
  expect(row).toContain("`--price <min>` (the market price), not Multipliers or Accumulators");
  expect(row).not.toContain("binary contracts only");
});

test("[TRD-017] Only Multipliers and Accumulators ignore --price in the README", () => {
  const trading = section("Trading").replace(/\s+/g, " ");
  expect(trading).toContain("Multipliers and Accumulators always sell at the market price, so their card says `--price` doesn't apply.");
  expect(trading).toMatch(/With `--price` on any other contract, such as Rise\/Fall, Turbos or Vanillas/);
  expect(trading).not.toMatch(/except Multipliers and Accumulators, such as/);
  const marketPriceSentences = trading.split(/(?<=[.;])\s/).filter((sentence) => /sells? at the market price/.test(sentence));
  for (const sentence of marketPriceSentences) expect(sentence).not.toMatch(/Turbos|Vanillas/);
  for (const sentence of trading.split(/(?<=[.;])\s/).filter((s) => /Turbos|Vanillas/.test(s))) {
    expect(sentence).not.toMatch(/ignore|--price doesn't apply/);
  }
});

test("[TRD-023] The README describes the live cancel card and the sell card while the contract can't be sold", () => {
  const trading = section("Trading").replace(/\s+/g, " ");
  expect(trading).toMatch(/the `cancel` card follows the contract while the question waits and shows the time left to cancel/i);
  expect(trading).toMatch(/when the deal cancellation period ends, the command exits `1` and nothing is sent/i);
  expect(trading).toMatch(/while the contract can't be sold, the `sell` card shows why in place of the question/i);
  expect(trading).toMatch(/`--price 0` is the same as no `--price`/);
  const row = section("Trading")
    .split("\n")
    .find((line) => line.startsWith("| `deriv trade cancel <contract_id>` |"));
  expect(row).toMatch(/on a real account, the card shows the time left to cancel/i);
});

test("[TRD-025] The README describes the early cancel stop", () => {
  const trading = section("Trading").replace(/\s+/g, " ");
  expect(trading).toMatch(/on a real account, a `cancel` of a contract that can't be cancelled/i);
  expect(trading).toMatch(/exits `1` before the card and nothing is sent/i);
});

test("[AUTH-032] the Sign-in section documents the 127.0.0.1 listener on a free port", () => {
  const signIn = section("Sign-in").replace(/\s+/g, " ");
  expect(signIn).toContain("check that the app allows the redirect http://127.0.0.1/deriv-trading-cli/callback and the requested scopes.");
  expect(signIn).toContain(
    "The browser sends its reply to `http://127.0.0.1:<port>/deriv-trading-cli/callback`. The CLI listens for it on `127.0.0.1`, on a free port the operating system picks",
  );
  expect(signIn).toContain("forward it with `ssh -L <port>:127.0.0.1:<port>`");
  expect(signIn).toMatch(/over ssh/i);
  expect(signIn).not.toMatch(/28743|::1|http:\/\/localhost:28743\/callback/);
  expect(signIn).not.toContain("http://127.0.0.1/callback");
});

test("[E2E-014] The subsection", () => {
  const tooling = section("Tooling");
  const start = tooling.indexOf("\n### End-to-end tests\n");
  expect(start).toBeGreaterThan(-1);
  const next = tooling.indexOf("\n### ", start + 1);
  const text = tooling.slice(start, next === -1 ? undefined : next).replace(/\s+/g, " ");
  for (const name of [
    "npm run test:e2e",
    "npm run test:e2e:signed-in",
    "`e2e.yml`",
    "`smoke`",
    "`regression`",
    "`E2E_STAGING_EMAIL`",
    "`E2E_STAGING_PASSWORD`",
    "`E2E_PRODUCTION_EMAIL`",
    "`E2E_PRODUCTION_PASSWORD`",
    "`E2E_PRODUCTION_CLIENT_ID`",
    "`E2E_USER_AGENT`",
  ]) {
    expect(text, name).toContain(name);
  }
  expect(text).not.toContain("E2E_STAGING_CLIENT_ID");
  expect(text).toContain("signed out of staging");
  expect(text).not.toContain("http://localhost:28743/callback");
  expect(text).toContain("`npm run test:e2e` rebuilds `dist/`");
  expect(text).toContain("the rebuild keeps the client ID of the build already in `dist/`");
  expect(text).toContain("Below a failed test, they print the command and check that failed, such as `deriv trade buy: exits 0`");
  expect(text).toContain("A timeout prints `timed out`, and any other error prints only `unexpected error`");
  expect(text).not.toContain("print only each test's name");
  expect(text).toContain("set `environment` to `production`");
  expect(text).toContain(
    "Start a run by hand from `master` with `environment` set to `production`, `test_suite` set to `smoke` and `package_version` set to the published version",
  );
  expect(text).toContain("Leave `package_version` empty to build from source.");
  expect(text).toContain("It signs in with the client ID built into the published package.");
  expect(text).not.toContain("production test app");
  expect(text).toContain(
    "the variable `E2E_PRODUCTION_CLIENT_ID`, which is set to the official production app's ID once it is live, used by runs that build from source",
  );
  expect(text).toContain(
    "The official production app has the redirect `http://127.0.0.1/deriv-trading-cli/callback` (any port) and the scopes `trade`, `account_manage` and `offline_access`.",
  );
  expect(text).toContain("The GitHub environment `e2e-staging`, with no branch or tag rule");
  expect(text).toContain("`e2e-production`, which allows only the `master` branch and `production_V*` tags");
  expect(text).not.toContain("each limited to `master`");
  expect(text).toContain("pull requests from Dependabot, which get no Actions or environment secrets");
  expect(text).toContain(
    "Runs on one environment queue one after another. GitHub keeps only the newest waiting run, so a waiting run (a pull request check or the nightly regression) is cancelled when another run queues behind it; rerun it from the Actions page.",
  );
  expect(text).toContain("Pull requests run `smoke`.");
  expect(text).toContain("The weekday run is `regression`.");
  expect(text).not.toContain("e2e-signed-in.yml");
  expect(text).not.toMatch(/limited to the `master` branch/);
  expect(text).toContain(
    "In `e2e-staging`: the secrets `E2E_STAGING_EMAIL` and `E2E_STAGING_PASSWORD` (the staging test account) and `E2E_USER_AGENT`",
  );
  expect(text).toContain(
    "In `e2e-production`: the secrets `E2E_PRODUCTION_EMAIL` and `E2E_PRODUCTION_PASSWORD` (the production test account) and `E2E_USER_AGENT`",
  );
});

test("[PUB-014] Releasing tells maintainers how a release is made", () => {
  const releasing = section("Releasing").replace(/\s+/g, " ");
  for (const words of [
    "publish.yml",
    "production_V<YYYYMMDD>_<n>",
    "`npm` environment",
    "reviewed pull request",
    "0.1.0",
    '"private": true',
    "--provenance",
    "DERIV_CLI_CLIENT_ID",
    "npm ci --ignore-scripts",
    "`production_V*` tags",
    "tag ruleset",
    "trusted publishing",
    "`npm publish --provenance`",
    "Allow `npm publish`",
    "no token",
    "Keep **Prevent self-review** off on the `npm` environment",
    "a required reviewer can start and approve the same run",
    "reject every stage that `npm stage list @deriv-com/trading-cli` shows, and never approve one",
    "If the failed run used `npm publish`, re-run `publish.yml` for the same tag",
    "If it used `npm stage publish`, create a new production tag and GitHub Release from a commit on `master` with the direct-publish workflow",
    "Allow administrators to bypass configured protection rules",
    "isn't newer than npm's `latest`",
    "`npm stage reject <stage-id>`",
    "`origin/master`",
    "ruleset for `master`",
    "`secrets-scan`",
    "`actions: read`",
    "`GITHUB_TOKEN`",
    "`CI` push run (`ci.yml`)",
    "`success`",
    "`package.json`, `README.md`, and `LICENSE`",
  ]) {
    expect(releasing, words).toContain(words);
  }
  expect(releasing).not.toContain("once one is added");
});

test("[PAPI-003] Exit codes section says an empty or blank API message falls back", () => {
  const codes = section("Exit codes").replace(/\s+/g, " ");
  expect(codes).toContain(
    "When the API's message is empty or blank (only whitespace, control or format characters), `message` is the fixed text `The Deriv API returned an error.` and a non-blank error code is still kept as `apiCode`. A WebSocket error with no message gets the same text. A blank or missing error code leaves out `apiCode`.",
  );
});

const CONTRACTS_HINT = "Run `deriv market contracts <symbol>` to see the contract types and options for a symbol.";

test("[CLX-005] Exit codes section shows the deriv market contracts hint in table and JSON", () => {
  const codes = section("Exit codes");
  expect(codes).toContain(
    `{"error":{"code":"api_error","message":"Invalid contract type.","exitCode":1,"apiCode":"ContractBuyValidationError","hint":"${CONTRACTS_HINT}"}}`,
  );
  expect(codes).toContain(`Error: Invalid contract type. (ContractBuyValidationError)\n${CONTRACTS_HINT}\n`);
  const flat = codes.replace(/\s+/g, " ");
  expect(flat).toMatch(/`deriv quote`, `deriv trade buy` or `deriv auto start`/);
  expect(flat).toMatch(/other API errors have no hint/i);
});

test("[CLX-006] Quote paragraph points to market contracts", () => {
  const start = readme.indexOf("`deriv quote` sends any contract type you give.");
  expect(start).toBeGreaterThan(-1);
  const paragraph = readme.slice(start, readme.indexOf("\n\n", start)).replace(/\s+/g, " ");
  expect(paragraph).toContain("`deriv market contracts <symbol>`");
  expect(paragraph).toMatch(/rejects a contract option with `ContractBuyValidationError`/);
});

test("[AUTH-025] Where the token is kept limits the file fallback to outside macOS and Windows with no keyring service", () => {
  const kept = section("Where the token is kept", "###").replace(/\s+/g, " ");
  expect(kept).toContain("only outside macOS and Windows (such as on Linux) when no keyring service can be reached");
  expect(kept).toContain("mode `0600`");
  expect(kept).not.toMatch(/native module can't load, or on Linux/);
  expect(kept).not.toMatch(/If no keychain is available, it stores/);
});

test("[AUTH-025] Where the token is kept documents a refused keychain and a native module that can't load", () => {
  const kept = section("Where the token is kept", "###").replace(/\s+/g, " ");
  expect(kept).toContain('"The OS keychain refused access. Unlock it or allow access, then try again."');
  expect(kept).toMatch(/including on Linux/);
  expect(kept).toMatch(/On macOS, the refusal message also says to run `security unlock-keychain` first in an SSH session/);
  expect(kept).toContain('"The OS keychain couldn\'t be loaded."');
  expect(kept).toContain("writes no file and revokes the token");
  expect(kept).toMatch(/exit(s)? `1`/);
  expect(kept).toContain(
    "When reading the keychain fails (it refuses access, can't load, or fails another way) and this environment has a token in the credentials file, signed-in commands use that file token. With no file token, they exit `1` with the keychain's error.",
  );
});

test("[AUTH-025] the logout paragraphs say a token may remain when the keychain can't be read or loaded", () => {
  const signIn = section("Sign-in");
  const logout = signIn.slice(signIn.indexOf("`deriv auth logout` deletes"), signIn.indexOf("### Where the token is kept")).replace(/\s+/g, " ");
  expect(logout).not.toMatch(/no keychain support/);
  expect(logout).toContain("If the keychain is empty, there's nothing to delete there.");
  expect(logout).toContain("refuses access (including on Linux), or can't be loaded, logout says a token may remain there and exits `1`");
  expect(logout).toContain("When logout exits `1`, it doesn't say you're signed out.");
});

test("[PUB-013] Releasing lists npm-shrinkwrap.json in the packed package contents", () => {
  const releasing = section("Releasing").replace(/\s+/g, " ");
  const sentence = releasing.split(/(?<=\.) /).find((text) => text.startsWith("The package holds only"));
  expect(sentence).toBeDefined();
  for (const file of ["`dist/`", "`schemas/`", "`package.json`", "`README.md`", "`LICENSE`", "`npm-shrinkwrap.json`"]) {
    expect(sentence, file).toContain(file);
  }
  expect(releasing).toContain("only for installs with npm");
  expect(releasing).toContain("other package managers ignore it");
});

test("[CLE-006] Releasing says to bump version with npm version so the shrinkwrap follows", () => {
  const releasing = section("Releasing").replace(/\s+/g, " ");
  expect(releasing).toContain("`npm version <version> --no-git-tag-version`");
  expect(releasing).toContain("`package.json` and `npm-shrinkwrap.json`");
});

test("[PUB-014] Releasing says the same pull request moves the changelog entries under the new version", () => {
  const releasing = section("Releasing").replace(/\s+/g, " ");
  expect(releasing).toContain(
    "The same pull request moves the `## [Unreleased]` entries in `CHANGELOG.md` under a `## [<version>] - <date>` heading and updates the `[Unreleased]` compare link and the new version's link to the release tag.",
  );
  expect(releasing.indexOf("`npm version <version> --no-git-tag-version`")).toBeLessThan(releasing.indexOf("The same pull request moves"));
});

test("[RTAG-001] Releasing says the tag, the changelog links and the heading's date come from the release milestone's name", () => {
  const releasing = section("Releasing").replace(/\s+/g, " ");
  const sentence =
    "Take the tag from the release milestone's name: the release bot names the tag after the milestone and never renames the milestone, so the links and the date in `## [<version>] - <date>` follow the milestone. If the release is published under a different tag, for example a new release after a pre-release or a failed publish, a follow-up pull request points the links and the date at that tag.";
  const bump = "The same pull request moves the `## [Unreleased]` entries";
  const preflight = "The job first runs `scripts/publish-preflight.mjs`";
  expect(releasing).toContain(sentence);
  expect(releasing).toContain(bump);
  expect(releasing).toContain(preflight);
  expect(releasing.indexOf(bump)).toBeLessThan(releasing.indexOf(sentence));
  expect(releasing.indexOf(sentence)).toBeLessThan(releasing.indexOf(preflight));
});

test("[PUB-014] Releasing says what a local npm publish runs, what skips it and how to preview the package", () => {
  const releasing = section("Releasing").replace(/\s+/g, " ");
  expect(releasing).toContain(
    "A local `npm publish` runs the preflight through `prepublishOnly`, which refuses unless the release variables are set, and the build refuses anything but a production build during `npm publish`. On npm 11 (Node 24, the `.nvmrc` version), `--ignore-scripts` skips the hook and the guard. npm 10 (Node 22) still runs `prepare`, which rebuilds `dist`, and during `npm publish` the build guard still applies. Publishing a packed tarball (`npm publish <tarball>`) runs no scripts. Set the package on npm to require 2FA and disallow tokens. Trusted publishing still works with that setting, and a maintainer's own publish needs 2FA. `npm publish --dry-run` runs the preflight too, so on npm 11 build first with `DERIV_CLI_ENV=production npm run build`, then run `npm pack --dry-run --ignore-scripts` to preview the package.",
  );
  expect(releasing).not.toContain("outside the release workflow");
});

test("[AUTH-023] Sign-in says a 401 or 403 account list revokes and discards the token and fails with exit 3 or 4", () => {
  const signIn = section("Sign-in").replace(/\s+/g, " ");
  expect(signIn).toContain(
    "When the account list returns `401` or `403`, `deriv auth login` revokes and discards the new token, shows the failure page in the browser tab, and exits `3` or `4`.",
  );
  expect(signIn).toContain(
    "When the account list can't be read after sign-in, other than a `401` or `403` (see below), `Default account` says to run `deriv accounts list`.",
  );
  expect(signIn).toContain(
    "It doesn't store the new token, and a token from an earlier sign-in is left as it is. Your settings were already reset when login started. It prints nothing to stdout, and stderr holds the error.",
  );
  expect(signIn).not.toContain("It stores nothing");
  expect(signIn).toContain("when you log out, when sign-in can't store it, and when the account list returns `401` or `403`.");
  const exitCodes = section("Exit codes");
  expect(exitCodes).toContain("also when the account list returned `401` at sign-in");
  expect(exitCodes).toContain("also when the account list returned `403` at sign-in");
});

test("[LRT-002] the sign-out paragraph says a revoked token may keep working until it expires", () => {
  const paragraph = section("Sign-in")
    .split("\n\n")
    .find((block) => block.startsWith("`deriv auth logout` deletes the token stored on this computer."));
  expect(paragraph).toBeDefined();
  expect(paragraph?.replace(/\s+/g, " ")).toContain("the token may keep working on the Trading API gateway until it expires.");
});

test("[LRT-003] the token destination paragraph says a revoked token may keep working until it expires", () => {
  const paragraph = section("Sign-in")
    .split("\n\n")
    .find((block) => block.startsWith("The CLI never prints your token"));
  expect(paragraph).toBeDefined();
  expect(paragraph?.replace(/\s+/g, " ")).toContain("A revoked token may keep working until it expires.");
});

test("[AUTH-029] Sign-in documents offline_access, automatic refresh and the sign-in expiry", () => {
  const signIn = section("Sign-in").replace(/\s+/g, " ");
  expect(signIn).toContain(
    "Sign-in asks for three scopes: `trade`, for trading, `account_manage`, for creating demo and real accounts, and `offline_access`, so the CLI can refresh your access token.",
  );
  expect(signIn).not.toContain("asks for two scopes");
  expect(signIn).toContain(
    "Your access token lasts 1 hour. The CLI refreshes it for you at `/oauth2/token` with a refresh token that lasts 30 days without use, so you don't sign in again every hour.",
  );
  expect(signIn).toContain("Commands that run at the same time share one refresh.");
  expect(signIn).toContain("If the refresh token is expired or refused, the command exits `3` and says to run `deriv auth login`.");
  expect(signIn).toContain(
    "`Expires` and `expiresAt` show when the sign-in expires: the refresh token's expiry when the CLI holds one, or the access token's otherwise.",
  );
  expect(signIn).toContain("Scopes trade, account_manage, offline_access");
  expect(signIn).toContain("`deriv auth logout` also revokes the refresh token.");
  expect(signIn).toContain(
    "A refresh token is sent only to Deriv's sign-in server, at `/oauth2/token` to refresh the access token and at `/oauth2/revoke` to revoke it.",
  );
  expect(signIn).toContain("The CLI never prints your token or your refresh token");
  expect(signIn).toContain("`credentials.lock`");
  expect(signIn).toContain("If the CLI can't store the new tokens, it asks Deriv's sign-in server to revoke them, and the command fails.");
  expect(signIn).toContain("Your old stored sign-in stays, so the next refresh is refused and exits `3`.");
  expect(signIn).toContain(
    "When you sign in again, the CLI asks Deriv's sign-in server to revoke your earlier sign-in's tokens once the new ones are stored.",
  );
  expect(signIn).toContain(
    "Both tokens are also revoked when a refresh can't store the new ones, and your earlier sign-in's tokens when you sign in again.",
  );
  expect(section("Exit codes")).toContain("its refresh token was refused (`400`, `401` or `403` from `/oauth2/token`) or has expired");
});

test("[FMT-007] Tooling lists format:check after lint and documents format", () => {
  const tooling = section("Tooling");
  const block = /```bash\n([\s\S]*?)```/.exec(tooling)?.[1]?.split("\n") ?? [];
  expect(block.indexOf("npm run lint")).toBeGreaterThan(-1);
  expect(block.indexOf("npm run format:check")).toBe(block.indexOf("npm run lint") + 1);
  expect(block.indexOf("npm test")).toBe(block.indexOf("npm run format:check") + 1);
  expect(tooling).toMatch(/`npm run format`/);
});

test("[CEN-006] Build environment documents the staging default client ID", () => {
  const build = section("Build environment");
  const text = build.replace(/\s+/g, " ");
  expect(text).toContain("Staging builds use the official staging app by default");
  expect(text).toContain("`DERIV_CLI_CLIENT_ID` overrides the default");
  expect(text).toContain("Production builds have no default: the release build gets the official production ID from the `npm` environment.");
  expect(text).toContain(
    "Once the CLI is published, install the published package (`npm install -g @deriv-com/trading-cli`) to use it against production; a production build from source has no client ID unless you set `DERIV_CLI_CLIENT_ID`.",
  );
  expect(text).toMatch(/Production builds have no default.*`deriv auth login` exits `1`.*`DERIV_CLI_CLIENT_ID`/);
  expect(text).not.toContain("still have no default");
  expect(build).not.toContain("<your test app ID>");
  expect(build).not.toContain("There's no default.");
});

function confirmationBoundary(text: string): void {
  const flat = text.replace(/\s+/g, " ");
  expect(flat).toMatch(/terminal confirmation[^.]*prevent[^.]*mistakes/i);
  expect(flat).toMatch(/pseudo-terminal/);
  expect(flat).toMatch(/does(n't| not) stop an AI agent from trading/);
  expect(flat).toContain("Leave `real_trading` off for an account and the CLI can't trade on it.");
  expect(flat).toContain(
    '`"allow_real_with_yes": false` only turns off `--yes`, so every real trade asks in a terminal, which a program can still answer.',
  );
}

test("[TSAF-013] Real-money trading explains that terminal confirmation does not stop an AI agent", () => {
  const start = readme.indexOf("\n### Real-money trading\n");
  expect(start).toBeGreaterThan(-1);
  const end = readme.indexOf("\n### ", start + 1);
  const real = readme.slice(start, end === -1 ? undefined : end);
  confirmationBoundary(real);
  expect(real.replace(/\s+/g, " ")).toMatch(/answer `y` itself/);
  expect(real.replace(/\s+/g, " ")).toMatch(/`config\.json`/);
  expect(real.indexOf("pseudo-terminal")).toBeLessThan(real.indexOf("Until you turn real-money trading on"));
});

test("[TSAF-013] Trade commands does not claim allow_real_with_yes stops an AI agent", () => {
  const start = readme.indexOf("\n### Trade commands\n");
  expect(start).toBeGreaterThan(-1);
  const end = readme.indexOf("\n### ", start + 1);
  const trade = readme.slice(start, end === -1 ? undefined : end).replace(/\s+/g, " ");
  expect(trade).not.toContain("for example when an AI agent trades for you");
  expect(trade).toContain('To confirm every real-account trade in a terminal, set `"allow_real_with_yes": false`');
});

test("[TSAF-013] For AI agents explains the confirmation boundary in prose and keeps the six rules", () => {
  const agents = section("For AI agents that drive the CLI");
  const lines = agents.split("\n");
  expect(lines.filter((line) => line.startsWith("- "))).toHaveLength(6);
  const lastRule = lines.map((line) => line.startsWith("- ")).lastIndexOf(true);
  const after = lines.slice(lastRule + 1).join("\n");
  confirmationBoundary(after);
  expect(after).not.toMatch(/^- /m);
});

test("[TSAF-005] the README documents trading and its safety rules", () => {
  const trading = section("Trading");
  for (const word of [
    "deriv trade buy",
    "deriv trade sell",
    "deriv trade cancel",
    "deriv trade update",
    "deriv trade watch",
    "--dry-run",
    "--yes",
    "real_trading",
    "allow_real_with_yes",
    "max_stake",
    "deriv portfolio",
    "deriv statement",
    "500.00",
  ]) {
    expect(trading, word).toContain(word);
  }
  expect(trading).toMatch(/REAL MONEY · Account ROT90000002\n +Buy CALL on Volatility 100 Index\n/);
  expect(trading).toContain("Place this trade with real money? (y/N)");
  expect(trading).not.toContain("on REAL account");
  expect(trading).toContain("Warning: --yes is placing real-money trades on ROT90000002 without asking.");
  expect(trading).toMatch(/yes-warned\.json/);
  const start = trading.indexOf("\n### Real-money trading\n");
  expect(start).toBeGreaterThan(-1);
  const end = trading.indexOf("\n### ", start + 1);
  const steps = trading.slice(start, end === -1 ? undefined : end);
  for (const step of ["1. ", "2. ", "3. "]) expect(steps).toContain(`\n${step}`);
  for (const word of [
    "config.json",
    "credentials.json",
    "%APPDATA%",
    "~/.config/deriv",
    "deriv auth logout",
    "deriv accounts use",
    "false",
    "Real-money trading is turned off",
    "config.<environment>.json",
    "config.staging.json",
    '"max_stake": false',
  ]) {
    expect(steps, word).toContain(word);
  }
  expect(steps).not.toContain("No setting removes the limit");
  expect(steps).toContain('"max_stake": "1000.00"');
  expect(steps).toContain('"max_stake": 1000.00');
  expect(steps).toMatch(/price, not the payout/);
  expect(steps).toMatch(/JSON syntax error/);
  expect(steps).toMatch(/fix(ing)? the file/i);
  expect(steps).toContain("https://github.com/deriv-com/deriv-trading-cli#real-money-trading");
  expect(steps).toContain("Run `deriv config list` to see all your settings.");
  const numbered = [...steps.matchAll(/^(\d+)\. /gm)];
  const lastStep = steps.slice(numbered.at(-1)?.index ?? 0).split("\n\n")[0] ?? "";
  expect(lastStep).toContain("deriv config list");
  expect(lastStep).toMatch(/`source` `file`/);
  expect(lastStep).toMatch(/no `problem`/);
  expect(trading).toContain("stake limit of 500.00 USD");
  expect(trading).toContain("Note: without --dry-run, this buy would be refused");
  expect(section("Exit codes")).toContain("trade_refused");
  const exitTwo = section("Exit codes")
    .split("\n")
    .find((line) => line.startsWith("| `2` |"));
  expect(exitTwo).toMatch(/real-account trade/);
  expect(exitTwo).toMatch(/refuse/);
  expect(section("Account commands")).toContain("deriv trade");
  expect(readme).toContain("@deriv-com/trading-cli");
});

test("[CFG-007] the README documents deriv config", () => {
  const trading = section("Trading");
  for (const word of [
    "deriv config list",
    "deriv config get",
    "default_account",
    "real_trading",
    "allow_real_with_yes",
    "max_stake",
    "`file`",
    "`default`",
    "--output json",
    "Settings file:",
  ]) {
    expect(trading, word).toContain(word);
  }
  expect(trading).toContain(
    "Only three commands change the file: `deriv accounts use`,\nwhich saves `default_account`, and sign-in and sign-out, which reset it.",
  );
  expect(trading).toContain("deriv config get path");
  expect(trading).toContain('"$(deriv config get path)"');
  expect(trading).toContain("To change a setting, edit this file and set the key");
  expect(trading).toContain("To change a setting, create this file with the key");
});

test("[CFG-007] every README code fence closes on a bare line", () => {
  const fences = readme.split("\n").filter((line) => line.trimStart().startsWith("```"));
  expect(fences.length % 2).toBe(0);
  fences.forEach((line, index) => {
    if (index % 2 === 1) expect(line.trim(), `fence ${index + 1}`).toBe("```");
  });
});

test("[CFG-005] the README's output formats name deriv config get path with --version", () => {
  const formats = section("Output formats").replace(/\s+/g, " ");
  expect(formats).toContain("`--version` and `deriv config get path`");
});

test("[PRC-007] Contributing and security comes last and links the community files", () => {
  expect(readme.indexOf("\n## Contributing and security\n")).toBeGreaterThan(readme.indexOf("\n## Releasing\n"));
  const community = section("Contributing and security");
  const start = readme.indexOf("\n## Contributing and security\n");
  expect(readme.indexOf("\n## ", start + 1)).toBe(-1);
  for (const file of ["CONTRIBUTING.md", "CODE_OF_CONDUCT.md", "SECURITY.md", "CHANGELOG.md"]) expect(community).toContain(`[${file}](${file})`);
});

test("[CLS-014] the Output formats section documents colors, borders, --no-color, NO_COLOR and FORCE_COLOR", () => {
  const formats = section("Output formats").replace(/\s+/g, " ");
  for (const term of [
    "--no-color",
    "NO_COLOR",
    "FORCE_COLOR",
    "[DEMO]",
    "`Error:`",
    "`Warning:`",
    "rounded borders",
    "green",
    "red",
    "cyan",
    "yellow",
    "bold",
  ]) {
    expect(formats, term).toContain(term);
  }
  expect(formats).toMatch(/`--no-color`, then `NO_COLOR`, then `FORCE_COLOR`/);
  expect(formats).toMatch(
    /`json` and `ndjson` output hold no ANSI code, and neither does piped or redirected output unless `FORCE_COLOR` turns color on/,
  );
  expect(formats).toContain("Stdout and stderr are decided separately");
  expect(formats).toContain("`Error:` and `Warning:` prefixes are colored only when the output format is `table`");
  expect(formats).toContain("`--output json` keep stderr plain, including the `--yes` real-money warning");
  expect(formats).toContain("`--no-color` and `NO_COLOR` also turn off the colors of the real-money confirmation questions");
  expect(formats).toContain("`MULTUP` are green");
  expect(formats).toContain("`MULTDOWN` are red");
});

test("[CLS-014] the --follow redraw paragraph says the redraw and the cut count the border lines", () => {
  expect(readme.replace(/\s+/g, " ")).toContain("the redraw and the cut count the border lines");
});
