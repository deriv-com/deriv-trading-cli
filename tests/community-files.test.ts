import { readFileSync } from "node:fs";
import { expect, test } from "vitest";

const root = new URL("../", import.meta.url);
const read = (path: string) => readFileSync(new URL(path, root), "utf8");
const flat = (text: string) => text.replace(/\s+/g, " ");

test("[PRC-001] SECURITY.md names the supported release and private reporting, never a public issue", () => {
  const security = flat(read("SECURITY.md"));
  expect(security).toContain("latest npm release of `@deriv-com/trading-cli`");
  expect(security).toMatch(/private security advisory/i);
  expect(security).toContain("security@deriv.com");
  expect(security).toMatch(/never (?:in|through|by|as) a public issue|do not open a public issue/i);
  expect(security).toContain("Include what the problem is, how to reproduce it, and its impact.");
  expect(security).toContain("We aim to acknowledge reports within a few business days");
  expect(security).not.toContain("credit you");
  expect(security).not.toMatch(/we'll reply|keep you updated/i);
});

test("[PRC-001] SECURITY.md lists the safe-use guidance that matches the shipped behaviour", () => {
  const security = read("SECURITY.md");
  const start = security.indexOf("\n## Using the CLI safely\n");
  expect(start).toBeGreaterThan(-1);
  const end = security.indexOf("\n## ", start + 1);
  const safely = flat(security.slice(start, end === -1 ? undefined : end));
  expect(safely).toMatch(/`real_trading` lists the real accounts the CLI may trade on, or `true` allows every real account/);
  expect(safely).toMatch(/protect you against mistakes/);
  expect(safely).toMatch(/don't protect you against a program that can already use your computer/);
  expect(safely).not.toMatch(/is what stops an AI agent/);
  expect(safely).toContain('`"allow_real_with_yes": false`');
  expect(safely).toContain("`--yes`");
  expect(safely).toMatch(/pseudo-terminal/);
  expect(safely).toContain("`max_stake`");
  expect(safely).toContain("OS keychain");
  expect(safely).toMatch(/no keyring service can be reached outside macOS and Windows/);
  expect(safely).not.toMatch(/no keychain is available/);
  expect(safely).toMatch(/`deriv auth login` and `deriv auth logout` reset the config file to `\{\}`/);
  expect(safely).toMatch(/`real_trading`, `allow_real_with_yes` and `max_stake` go back to their defaults and need setting again/);
  expect(safely).toMatch(/never printed/i);
  expect(safely).toContain("`deriv auth logout`");
  expect(safely).toMatch(/may keep working until it expires/);
  expect(safely).not.toMatch(/5 minutes/);
  expect(safely).toContain("`@deriv-com/trading-cli`");
  expect(safely).toContain("Install only `@deriv-com/trading-cli` from npm");
});

test("[PRC-002] CODE_OF_CONDUCT.md summarises expected behaviour and follows Contributor Covenant 2.1", () => {
  const conduct = read("CODE_OF_CONDUCT.md");
  expect(conduct.startsWith("# Code of conduct\n")).toBe(true);
  const summary = conduct.split("\n\n")[1] ?? "";
  expect(summary.length).toBeGreaterThan(100);
  expect(flat(conduct)).toContain("Contributor Covenant");
  expect(conduct).toContain("https://www.contributor-covenant.org/version/2/1/code_of_conduct/");
});

test("[PRC-002] CODE_OF_CONDUCT.md sends conduct reports to security@deriv.com with the agreed subject", () => {
  const conduct = flat(read("CODE_OF_CONDUCT.md"));
  expect(conduct).toContain("security@deriv.com");
  expect(conduct).toContain('"Deriv Trading CLI conduct"');
  expect(conduct).toContain("Reports are handled confidentially by the maintainers");
});

test("[PRC-003] CONTRIBUTING.md covers bug, feature and security reporting", () => {
  const contributing = flat(read("CONTRIBUTING.md"));
  expect(contributing).toContain("with the command you ran, the behaviour you expected and the actual behaviour");
  expect(contributing).toMatch(/no tokens or account IDs|never include (?:a )?tokens? or account IDs/i);
  expect(contributing).toMatch(/open an issue before (?:you )?(?:start|implement)/i);
  expect(contributing).toMatch(/every pull request closes an issue/i);
  expect(contributing).toMatch(/open one first if (?:none|there is none)/i);
  expect(contributing).toContain("[SECURITY.md](SECURITY.md)");
});

test("[PRC-003] CONTRIBUTING.md documents the checks, supported Node versions and build targets", () => {
  const contributing = flat(read("CONTRIBUTING.md"));
  for (const command of ["npm ci", "npm test", "npm run type-check", "npm run lint", "npm run format:check", "npm run format"])
    expect(contributing).toContain(`\`${command}\``);
  const engines = (JSON.parse(read("package.json")) as { engines: { node: string } }).engines.node;
  const floors = engines.split("||").map((range) => /^(?:\^|>=)(\d+\.\d+\.\d+)$/.exec(range.trim())?.[1]);
  expect(floors, `every part of "${engines}" must be ^X.Y.Z or >=X.Y.Z`).not.toContain(undefined);
  for (const floor of floors) expect(contributing).toContain(floor);
  expect(contributing).toContain("`npm run build`");
  expect(contributing).toMatch(/staging/);
  expect(contributing).toContain("`DERIV_CLI_ENV=production`");
  expect(contributing).toContain("`DERIV_CLI_CLIENT_ID`");
  expect(contributing).toMatch(/without `DERIV_CLI_CLIENT_ID` it builds and the public commands work, but `deriv auth login` exits `1`/i);
  expect(contributing).not.toMatch(/needs `DERIV_CLI_ENV=production` and `DERIV_CLI_CLIENT_ID`/);
});

test("[PRC-003] CONTRIBUTING.md sets the dependency, safeguard, test data, pull request and licence rules", () => {
  const contributing = flat(read("CONTRIBUTING.md"));
  expect(contributing).toContain("`npm-shrinkwrap.json`");
  expect(contributing).toContain("`package-lock.json`");
  expect(contributing).toContain("`npm audit`");
  expect(contributing).toMatch(/real-money safeguard/i);
  expect(contributing).toMatch(/output secret guard/i);
  expect(contributing).toContain("without the agreement of a maintainer");
  expect(contributing).toContain("A maintainer reviews every pull request");
  expect(contributing).toContain("`ROT90000002`");
  expect(contributing).toMatch(/real tokens/i);
  expect(contributing).toMatch(/one change per pull request/i);
  expect(contributing).toContain("MIT");
  expect(contributing).toContain("[Code of conduct](CODE_OF_CONDUCT.md)");
});

test("[PRC-004] CHANGELOG.md follows Keep a Changelog with Unreleased first and a summary of the first release", () => {
  const changelog = read("CHANGELOG.md");
  expect(changelog.startsWith("# Changelog\n")).toBe(true);
  expect(changelog).toContain("https://keepachangelog.com/en/1.1.0/");
  const summary = changelog
    .split(/^## \[/m)
    .slice(1)
    .map((section) => flat(`## [${section}`))
    .find((section) => section.startsWith("## [0.1.0] "));
  expect(summary, "CHANGELOG.md must have a `## [0.1.0] ` section").toBeDefined();
  expect(summary).toContain("### Added");
  expect(summary).toContain("`deriv auto`");
  expect(summary).toContain("`deriv api`");
  expect(summary).toMatch(/OAuth2 .*PKCE/);
  expect(summary).toMatch(/real-money/i);
  expect(summary).toContain("`deriv market`");
  expect(summary).toContain("`deriv trade`");
  expect(summary).toContain("`deriv balance`");
  expect(summary).toContain("`--follow`");
  expect(summary).toContain("`deriv config`");
  expect(summary).toContain("`config list`");
  expect(summary).toContain("`config get`");
  expect(summary).toContain("revokes both tokens at logout. A revoked token may keep working until it expires.");
  expect(changelog).not.toContain("will hold");
  expect(flat(changelog)).toContain("list, create and choose Options accounts and reset a demo account's balance (`deriv accounts reset-demo`)");
  expect(changelog.trimEnd().split("\n").at(-1)).toMatch(/^\[[^\]]+\]: https:\/\/\S+$/);
});

test("[PRC-004] CHANGELOG.md headings are Unreleased first, then versions with dates, each with a link reference", () => {
  const changelog = read("CHANGELOG.md");
  const headings = changelog.split("\n").filter((line) => line.startsWith("## "));
  expect(headings[0]).toBe("## [Unreleased]");
  const versions = headings.slice(1);
  expect(versions.length).toBeGreaterThan(0);
  for (const heading of versions) expect(heading).toMatch(/^## \[\d+\.\d+\.\d+\] - \d{4}-\d{2}-\d{2}$/);
  const lines = changelog.trimEnd().split("\n");
  const first = lines.findLastIndex((line) => !/^\[[^\]]+\]: \S+$/.test(line)) + 1;
  const links = new Map(lines.slice(first).map((line) => [/^\[([^\]]+)\]/.exec(line)![1]!, line.split(": ")[1]!]));
  const labels = headings.map((heading) => /^## \[([^\]]+)\]/.exec(heading)![1]!);
  for (const label of labels) expect(links.has(label), `a link reference for [${label}]`).toBe(true);
  const repository = "https://github.com/deriv-com/deriv-trading-cli";
  const tagLink = /^\/releases\/tag\/production_V\d{8}_\d+$/;
  for (const label of labels.slice(1)) {
    const link = links.get(label)!;
    expect(link.startsWith(repository), `the link for [${label}] starts with the repository`).toBe(true);
    expect(link.slice(repository.length)).toMatch(tagLink);
  }
  const newestTag = links.get(labels[1]!)!.split("/").at(-1);
  expect(links.get("Unreleased")).toBe(`${repository}/compare/${newestTag}...HEAD`);
  const packageVersion = (JSON.parse(read("package.json")) as { version: string }).version;
  expect(labels[1], "the first version heading after ## [Unreleased] is package.json's version").toBe(packageVersion);
  const numbers = labels.slice(1).map((label) => label.split(".").map(Number));
  for (let i = 1; i < numbers.length; i++) {
    const [previous, current] = [numbers[i - 1]!, numbers[i]!];
    const order = previous.map((part, index) => part - current[index]!).find((difference) => difference !== 0) ?? 0;
    expect(order, `[${labels[i]}] comes before [${labels[i + 1]}] in descending semver order`).toBeGreaterThan(0);
  }
});

test("[PRC-005] the pull request template asks for context, testing and the safety checklist", () => {
  const template = read(".github/PULL_REQUEST_TEMPLATE.md");
  expect(template).toMatch(/^## What changed and why$/m);
  expect(template).toMatch(/^## How it was tested$/m);
  const checklist = flat(template);
  expect(checklist).toMatch(/- \[ \] .*tests/i);
  expect(checklist).toMatch(/- \[ \] .*checks pass/i);
  expect(checklist).toMatch(/- \[ \] .*no real tokens or account IDs/i);
  expect(checklist).toMatch(/- \[ \] .*real-money safeguards and the output secret guard/i);
  expect(checklist).toMatch(/- \[ \] .*breaking change.*`!`.*pull request title/i);
});

test("[PRC-003] CONTRIBUTING.md includes the Versioning subsection at the end of Setting up", () => {
  const contributing = read("CONTRIBUTING.md");
  const settingUpStart = contributing.indexOf("\n## Setting up\n");
  const dependenciesStart = contributing.indexOf("\n## Dependencies\n");
  expect(settingUpStart).toBeGreaterThan(-1);
  expect(dependenciesStart).toBeGreaterThan(settingUpStart);
  const settingUp = contributing.slice(settingUpStart, dependenciesStart);
  const versioningStart = settingUp.indexOf("\n### Versioning\n");
  expect(versioningStart).toBeGreaterThan(-1);
  const versioning = flat(settingUp.slice(versioningStart));
  for (const term of [
    "commands",
    "flags",
    "required arguments",
    "defaults",
    "exit codes",
    "`--output json`",
    "`--output ndjson`",
    "(not the table layout)",
    "`config.json`",
    "environment variables",
    "file locations",
    "real-money safeguards",
    "`!`",
    "pull request title",
    "only breaking-change marker",
    "Before `1.0.0`",
    "From `1.0.0`",
  ]) {
    expect(versioning, term).toContain(term);
  }
});

function settingUp(): string {
  const contributing = read("CONTRIBUTING.md");
  const start = contributing.indexOf("\n## Setting up\n");
  expect(start).toBeGreaterThan(-1);
  const end = contributing.indexOf("\n## ", start + 1);
  return contributing.slice(start, end === -1 ? undefined : end);
}

const engineFloors = () =>
  (JSON.parse(read("package.json")) as { engines: { node: string } }).engines.node
    .split("||")
    .map((range) => /^(?:\^|>=)(\d+\.\d+\.\d+)$/.exec(range.trim())?.[1] ?? range);

test("[CEN-006] Setting up documents the staging default client ID", () => {
  const build = settingUp();
  const text = flat(build);
  expect(text).toContain("Staging builds use the official staging app by default");
  expect(text).toContain("`DERIV_CLI_CLIENT_ID` overrides the default");
  expect(text).toContain("Production builds have no default: the release build gets the official production ID from the `npm` environment.");
  expect(text).toContain(
    "To use the CLI against production, install the published package (`npm install -g @deriv-com/trading-cli`); a production build from source has no client ID unless you set `DERIV_CLI_CLIENT_ID`.",
  );
  expect(text).toMatch(/Production builds have no default.*`deriv auth login` exits `1`.*`DERIV_CLI_CLIENT_ID`/);
  expect(text).not.toContain("still have no default");
  expect(build).not.toContain("<your test app ID>");
  expect(build).not.toContain("There's no default.");
});

test("[CEN-006] Setting up lists the hosts of each environment", () => {
  const text = flat(settingUp());
  for (const word of ["`DERIV_CLI_ENV`", "`api.derivws.com`", "`auth.deriv.com`", "`staging-api.derivws.com`", "`staging-auth.deriv.com`"]) {
    expect(text, word).toContain(word);
  }
  expect(text).toContain("Any other value fails the build");
  expect(text).toContain("`npm install -g .` runs the build again, with only the variables you give it");
});

test("[FMT-007] Setting up lists format:check after lint and documents format", () => {
  const section = settingUp();
  const checks = section.split("\n").filter((line) => line.startsWith("- `npm "));
  const at = (command: string) => checks.findIndex((line) => line.startsWith(`- \`${command}\``));
  expect(at("npm run lint")).toBeGreaterThan(-1);
  expect(at("npm run format:check")).toBe(at("npm run lint") + 1);
  expect(section).toMatch(/`npm run format`/);
});

test("[CLE-009] Setting up shows the clone install", () => {
  const section = settingUp();
  const blocks = [...section.matchAll(/```bash\n([\s\S]*?)```/g)].map(([, body]) => body ?? "");
  const install = blocks.filter((block) => block.split("\n").some((line) => line.trim() === "npm install -g ."));
  expect(install).toHaveLength(1);
  const lines = install[0]!.split("\n");
  const at = (command: string) => lines.findIndex((line) => line.trim() === command);
  expect(at("npm ci")).toBeGreaterThan(-1);
  expect(at("npm install -g .")).toBeGreaterThan(at("npm ci"));
  expect(lines.findIndex((line) => line.startsWith("deriv --help"))).toBeGreaterThan(at("npm install -g ."));
  expect(flat(section)).toMatch(/After you change a file in `src\/`, run `npm run build`/);
});

test("[PRC-003] Setting up says CI runs the checks on each engines floor and scans the git history for secrets", () => {
  const text = flat(settingUp());
  const ci = /CI runs the same checks on every pull request.*?\.(?=\s|$)/.exec(text)?.[0];
  expect(ci).toBeDefined();
  for (const floor of engineFloors()) expect(ci, floor).toContain(floor);
  expect(text).toContain("scans the full git history for secrets");
});

test("[PRC-003] CONTRIBUTING.md links to no README anchor", () => {
  expect(read("CONTRIBUTING.md")).not.toContain("README.md#");
});
