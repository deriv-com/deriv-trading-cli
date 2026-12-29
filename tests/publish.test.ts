// Offline tests for the npm publish scripts: the preflight, the built-output check and the package contents.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, test } from "vitest";
import { build as buildInto, removeBuilds } from "./support/build.js";
import { json, startHttpStub, type HttpHandler, type HttpStub } from "./support/http-stub.js";
import { packedPaths } from "./support/pack.js";

const root = fileURLToPath(new URL("../", import.meta.url));
const PREFLIGHT = join(root, "scripts", "publish-preflight.mjs");
const STAGING_CLIENT_ID = "350aPN3lr3Pxvjyk5IStI";
const dirs: string[] = [];
const stubs: HttpStub[] = [];

afterEach(async () => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  await Promise.all(stubs.splice(0).map((stub) => stub.close()));
  removeBuilds();
});

const startStub = async (handler?: HttpHandler): Promise<HttpStub> => {
  const stub = await startHttpStub(handler);
  stubs.push(stub);
  return stub;
};

const tempDir = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
};

// Answers `npm view @deriv-com/trading-cli@<version> version`, as STUB_NPM says, and
// `npm view @deriv-com/trading-cli dist-tags.latest` with STUB_LATEST (E404 when unset, as for a new package).
const STUB_NPM = `#!/bin/sh
case "$*" in
  "view @deriv-com/trading-cli dist-tags.latest"|"view @deriv-com/trading-cli dist-tags.latest --no-json")
    if [ -z "$STUB_LATEST" ]; then echo "npm error code E404" >&2; exit 1; fi
    if [ "$npm_config_json" = true ] && [ "$4" != "--no-json" ]; then
      printf '"%s"\\n' "$STUB_LATEST"
    else
      echo "$STUB_LATEST"
    fi
    exit 0 ;;
  "view @deriv-com/trading-cli@"*" version --no-json") ;;
  *) echo "unexpected npm call: $*" >&2; exit 2 ;;
esac
case "$STUB_NPM" in
  published) echo "0.1.0" ;;
  empty) ;;
  missing) echo "npm error code E404" >&2; exit 1 ;;
  broken) echo "npm error code ENOTFOUND" >&2; exit 1 ;;
  *) echo "STUB_NPM not set" >&2; exit 2 ;;
esac
`;

const READY_PACKAGE = {
  name: "@deriv-com/trading-cli",
  version: "0.1.0",
  license: "MIT",
  repository: { type: "git", url: "git+https://github.com/deriv-com/deriv-trading-cli.git" },
};

type Commit = "tip" | "ancestor" | "orphan" | "side" | "shallow" | "no-origin" | "no-repo";

const GITHUB_VARS = ["GITHUB_TOKEN", "GITHUB_SHA", "GITHUB_REPOSITORY", "GITHUB_API_URL", "GITHUB_RUN_ID", "PUBLISH_PREFLIGHT_TIMEOUT_MS"] as const;
type GithubVar = (typeof GITHUB_VARS)[number];

const TOKEN = "test-token-1";
const REPOSITORY = "deriv-com/deriv-trading-cli";
const CI_RUNS_PATH = `/repos/${REPOSITORY}/actions/workflows/ci.yml/runs`;

type Inputs = {
  pkg?: Record<string, unknown>;
  RELEASE_TAG?: string | undefined;
  REPO_VISIBILITY?: string | undefined;
  DERIV_CLI_CLIENT_ID?: string | undefined;
  STUB_NPM?: string | undefined;
  commit?: Commit;
  gitOnPath?: boolean;
  env?: NodeJS.ProcessEnv;
  /** Overrides the GitHub inputs; a value of undefined unsets it. */
  github?: Partial<Record<GithubVar, string | undefined>>;
  /** Answers the workflow-runs request; the default reports one successful ci.yml push run. */
  workflowRuns?: HttpHandler;
};

const READY: Inputs = {
  pkg: READY_PACKAGE,
  RELEASE_TAG: "production_V20261105_0",
  REPO_VISIBILITY: "public",
  DERIV_CLI_CLIENT_ID: "prod-app-1",
  STUB_NPM: "missing",
  commit: "tip",
  gitOnPath: true,
};

/** The base env without inherited GIT_* variables or global and system git config. */
function isolatedGitEnv(cwd: string, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base };
  for (const key of Object.keys(env)) if (key.startsWith("GIT_")) delete env[key];
  return { ...env, GIT_CEILING_DIRECTORIES: dirname(cwd), GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
}

const gitWith = (base: NodeJS.ProcessEnv, cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", ...args], {
    cwd,
    stdio: "pipe",
    encoding: "utf8",
    env: isolatedGitEnv(cwd, base),
  });

const git = (cwd: string, ...args: string[]) => gitWith(process.env, cwd, ...args);

/** Turns dir into a repository whose origin/master and HEAD relate as the commit kind says. */
function gitFixture(dir: string, commit: Commit, base: NodeJS.ProcessEnv = process.env) {
  if (commit === "no-repo") return;
  const run = (cwd: string, ...args: string[]) => gitWith(base, cwd, ...args);
  if (commit === "shallow") {
    const source = tempDir("deriv-preflight-source-");
    run(source, "init", "-q");
    run(source, "commit", "-q", "--allow-empty", "-m", "first");
    run(source, "commit", "-q", "--allow-empty", "-m", "second");
    run(dir, "init", "-q");
    run(dir, "fetch", "-q", "--depth", "1", `file://${source}`, "HEAD");
    run(dir, "update-ref", "refs/remotes/origin/master", "FETCH_HEAD");
    run(dir, "checkout", "-q", "--detach", "FETCH_HEAD");
    return;
  }
  run(dir, "init", "-q");
  run(dir, "commit", "-q", "--allow-empty", "-m", "first");
  if (commit === "no-origin") return;
  if (commit === "ancestor") run(dir, "commit", "-q", "--allow-empty", "-m", "second");
  run(dir, "update-ref", "refs/remotes/origin/master", "HEAD");
  if (commit === "ancestor") run(dir, "checkout", "-q", "--detach", "HEAD~1");
  if (commit === "side") run(dir, "commit", "-q", "--allow-empty", "-m", "side");
  if (commit === "orphan") {
    run(dir, "checkout", "-q", "--orphan", "unmerged");
    run(dir, "commit", "-q", "--allow-empty", "-m", "orphan");
  }
}

/** Runs a script without blocking this process, so the in-process HTTP stub can answer it. */
function runScript(script: string, cwd: string, env: NodeJS.ProcessEnv) {
  return new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(process.execPath, [script], { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
}

/** Runs the preflight in a temp package dir with a stub npm first on PATH and a stub GitHub API; an input set to undefined is unset. */
async function preflight(overrides: Inputs = {}, script = PREFLIGHT) {
  const inputs = { ...READY, ...overrides };
  const dir = realpathSync(tempDir("deriv-preflight-"));
  writeFileSync(join(dir, "package.json"), JSON.stringify(inputs.pkg));
  const bin = join(dir, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "npm"), STUB_NPM, { mode: 0o755 });
  const baseEnv = { ...process.env, ...inputs.env };
  gitFixture(dir, inputs.commit ?? "tip", baseEnv);
  const sha = inputs.commit === "no-repo" ? "a".repeat(40) : gitWith(baseEnv, dir, "rev-parse", "HEAD").trim();
  const stub = await startStub(
    inputs.workflowRuns ?? ((request, response) => (request.path === CI_RUNS_PATH ? json(response, 200, runs(ciRun())) : json(response, 404, {}))),
  );
  const env: NodeJS.ProcessEnv = {
    ...isolatedGitEnv(dir, baseEnv),
    PATH: inputs.gitOnPath === false ? bin : `${bin}${delimiter}${process.env.PATH ?? ""}`,
  };
  for (const name of GITHUB_VARS) delete env[name];
  for (const name of ["RELEASE_TAG", "REPO_VISIBILITY", "DERIV_CLI_CLIENT_ID", "STUB_NPM"] as const) {
    const value = inputs[name];
    if (value === undefined) delete env[name];
    else env[name] = value;
  }
  const github = { GITHUB_TOKEN: TOKEN, GITHUB_SHA: sha, GITHUB_REPOSITORY: REPOSITORY, GITHUB_API_URL: stub.url, ...inputs.github };
  for (const [name, value] of Object.entries(github)) if (value !== undefined) env[name] = value;
  const result = await runScript(script, dir, env);
  const lines = (text: string) => text.split("\n").filter((line) => line !== "");
  return { status: result.status, stdout: lines(result.stdout), stderr: lines(result.stderr), requests: stub.requests, sha, stub };
}

const PASSED = "Preflight passed for @deriv-com/trading-cli@0.1.0 (production_V20261105_0).";
const PRIVATE = 'package.json has "private": true; remove it at the green light.';
const NO_LICENSE = 'package.json has no "license".';
const NO_REPOSITORY = 'package.json has no "repository".';
const PLACEHOLDER_VERSION = "package.json has the placeholder version 0.0.0; set the release version in a reviewed pull request.";
const PRERELEASE_VERSION = "package.json has the prerelease version 0.1.0-rc.1; publish only release versions.";
const NO_VERSION = 'package.json has no "version" string.';
const visibility = (value: string) => `The repository is ${value}, not public; npm generates provenance only for public repositories.`;
const NO_CLIENT_ID = "No production client ID: set the DERIV_CLI_CLIENT_ID variable on the npm environment.";
const PUBLISHED = '@deriv-com/trading-cli@0.1.0 is already on npm; bump "version" in a reviewed pull request.';
const NPM_FAILED = "Could not ask npm whether @deriv-com/trading-cli@0.1.0 is published (npm view exited 1).";
const badTag = (tag: string) => `The release tag "${tag}" is not a production_V<YYYYMMDD>_<n> tag.`;
const NOT_ON_MASTER = "The release commit is not on origin/master; publish only a commit that was merged to master.";
const cannotCheck = (reason: string) => `Could not check that the release commit is on origin/master (${reason}).`;

describe("the publish preflight", { timeout: 30_000 }, () => {
  test("[PUB-003] reports a private package with no license or repository, one line each", async () => {
    const { license, repository, ...rest } = READY_PACKAGE;
    void license;
    void repository;
    const result = await preflight({ pkg: { ...rest, private: true } });
    expect(result.status).toBe(1);
    expect(result.stderr).toEqual([PRIVATE, NO_LICENSE, NO_REPOSITORY]);
    expect(result.stdout).toEqual([]);
  });

  test.each([
    ["no private key", READY_PACKAGE],
    ['"private": false', { ...READY_PACKAGE, private: false }],
  ])("[PUB-003] passes a ready package with %s", async (_label, pkg) => {
    const result = await preflight({ pkg });
    expect(result.status).toBe(0);
    expect(result.stdout).toEqual([PASSED]);
    expect(result.stderr).toEqual([]);
  });

  test("[PUB-003] reports the placeholder version 0.0.0", async () => {
    const result = await preflight({ pkg: { ...READY_PACKAGE, version: "0.0.0" } });
    expect(result.status).toBe(1);
    expect(result.stderr).toEqual([PLACEHOLDER_VERSION]);
  });

  test("[PUB-003] reports a prerelease version", async () => {
    const result = await preflight({ pkg: { ...READY_PACKAGE, version: "0.1.0-rc.1" } });
    expect(result.status).toBe(1);
    expect(result.stderr).toEqual([PRERELEASE_VERSION]);
  });

  test("[PUB-003] reports a package with no version", async () => {
    const { version, ...rest } = READY_PACKAGE;
    void version;
    const result = await preflight({ pkg: rest });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(NO_VERSION);
    expect(result.stderr.join("\n")).not.toContain("TypeError");
  });

  test("[PUB-003] reports a numeric version", async () => {
    const result = await preflight({ pkg: { ...READY_PACKAGE, version: 1 } });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(NO_VERSION);
    expect(result.stderr.join("\n")).not.toContain("TypeError");
  });

  test("[PUB-004] reports a private repository", async () => {
    const result = await preflight({ REPO_VISIBILITY: "private" });
    expect(result.status).toBe(1);
    expect(result.stderr).toEqual([visibility("private")]);
  });

  test.each([undefined, ""])("[PUB-004] reports an unknown visibility (%j)", async (value) => {
    const result = await preflight({ REPO_VISIBILITY: value });
    expect(result.status).toBe(1);
    expect(result.stderr).toEqual([visibility("unknown")]);
  });

  test.each([undefined, ""])("[PUB-005] reports no production client ID when DERIV_CLI_CLIENT_ID is %j", async (value) => {
    const result = await preflight({ DERIV_CLI_CLIENT_ID: value });
    expect(result.status).toBe(1);
    expect(result.stderr).toEqual([NO_CLIENT_ID]);
  });

  test("[PUB-005] passes with DERIV_CLI_CLIENT_ID set", async () => {
    const result = await preflight({ DERIV_CLI_CLIENT_ID: "prod-app-1" });
    expect(result.status).toBe(0);
    expect(result.stdout).toEqual([PASSED]);
  });

  test("[PUB-005] passes with DERIV_CLI_CLIENT_ID unset when the build has a production default", async () => {
    const scripts = join(tempDir("deriv-preflight-default-"), "scripts");
    mkdirSync(scripts);
    const script = join(scripts, "publish-preflight.mjs");
    copyFileSync(PREFLIGHT, script);
    writeFileSync(
      join(scripts, "build-config.mjs"),
      'export const HOSTS = {};\nexport const DEFAULT_CLIENT_IDS = { production: "prod-default-1", staging: undefined };\n',
    );
    const result = await preflight({ DERIV_CLI_CLIENT_ID: undefined }, script);
    expect(result.status).toBe(0);
    expect(result.stdout).toEqual([PASSED]);
    expect(result.stderr).not.toContain(NO_CLIENT_ID);
  });

  test("[PUB-006] reports a version already on npm", async () => {
    const result = await preflight({ STUB_NPM: "published" });
    expect(result.status).toBe(1);
    expect(result.stderr).toEqual([PUBLISHED]);
  });

  test.each(["empty", "missing"])("[PUB-006] passes when npm view answers %s", async (answer) => {
    const result = await preflight({ STUB_NPM: answer });
    expect(result.status).toBe(0);
    expect(result.stdout).toEqual([PASSED]);
    expect(result.stderr).toEqual([]);
  });

  test("[PUB-006] reports when npm can't be asked, without npm's own output", async () => {
    const result = await preflight({ STUB_NPM: "broken" });
    expect(result.status).toBe(1);
    expect(result.stderr).toEqual([NPM_FAILED]);
    expect(result.stderr.join("\n")).not.toContain("ENOTFOUND");
    expect(result.stdout.join("\n")).not.toContain("ENOTFOUND");
  });

  test("[PUB-003] refuses a version that isn't newer than npm's latest, so latest never moves back", async () => {
    for (const latest of ["0.1.0", "0.2.0", "1.0.0"]) {
      const result = await preflight({ env: { STUB_LATEST: latest } });
      expect(result.status, latest).toBe(1);
      expect(result.stderr, latest).toEqual([
        `@deriv-com/trading-cli@0.1.0 is not newer than npm's latest version ${latest}; publish only a newer version.`,
      ]);
    }
  });

  test("[PUB-003] passes a version newer than npm's latest, including a prerelease of the same version on latest", async () => {
    for (const latest of ["0.0.9", "0.1.0-rc.1", "0.0.9+build.1"]) {
      const result = await preflight({ env: { STUB_LATEST: latest } });
      expect(result.status, latest).toBe(0);
      expect(result.stdout, latest).toEqual([PASSED]);
    }
  });

  test.skipIf(process.platform === "win32")("[PUB-003] reads npm latest as plain text with npm JSON output enabled", async () => {
    const result = await preflight({ env: { STUB_LATEST: "0.0.9", npm_config_json: "true" } });
    expect(result.status).toBe(0);
    expect(result.stdout).toEqual([PASSED]);
  });

  test("[PUB-003] refuses a version with build metadata, which npm would strip", async () => {
    const result = await preflight({ pkg: { ...READY_PACKAGE, version: "0.1.0+build.1" } });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("package.json has the version 0.1.0+build.1, not a plain <major>.<minor>.<patch> release version.");
  });

  test("[PUB-007] passes the release bot's tag", async () => {
    const result = await preflight({ RELEASE_TAG: "production_V20261105_0" });
    expect(result.status).toBe(0);
    expect(result.stdout).toEqual([PASSED]);
  });

  test.each([
    ["production_v20261105_0", "production_v20261105_0"],
    ["production_V2026115_0", "production_V2026115_0"],
    ["production_V20261105_0-rc", "production_V20261105_0-rc"],
    [undefined, ""],
  ])("[PUB-007] reports the tag %j", async (tag, shown) => {
    const result = await preflight({ RELEASE_TAG: tag });
    expect(result.status).toBe(1);
    expect(result.stderr).toEqual([badTag(shown)]);
  });

  test("[PUB-003] [PUB-004] [PUB-005] [PUB-006] [PUB-007] [PUB-016] reports every failed item in one run", async () => {
    const result = await preflight({
      pkg: { name: READY_PACKAGE.name, version: READY_PACKAGE.version, private: true },
      REPO_VISIBILITY: "private",
      DERIV_CLI_CLIENT_ID: undefined,
      STUB_NPM: "published",
      RELEASE_TAG: "v1.0.0",
      commit: "orphan",
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toEqual([
      PRIVATE,
      NO_LICENSE,
      NO_REPOSITORY,
      visibility("private"),
      NO_CLIENT_ID,
      PUBLISHED,
      badTag("v1.0.0"),
      NOT_ON_MASTER,
    ]);
    expect(result.stdout).toEqual([]);
  });

  test.each(["orphan", "side"] as const)("[PUB-016] reports the %s commit that origin/master doesn't hold", async (commit) => {
    const result = await preflight({ commit });
    expect(result.status).toBe(1);
    expect(result.stderr).toEqual([NOT_ON_MASTER]);
    expect(result.stdout).toEqual([]);
  });

  test.each(["tip", "ancestor"] as const)("[PUB-016] passes when HEAD is %s of origin/master", async (commit) => {
    const result = await preflight({ commit });
    expect(result.status).toBe(0);
    expect(result.stdout).toEqual([PASSED]);
    expect(result.stderr).toEqual([]);
  });

  test("[PUB-016] passes a tip commit when the test process has GIT_DIR set to another repository", async () => {
    const other = realpathSync(tempDir("deriv-preflight-other-"));
    git(other, "init", "-q");
    const result = await preflight({ commit: "tip", env: { GIT_DIR: join(other, ".git") } });
    expect(result.status).toBe(0);
    expect(result.stdout).toEqual([PASSED]);
    expect(result.stderr).toEqual([]);
  });

  test.each([
    ["a shallow checkout", { commit: "shallow" }, "the checkout is shallow; fetch the full history"],
    ["a repository with no origin/master", { commit: "no-origin" }, "git merge-base exited 128"],
    ["a directory that is not a repository", { commit: "no-repo" }, "git rev-parse exited 128"],
    ["no git on PATH", { gitOnPath: false }, "git rev-parse did not run"],
  ] as [string, Inputs, string][])("[PUB-016] reports it can't check with %s", async (_label, inputs, reason) => {
    const result = await preflight(inputs);
    expect(result.status).toBe(1);
    expect(result.stderr).toEqual([cannotCheck(reason)]);
    expect(result.stdout).toEqual([]);
  });

  test.each(["orphan", "shallow", "no-origin", "no-repo"] as const)(
    "[PUB-016] never echoes git's own output or a commit hash for %s",
    async (commit) => {
      const result = await preflight({ commit });
      const output = [...result.stdout, ...result.stderr].join("\n");
      expect(output).not.toMatch(/fatal|not a git repository|Not a valid object/i);
      expect(output).not.toMatch(/\b[0-9a-f]{7,40}\b/);
    },
  );
});

const COMMIT_MISMATCH = "The checked-out commit differs from GITHUB_SHA; publish only the commit this workflow run started on.";
const NO_CI_RUN = "No CI run found for the release commit; publish only a commit whose CI run passed.";
const CI_RUNNING = "CI is still running for the release commit; wait for it to finish before publishing.";
const CI_CANNOT_CHECK = /^Could not check that CI passed for the release commit \(.+\)\.$/;
const apiFailed = (status: number) => `Could not check that CI passed for the release commit (GitHub API returned HTTP ${status}).`;
const ciFinished = (conclusion: string) => `CI finished with ${conclusion} for the release commit; publish only a commit whose CI run passed.`;
const SECRET_BODY = "xx-api-body-xx";

type WorkflowRun = Record<string, unknown>;
let nextRunId = 1;
const workflowRun = (status: string, conclusion: string | null, extra: WorkflowRun = {}): WorkflowRun => ({
  id: nextRunId++,
  path: ".github/workflows/ci.yml",
  event: "push",
  run_number: 1,
  run_attempt: 1,
  status,
  conclusion,
  ...extra,
});
const ciRun = (status = "completed", conclusion: string | null = "success", extra: WorkflowRun = {}) => workflowRun(status, conclusion, extra);
const runs = (...workflow_runs: WorkflowRun[]) => ({ total_count: workflow_runs.length, workflow_runs });
const reply =
  (body: unknown, status = 200): HttpHandler =>
  (_request, response) =>
    json(response, status, body);

describe("the publish preflight CI check", { timeout: 30_000 }, () => {
  test("[PUB-020] passes a successful ci.yml push run and sends the API headers", async () => {
    const result = await preflight({ workflowRuns: reply(runs(ciRun())) });
    expect(result.status).toBe(0);
    expect(result.stdout).toEqual([PASSED]);
    expect(result.stderr).toEqual([]);
    expect(result.requests).toHaveLength(1);
    const [request] = result.requests;
    expect(request?.method).toBe("GET");
    expect(request?.path).toBe(CI_RUNS_PATH);
    expect(request?.query.get("head_sha")).toBe(result.sha);
    expect(request?.query.get("event")).toBe("push");
    expect(request?.query.get("per_page")).toBe("100");
    expect(request?.query.has("page")).toBe(false);
    expect(request?.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(request?.headers.accept).toBe("application/vnd.github+json");
    expect(request?.headers["x-github-api-version"]).toBe("2022-11-28");
    expect(request?.headers["user-agent"]).toEqual(expect.any(String));
  });

  test("[PUB-020] asks for the ci.yml runs only, so failing runs of other workflows don't block a release", async () => {
    const result = await preflight({
      workflowRuns: (request, response) =>
        request.path === CI_RUNS_PATH
          ? json(response, 200, runs(ciRun()))
          : json(response, 200, runs({ ...ciRun("completed", "failure"), path: ".github/workflows/e2e.yml" })),
    });
    expect(result.status).toBe(0);
    expect(result.stdout).toEqual([PASSED]);
    expect(result.stderr).toEqual([]);
    expect(result.requests.map((request) => request.path)).toEqual([CI_RUNS_PATH]);
  });

  test("[PUB-020] reports no CI run when the API returns none", async () => {
    const result = await preflight({ workflowRuns: reply(runs()) });
    expect(result.status).toBe(1);
    expect(result.stderr).toEqual([NO_CI_RUN]);
    expect(result.stdout).toEqual([]);
  });

  test.each(["queued", "in_progress", "waiting", "requested", "pending"])(
    "[PUB-020] reports a ci.yml run with status %s as still running",
    async (status) => {
      const result = await preflight({ workflowRuns: reply(runs(ciRun(status, null))) });
      expect(result.status).toBe(1);
      expect(result.stderr).toEqual([CI_RUNNING]);
      expect(result.stdout).toEqual([]);
    },
  );

  test.each(["failure", "cancelled", "skipped", "neutral", "timed_out", "action_required", "stale", "startup_failure"])(
    "[PUB-020] reports a completed ci.yml run with conclusion %s",
    async (conclusion) => {
      const result = await preflight({ workflowRuns: reply(runs(ciRun("completed", conclusion))) });
      expect(result.status).toBe(1);
      expect(result.stderr).toEqual([ciFinished(conclusion)]);
      expect(result.stdout).toEqual([]);
    },
  );

  test.each([
    ["null", null, "none"],
    ["an unknown value", `weird ${SECRET_BODY} ${TOKEN}`, "unrecognised"],
  ])("[PUB-020] reports a completed ci.yml run with conclusion %s without echoing it", async (_label, conclusion, shown) => {
    const result = await preflight({ workflowRuns: reply(runs(ciRun("completed", conclusion))) });
    expect(result.status).toBe(1);
    expect(result.stderr).toEqual([ciFinished(shown)]);
    expect([...result.stdout, ...result.stderr].join("\n")).not.toContain(SECRET_BODY);
  });

  test("[PUB-020] decides on the run with the highest run number, wherever it is listed", async () => {
    const result = await preflight({
      workflowRuns: reply(
        runs(
          ciRun("completed", "failure", { run_number: 7 }),
          ciRun("completed", "success", { run_number: 8 }),
          ciRun("completed", "failure", { run_number: 6 }),
        ),
      ),
    });
    expect(result.status).toBe(0);
    expect(result.stdout).toEqual([PASSED]);
  });

  test("[PUB-020] reports a newer failed run after an older successful one", async () => {
    const result = await preflight({
      workflowRuns: reply(runs(ciRun("completed", "success", { run_number: 3 }), ciRun("completed", "failure", { run_number: 4 }))),
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toEqual([ciFinished("failure")]);
  });

  test.each([401, 403, 404, 500])("[PUB-020] fails closed on HTTP %i without echoing the API body or the token", async (status) => {
    const result = await preflight({ workflowRuns: reply({ message: SECRET_BODY, token: TOKEN }, status) });
    expect(result.status).toBe(1);
    expect(result.stderr).toEqual([apiFailed(status)]);
    expect(result.stdout).toEqual([]);
    const printed = [...result.stdout, ...result.stderr].join("\n");
    expect(printed).not.toContain(SECRET_BODY);
    expect(printed).not.toContain(TOKEN);
  });

  test("[PUB-020] never prints the token or the API body when CI fails", async () => {
    const result = await preflight({
      workflowRuns: reply(runs(ciRun("completed", "failure", { name: SECRET_BODY, display_title: TOKEN, head_commit: { message: SECRET_BODY } }))),
    });
    expect(result.status).toBe(1);
    const printed = [...result.stdout, ...result.stderr].join("\n");
    expect(printed).not.toContain(SECRET_BODY);
    expect(printed).not.toContain(TOKEN);
  });

  test("[PUB-020] fails closed on a redirect and never follows it", async () => {
    const target = await startStub();
    const result = await preflight({
      workflowRuns: (_request, response) => json(response, 302, { message: SECRET_BODY }, { Location: `${target.url}/stolen` }),
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toHaveLength(1);
    expect(result.stderr[0]).toMatch(CI_CANNOT_CHECK);
    expect(target.requests).toHaveLength(0);
    expect([...result.stdout, ...result.stderr].join("\n")).not.toContain(TOKEN);
  });

  test("[PUB-020] fails closed when the connection drops", async () => {
    const result = await preflight({ workflowRuns: (_request, _response, incoming) => incoming.socket.destroy() });
    expect(result.status).toBe(1);
    expect(result.stderr).toHaveLength(1);
    expect(result.stderr[0]).toMatch(CI_CANNOT_CHECK);
    expect(result.stdout).toEqual([]);
  });

  test("[PUB-020] fails closed when the API can't be reached", async () => {
    const result = await preflight({ github: { GITHUB_API_URL: "http://127.0.0.1:1" } });
    expect(result.status).toBe(1);
    expect(result.stderr).toHaveLength(1);
    expect(result.stderr[0]).toMatch(CI_CANNOT_CHECK);
    expect(result.stdout).toEqual([]);
  });

  test("[PUB-020] fails closed when the API doesn't answer within PUBLISH_PREFLIGHT_TIMEOUT_MS", async () => {
    const result = await preflight({ workflowRuns: () => undefined, github: { PUBLISH_PREFLIGHT_TIMEOUT_MS: "50" } });
    expect(result.status).toBe(1);
    expect(result.stderr).toHaveLength(1);
    expect(result.stderr[0]).toMatch(CI_CANNOT_CHECK);
    expect(result.stdout).toEqual([]);
  });

  test.each([
    ["malformed JSON", reply(`not json ${SECRET_BODY}{`)],
    ["a body that is not an object", reply([])],
    ["a body with no workflow_runs", reply({ total_count: 0 })],
    ["workflow_runs that is not a list", reply({ total_count: 1, workflow_runs: SECRET_BODY })],
    ["a run that is not an object", reply({ total_count: 1, workflow_runs: [null] })],
    ["a run with no run_number", reply(runs(ciRun("completed", "success", { run_number: undefined })))],
    ["a run with a non-numeric run_number", reply(runs(ciRun("completed", "success", { run_number: "1" })))],
  ] as [string, HttpHandler][])("[PUB-020] fails closed on %s without echoing the body", async (_label, workflowRuns) => {
    const result = await preflight({ workflowRuns });
    expect(result.status).toBe(1);
    expect(result.stderr).toHaveLength(1);
    expect(result.stderr[0]).toMatch(CI_CANNOT_CHECK);
    expect(result.stdout).toEqual([]);
    expect([...result.stdout, ...result.stderr].join("\n")).not.toContain(SECRET_BODY);
  });

  test.each([
    ["GITHUB_TOKEN unset", { GITHUB_TOKEN: undefined }],
    ["GITHUB_TOKEN empty", { GITHUB_TOKEN: "" }],
    ["GITHUB_TOKEN holding a space", { GITHUB_TOKEN: "bad token-1" }],
    ["GITHUB_TOKEN holding a newline", { GITHUB_TOKEN: "bad\ntoken-1" }],
    ["GITHUB_SHA unset", { GITHUB_SHA: undefined }],
    ["GITHUB_SHA not hex", { GITHUB_SHA: "z".repeat(40) }],
    ["GITHUB_SHA too short", { GITHUB_SHA: "a".repeat(39) }],
    ["GITHUB_SHA a path", { GITHUB_SHA: "../../../etc" }],
    ["GITHUB_REPOSITORY unset", { GITHUB_REPOSITORY: undefined }],
    ["GITHUB_REPOSITORY with no owner", { GITHUB_REPOSITORY: "deriv-trading-cli" }],
    ["GITHUB_REPOSITORY with three parts", { GITHUB_REPOSITORY: "a/b/c" }],
    ["GITHUB_REPOSITORY with a dot segment", { GITHUB_REPOSITORY: "deriv-com/.." }],
    ["GITHUB_API_URL not a URL", { GITHUB_API_URL: "not a url" }],
    ["GITHUB_API_URL with another scheme", { GITHUB_API_URL: "ftp://127.0.0.1" }],
    ["GITHUB_API_URL with credentials", { GITHUB_API_URL: "http://user:pw@127.0.0.1:1" }],
    ["GITHUB_API_URL with a query", { GITHUB_API_URL: "http://127.0.0.1:1/?x=1" }],
    ["GITHUB_API_URL with a fragment", { GITHUB_API_URL: "http://127.0.0.1:1/#x" }],
  ] as [string, Partial<Record<GithubVar, string | undefined>>][])("[PUB-020] fails closed with %s and sends no request", async (_label, github) => {
    const result = await preflight({ github });
    expect(result.status).toBe(1);
    expect(result.stderr).toHaveLength(1);
    expect(result.stderr[0]).toMatch(CI_CANNOT_CHECK);
    expect(result.stdout).toEqual([]);
    expect(result.requests).toHaveLength(0);
    const printed = result.stderr.join("\n");
    for (const value of Object.values(github)) if (value) expect(printed).not.toContain(value);
  });

  test("[PUB-020] refuses with one message and sends no request when HEAD is not GITHUB_SHA", async () => {
    const result = await preflight({ github: { GITHUB_SHA: "b".repeat(40) } });
    expect(result.status).toBe(1);
    expect(result.stderr).toEqual([COMMIT_MISMATCH]);
    expect(result.stdout).toEqual([]);
    expect(result.requests).toHaveLength(0);
    expect(result.stderr.join("\n")).not.toMatch(/\b[0-9a-f]{7,40}\b/);
  });

  test("[PUB-020] ignores GITHUB_RUN_ID", async () => {
    const result = await preflight({ workflowRuns: reply(runs(ciRun())), github: { GITHUB_RUN_ID: "777" } });
    expect(result.status).toBe(0);
    expect(result.stdout).toEqual([PASSED]);
  });

  test("[PUB-016] [PUB-020] reports a CI failure after the origin/master failure in one run", async () => {
    const result = await preflight({ commit: "orphan", workflowRuns: reply(runs(ciRun("completed", "failure"))) });
    expect(result.status).toBe(1);
    expect(result.stderr).toEqual([NOT_ON_MASTER, ciFinished("failure")]);
    expect(result.stdout).toEqual([]);
  });

  test("[PUB-016] [PUB-020] reports a missing CI run after the origin/master failure in one run", async () => {
    const result = await preflight({ commit: "orphan", workflowRuns: reply(runs()) });
    expect(result.status).toBe(1);
    expect(result.stderr).toEqual([NOT_ON_MASTER, NO_CI_RUN]);
  });

  test("[PUB-020] asks no CI question when git can't say which commit is checked out", async () => {
    const result = await preflight({ commit: "no-repo", workflowRuns: reply(runs(ciRun("completed", "failure"))) });
    expect(result.status).toBe(1);
    expect(result.stderr).toEqual([cannotCheck("git rev-parse exited 128")]);
    expect(result.requests).toHaveLength(0);
  });
});

/** Builds the CLI into a temp dir and expects the build to succeed; a clientId of undefined leaves it unset. */
function build(env: "production" | "staging", clientId?: string) {
  const { dir, status, stderr } = buildInto(env, clientId);
  expect(status, stderr).toBe(0);
  return dir;
}

function checkDist(dir: string) {
  const result = spawnSync(process.execPath, ["scripts/check-dist.mjs", dir], { cwd: root, encoding: "utf8" });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

describe("the production build", { timeout: 60_000 }, () => {
  test("[PUB-005] a production build with DERIV_CLI_CLIENT_ID unset builds in no client ID", () => {
    const dir = build("production");
    expect(readFileSync(join(dir, "build-env.js"), "utf8")).toContain("CLIENT_ID = undefined");
  });

  test("[PUB-010] passes a production build with a client ID", () => {
    const dir = build("production", "prod-app-1");
    const result = checkDist(dir);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).toBe("");
  });

  test("[PUB-010] reports a staging build and each file holding a staging host", () => {
    const dir = build("staging", "prod-app-1");
    const result = checkDist(dir);
    expect(result.status).toBe(1);
    const lines = result.stderr.split("\n").filter((line) => line !== "");
    expect(lines.some((line) => line.includes("build-env.js") && line.includes("staging") && !line.includes("staging-"))).toBe(true);
    expect(lines.some((line) => line.includes("build-env.js") && line.includes("staging-api.derivws."))).toBe(true);
    expect(lines.some((line) => line.includes("build-env.js") && line.includes("staging-auth.deriv."))).toBe(true);
  });

  test("[PUB-010] reports a production build with no client ID", () => {
    const dir = build("production");
    const result = checkDist(dir);
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/no client ID/);
    expect(result.stderr.split("\n").filter((line) => line !== "")).toHaveLength(1);
  });

  test("[PUB-010] reports a production build holding the staging client ID", () => {
    const dir = build("production", STAGING_CLIENT_ID);
    const result = checkDist(dir);
    expect(result.status).toBe(1);
    expect(result.stderr).toBe("build-env.js holds the staging client ID; set the production client ID on the production build.\n");
  });

  test("[PUB-010] reports a missing build-env.js", () => {
    const result = checkDist(tempDir("deriv-publish-empty-"));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("build-env.js");
    expect(result.stderr).toMatch(/missing/);
  });
});

test("[PUB-013] the packed package holds only dist, schemas, package.json, README.md, LICENSE and npm-shrinkwrap.json", () => {
  const paths = packedPaths();
  const unexpected = paths.filter(
    (path) => !["package.json", "README.md", "LICENSE", "npm-shrinkwrap.json"].includes(path) && !/^(?:dist|schemas)\//.test(path),
  );
  expect(unexpected).toEqual([]);
  expect(paths).toEqual(expect.arrayContaining(["dist/cli.js", "dist/build-env.js", "schemas/confirmed.json", "LICENSE", "npm-shrinkwrap.json"]));
}, 30_000);

test("[PUB-011] package.json runs the preflight as prepublishOnly", () => {
  const { scripts } = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { scripts: Record<string, string> };
  expect(scripts.prepublishOnly).toBe("node scripts/publish-preflight.mjs");
});

describe("npm publish build guard", { timeout: 60_000 }, () => {
  test("[PUB-011] a build during npm publish with no DERIV_CLI_ENV is refused and writes no CLI", () => {
    const { dir, status, stderr } = buildInto(undefined, undefined, "publish");
    expect(status).toBe(1);
    expect(stderr).toBe("npm publish needs a production build: set DERIV_CLI_ENV=production.\n");
    expect(existsSync(join(dir, "cli.js"))).toBe(false);
  });

  test("[PUB-011] a staging build during npm publish is refused", () => {
    const { status, stderr } = buildInto("staging", undefined, "publish");
    expect(status).toBe(1);
    expect(stderr).toBe("npm publish needs a production build: set DERIV_CLI_ENV=production.\n");
  });

  test("[PUB-011] a staging build during npm stage publish is refused", () => {
    const { status, stderr } = buildInto("staging", undefined, "stage");
    expect(status).toBe(1);
    expect(stderr).toBe("npm publish needs a production build: set DERIV_CLI_ENV=production.\n");
  });

  test("[PUB-011] a production build during npm publish succeeds", () => {
    const { dir, status } = buildInto("production", undefined, "publish");
    expect(status).toBe(0);
    expect(existsSync(join(dir, "cli.js"))).toBe(true);
  });

  test("[PUB-011] an unset DERIV_CLI_ENV still builds for staging outside npm publish", () => {
    for (const npmCommand of ["run-script", "pack"]) expect(buildInto(undefined, undefined, npmCommand).status).toBe(0);
  });

  test("[PUB-011] npm publish --dry-run with no DERIV_CLI_ENV is refused by the prepare build", () => {
    const copy = tempDir("deriv-publish-copy-");
    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { scripts: Record<string, string> };
    delete pkg.scripts.prepublishOnly;
    writeFileSync(join(copy, "package.json"), JSON.stringify(pkg, null, 2));
    for (const file of ["tsconfig.json", "tsconfig.build.json"]) copyFileSync(join(root, file), join(copy, file));
    for (const folder of ["scripts", "src"]) cpSync(join(root, folder), join(copy, folder), { recursive: true });
    symlinkSync(join(root, "node_modules"), join(copy, "node_modules"), "dir");
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^npm_/i.test(name) && name !== "DERIV_CLI_ENV"));
    const result = spawnSync("npm", ["publish", "--dry-run", "--ignore-scripts=false", "--registry", "http://127.0.0.1:9/"], {
      cwd: copy,
      env,
      encoding: "utf8",
    });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("npm publish needs a production build: set DERIV_CLI_ENV=production.");
    expect(result.stdout).not.toContain("+ @deriv-com/trading-cli@");
  });
});

type LockEntry = {
  version?: string;
  resolved?: string;
  integrity?: string;
  dev?: boolean;
  devOptional?: boolean;
  optionalDependencies?: Record<string, string>;
};

const readShrinkwrap = () => JSON.parse(readFileSync(join(root, "npm-shrinkwrap.json"), "utf8")) as { packages: Record<string, LockEntry> };

test("[PUB-018] npm-shrinkwrap.json replaces package-lock.json and pins runtime and optional keyring platform packages", () => {
  expect(existsSync(join(root, "package-lock.json"))).toBe(false);
  expect(existsSync(join(root, "npm-shrinkwrap.json"))).toBe(true);
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { dependencies: Record<string, string> };
  const { packages } = readShrinkwrap();
  for (const name of Object.keys(pkg.dependencies)) {
    const entry = packages[`node_modules/${name}`];
    expect(entry, name).toBeDefined();
    expect(entry?.dev, name).toBeUndefined();
    expect(entry?.devOptional, name).toBeUndefined();
  }
  const platforms = Object.keys(packages["node_modules/@napi-rs/keyring"]?.optionalDependencies ?? {});
  expect(platforms.length).toBeGreaterThan(0);
  for (const name of platforms) {
    const entry = packages[`node_modules/${name}`];
    expect(entry?.version, name).toEqual(expect.any(String));
    expect(entry?.resolved, name).toEqual(expect.any(String));
    expect(entry?.integrity, name).toEqual(expect.any(String));
    expect(entry?.dev, name).toBeUndefined();
    expect(entry?.devOptional, name).toBeUndefined();
  }
});

test("[PUB-018] every non-dev package entry in npm-shrinkwrap.json is pinned to the public npm registry", () => {
  expect(existsSync(join(root, "npm-shrinkwrap.json"))).toBe(true);
  const unpinned = Object.entries(readShrinkwrap().packages)
    .filter(([path, entry]) => path !== "" && !entry.dev && !entry.devOptional)
    .filter(
      ([, entry]) =>
        typeof entry.version !== "string" ||
        typeof entry.resolved !== "string" ||
        !entry.resolved.startsWith("https://registry.npmjs.org/") ||
        typeof entry.integrity !== "string",
    )
    .map(([path]) => path);
  expect(unpinned).toEqual([]);
});

const versionBelow = (version: string, floor: string) => {
  const parse = (value: string) => {
    const rel = value.replace(/\+.*$/, "");
    const [major, minor, patch] = rel.replace(/-.*$/, "").split(".");
    return { nums: [Number(major) || 0, Number(minor) || 0, Number(patch) || 0] as const, prerelease: rel.includes("-") };
  };
  const {
    nums: [a1, a2, a3],
    prerelease,
  } = parse(version);
  const {
    nums: [b1, b2, b3],
  } = parse(floor);
  if (a1 !== b1) return a1 < b1;
  if (a2 !== b2) return a2 < b2;
  if (a3 !== b3) return a3 < b3;
  return prerelease;
};

const pinsBelowFloor = (packages: Record<string, LockEntry>, name: string, floor: string) => {
  const paths = Object.keys(packages).filter((path) => path === `node_modules/${name}` || path.endsWith(`/node_modules/${name}`));
  if (paths.length === 0) return [`node_modules/${name}@<missing>`];
  const below: string[] = [];
  for (const path of paths) {
    const version = packages[path]?.version;
    if (typeof version !== "string") below.push(`${path}@<no version>`);
    else if (versionBelow(version, floor)) below.push(`${path}@${version}`);
  }
  return below;
};

test("[PUB-021] the advisory version check counts a prerelease below its release", () => {
  expect(versionBelow("8.23.0-beta.1", "8.23.0")).toBe(true);
  expect(versionBelow("8.23.0", "8.23.0")).toBe(false);
  expect(versionBelow("8.23.1", "8.23.0")).toBe(false);
  expect(versionBelow("8.22.9", "8.23.0")).toBe(true);
});

test("[PUB-021] the advisory version check fails an entry with no version", () => {
  const packages = { "node_modules/ws": { version: "8.23.1" }, "node_modules/a/node_modules/ws": {} };
  expect(pinsBelowFloor(packages, "ws", "8.23.0")).toEqual(["node_modules/a/node_modules/ws@<no version>"]);
});

test("[PUB-021] the advisory version check reports a missing package and a pin below its floor together", () => {
  const packages = { "node_modules/ws": { version: "8.22.1" } };
  const floors: Record<string, string> = { ws: "8.23.0", minimatch: "11.0.8" };
  const vulnerable = Object.entries(floors).flatMap(([name, floor]) => pinsBelowFloor(packages, name, floor));
  expect(vulnerable).toEqual(["node_modules/ws@8.22.1", "node_modules/minimatch@<missing>"]);
});

test("[PUB-021] npm-shrinkwrap.json pins ws, minimatch, cross-spawn, vite and semver at or above their advisory fixes", () => {
  // Security advisories these floors fix: ws GHSA-37g9-w4hg-h9qr; minimatch GHSA-cf2h-pxjq-68xw,
  // GHSA-c859-jr93-m5j4, GHSA-hqmv-qgp3-jx75, GHSA-3924-r96c-gp9w; cross-spawn GHSA-ghv9-86vm-4v8m;
  // vite GHSA-p4f5-76q4-ffq7; semver GHSA-rfgr-cjwv-66j6.
  // The minimatch floor assumes the package.json minimatch override keeps every copy on 11.x.
  const floors: Record<string, string> = {
    ws: "8.23.0",
    minimatch: "11.0.10",
    "cross-spawn": "7.1.0",
    vite: "8.3.7",
    semver: "7.8.6",
  };
  const { packages } = readShrinkwrap();
  const vulnerable = Object.entries(floors).flatMap(([name, floor]) => pinsBelowFloor(packages, name, floor));
  expect(vulnerable).toEqual([]);
});
