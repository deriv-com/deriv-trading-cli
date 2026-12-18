// Offline guards for the GitHub workflows and Dependabot config.
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { parse } from "yaml";
import {
  ACCOUNT_LIST_RETRY_MS,
  CANCEL_GAP_MS,
  CONTRACT_CHANGE_GAP_MS,
  LEFTOVERS_HOOK_MS,
  LOGIN_TIMEOUT_MS,
  LOGOUT_TIMEOUT_MS,
  RATE_LIMIT_WAIT_MS,
  SAME_START_RETRY_MS,
  SELLABLE_WAIT_MS,
  timeoutFor,
  TOO_FREQUENT_RETRY_MS,
} from "./e2e/signed-in/preconditions.js";
import { CLI_TIMEOUT_MS } from "./e2e/support/cli.js";
import { PACKAGE_CHECK_MS } from "./e2e/support/package.js";
import { SMOKE_SIGNED_IN_TESTS, type E2ESuite } from "./e2e/support/suites.js";
import {
  extraWorkflowRules,
  load,
  read,
  runsOnPullRequest,
  secretNames,
  secretRefs,
  SHARED_REF,
  SHARED_WORKFLOW,
  unlistedIn,
  workflowFiles,
  type Job,
  type Workflow,
} from "./support/workflows.js";

const COMMIT_SHA = /^[0-9a-f]{40}$/;
const USES_LINE = /^\s*(?:-\s+)?uses:\s*(\S+)(.*)$/;
const DRIFT = "schemas-drift.yml";
const E2E = "e2e.yml";
const PUBLISH = "publish.yml";

const readJson = <T>(path: string): T => JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8")) as T;

/** Every uses: value in a workflow, tagged "job" (a reusable workflow call) or "step". */
function uses(name: string): ["job" | "step", string][] {
  const found: ["job" | "step", string][] = [];
  for (const job of Object.values(load(name).jobs)) {
    if (job.uses) found.push(["job", job.uses]);
    for (const step of job.steps ?? []) if (step.uses) found.push(["step", step.uses]);
  }
  return found;
}

/** Why a uses: value breaks the pin policy, or null when it follows it. */
function pinError(kind: "job" | "step", value: string): string | null {
  const at = value.lastIndexOf("@");
  if (at < 0) return "no @ref";
  const target = value.slice(0, at);
  const ref = value.slice(at + 1);
  if (kind === "job" && SHARED_WORKFLOW.test(target)) {
    return ref === SHARED_REF ? null : `a shared-actions workflow runs at ${SHARED_REF}`;
  }
  return COMMIT_SHA.test(ref) ? null : "not pinned to a 40-character commit SHA";
}

test("workflows exist", () => {
  expect(workflowFiles()).toEqual(expect.arrayContaining(["ci.yml", DRIFT, E2E, PUBLISH]));
});

test("every uses: ref follows the pin policy", () => {
  for (const name of workflowFiles()) {
    for (const [kind, value] of uses(name)) {
      expect(pinError(kind, value), `${name}: ${value}`).toBeNull();
    }
  }
});

describe("the pin policy allows master only for shared-actions workflows", () => {
  const sha = "11d5960a326750d5838078e36cf38b85af677262";
  const shared = "deriv-com/shared-actions/.github/workflows/review.yml";
  test.each([
    ["job", `${shared}@master`],
    ["step", `actions/checkout@${sha}`],
    ["job", `deriv-com/other-repo/.github/workflows/review.yml@${sha}`],
  ] as const)("allows %s %s", (kind, value) => {
    expect(pinError(kind, value)).toBeNull();
  });
  test.each([
    ["job", `${shared}@main`],
    ["job", `${shared}@v1`],
    ["job", `${shared}@${sha}`],
    ["job", "deriv-com/other-repo/.github/workflows/review.yml@master"],
    ["job", "deriv-com/shared-actions-fork/.github/workflows/review.yml@master"],
    ["job", `someone/${shared}@master`],
    ["step", `${shared}@master`],
    ["step", "deriv-com/shared-actions/.github/actions/example@master"],
    ["step", "actions/checkout@master"],
    ["step", "actions/checkout@v4"],
    ["step", `actions/checkout@${sha.slice(0, 12)}`],
    ["step", "actions/checkout"],
  ] as const)("rejects %s %s", (kind, value) => {
    expect(pinError(kind, value)).not.toBeNull();
  });
});

test("every commit-SHA pin names its version", () => {
  for (const name of workflowFiles()) {
    const matches = read(name)
      .split("\n")
      .map((line) => USES_LINE.exec(line))
      .filter((m): m is RegExpExecArray => m !== null);
    // Every uses: line is checked, so the line scan must see each one the YAML holds.
    expect(matches.length, name).toBe(uses(name).length);
    for (const [line, value = "", rest = ""] of matches) {
      if (COMMIT_SHA.test(value.slice(value.lastIndexOf("@") + 1))) {
        expect(rest, `${name}: ${line}`).toMatch(/#\s*v?\d/);
      }
    }
  }
});

const extra = await extraWorkflowRules();

/** The workflows whose text mentions pull_request_target and that `allowed` doesn't name. */
const pullRequestTargetFiles = (files: { name: string; text: string }[], allowed: string[]): string[] =>
  files.filter(({ name, text }) => text.includes("pull_request_target") && !allowed.includes(name)).map(({ name }) => name);

test("[PRS-002] no workflow uses pull_request_target unless the optional extra rules name it", () => {
  const files = workflowFiles().map((name) => ({ name, text: read(name) }));
  expect(pullRequestTargetFiles(files, extra.pullRequestTarget)).toEqual([]);
});

test("[PRS-002] rejects a planted pull_request_target workflow", () => {
  const sharedCall = "  review:\n    uses: deriv-com/shared-actions/.github/workflows/review.yml@master\n";
  const files = [
    { name: "planted.yml", text: "on: pull_request_target\njobs: {}\n" },
    { name: "steps.yml", text: "on: pull_request_target\njobs:\n  build:\n    runs-on: x\n    steps:\n      - run: echo hi\n" },
    { name: "mixed.yml", text: `on: pull_request_target\njobs:\n${sharedCall}  build:\n    runs-on: x\n    steps:\n      - run: echo hi\n` },
    { name: "other.yml", text: "on: pull_request_target\njobs:\n  review:\n    uses: deriv-com/other-repo/.github/workflows/review.yml@master\n" },
    { name: "pinned.yml", text: "on: pull_request_target\njobs:\n  review:\n    uses: deriv-com/shared-actions/.github/workflows/review.yml@main\n" },
    { name: "shared.yml", text: `on: pull_request_target\njobs:\n${sharedCall}` },
  ];
  const names = files.map(({ name }) => name);
  expect(pullRequestTargetFiles(files, [])).toEqual(names);
  expect(pullRequestTargetFiles(files, ["shared.yml"])).toEqual(names.filter((name) => name !== "shared.yml"));
});

const SECRET_ALLOWLIST: Record<string, string[]> = {
  ...extra.secretAllowlist,
  "ci.yml": [],
  [DRIFT]: [],
  [E2E]: ["E2E_STAGING_EMAIL", "E2E_STAGING_PASSWORD", "E2E_PRODUCTION_EMAIL", "E2E_PRODUCTION_PASSWORD", "E2E_USER_AGENT"],
  [PUBLISH]: [],
};
const TRACING =
  /\b(?:set|sh|bash|zsh|dash)\b[^\n]*?\s(?:-[A-Za-z]*[xv]|-[A-Za-z]*o\s+(['"]?)(?:xtrace|verbose)\b\1|--(?:verbose|xtrace)\b)|\bSHELLOPTS\b[^\n]*xtrace|\bshopt\b(?=[^\n]*\s-[A-Za-z]*o)(?=[^\n]*\s-[A-Za-z]*s)[^\n]*\bxtrace\b|ACTIONS_(?:STEP|RUNNER)_DEBUG/;
const PS_TRACING = /\bSet-PSDebug\b[^\n]*-Trace(?::\s*|\s+)[12]\b/i;
const tracing = (text: string): boolean => TRACING.test(text) || PS_TRACING.test(text);

/** The workflow:secret pairs that break the allowlist. */
const unlistedSecrets = (name: string, text: string): string[] => unlistedIn(SECRET_ALLOWLIST, name, text);

/** Whether a workflow's YAML passes `secrets: inherit`, comments left out. */
const inheritsSecrets = (text: string): boolean => secretNames(text).some((secret) => /^secrets:\s*inherit$/i.test(secret));

const FORK_SKIP =
  "github.event_name != 'pull_request' || github.event.pull_request.head.repo.full_name == github.repository && github.actor != 'dependabot[bot]'";
const E2E_ENVIRONMENT = "e2e-${{ inputs.environment || 'staging' }}";
const SIGNED_IN_RUN = "npm run test:e2e:signed-in";
const USER_AGENT_GUARD = "user-agent-guard";
const USER_AGENT_GUARD_RUN = 'npx vitest run --config vitest.user-agent.config.ts -t "no file holds its value"';
const USER_AGENT_SECRET = "${{ secrets.E2E_USER_AGENT }}";

/** Whether `step` is e2e.yml's user agent guard, holding only `E2E_USER_AGENT` and only in its own `env`. */
const isUserAgentGuard = (step: { id?: string; run?: string; env?: Record<string, string> }): boolean =>
  step.id === USER_AGENT_GUARD &&
  step.run === USER_AGENT_GUARD_RUN &&
  JSON.stringify(step.env) === JSON.stringify({ E2E_USER_AGENT: USER_AGENT_SECRET }) &&
  secretRefs({ ...step, env: undefined }).length === 0;

/** `job` without its gated step: e2e.yml's `e2e` job without the signed-in step holding only listed secrets, or its `user-agent-guard` job without the guard step, when the job skips forks and runs in the E2E GitHub environment. */
function withoutGatedE2EStep(name: string, jobName: string, job: unknown): unknown {
  const gated = job as Job & { if?: string; environment?: unknown };
  if (name !== E2E || gated.if !== FORK_SKIP || gated.environment !== E2E_ENVIRONMENT) return job;
  const signedIn = (step: NonNullable<Job["steps"]>[number]) =>
    step.run === SIGNED_IN_RUN && secretRefs(step).every((secret) => (SECRET_ALLOWLIST[E2E] ?? []).includes(secret));
  const exempt = jobName === "e2e" ? signedIn : jobName === USER_AGENT_GUARD ? isUserAgentGuard : () => false;
  return { ...gated, steps: gated.steps?.filter((step) => !exempt(step)) };
}

/** The parts of a pull_request workflow (workflow env, defaults or a job) that reference a secret. */
function pullRequestJobSecrets(name: string, text: string): string[] {
  const workflow = parse(text) as Partial<Workflow> & { env?: unknown; defaults?: unknown };
  if (!runsOnPullRequest(workflow.on)) return [];
  const parts: [string, unknown][] = [
    ["workflow env", workflow.env],
    ["workflow defaults", workflow.defaults],
    ...Object.entries(workflow.jobs ?? {}).map(([jobName, job]): [string, unknown] => [`job ${jobName}`, withoutGatedE2EStep(name, jobName, job)]),
  ];
  return parts.filter(([, value]) => value !== undefined && secretRefs(value).length > 0).map(([part]) => `${name}: ${part}`);
}

/** The workflow files `allowlist` doesn't list. */
const unlistedWorkflows = (names: string[], allowlist: Record<string, string[]> = SECRET_ALLOWLIST): string[] =>
  names.filter((name) => !(name in allowlist));

/** The workflows not on the allowlist and the secrets each file references outside its own list. */
const allowlistProblems = (workflows: Record<string, string>): string[] => [
  ...unlistedWorkflows(Object.keys(workflows)).map((name) => `${name}: not on the allowlist`),
  ...Object.entries(workflows).flatMap(([name, text]) => unlistedSecrets(name, text)),
];

test("[PRS-001] every workflow is listed and references only its own secrets", () => {
  expect(allowlistProblems(Object.fromEntries(workflowFiles().map((name) => [name, read(name)])))).toEqual([]);
  expect(workflowFiles()).toEqual(Object.keys(SECRET_ALLOWLIST).sort());
  for (const [name, listed] of Object.entries(SECRET_ALLOWLIST)) {
    expect([...new Set(secretNames(read(name)))].sort(), name).toEqual([...listed].sort());
  }
});

test("[PRS-001] no workflow passes secrets: inherit", () => {
  for (const name of workflowFiles()) expect(inheritsSecrets(read(name)), name).toBe(false);
});

describe("[PRS-001] the secret allowlist", () => {
  test("[PRS-001] rejects a secret in another workflow", () => {
    const text = "jobs:\n  verify:\n    steps:\n      - run: x\n        env:\n          TOKEN: ${{ secrets.SOME_TOKEN }}\n";
    expect(unlistedSecrets("ci.yml", text)).toEqual(["ci.yml: SOME_TOKEN"]);
  });

  test("[PRS-001] A third secret in the E2E workflow fails", () => {
    const text = read(E2E).replace('E2E_SKIP_BUILD: "1"\n', 'E2E_SKIP_BUILD: "1"\n          NPM: ${{ secrets.NPM_TOKEN }}\n');
    expect(unlistedSecrets(E2E, text)).toEqual([`${E2E}: NPM_TOKEN`]);
  });

  test("[PRS-001] refuses a workflow that isn't listed, a shared-actions call included, and secrets: inherit there", () => {
    const call = "uses: deriv-com/shared-actions/.github/workflows/review.yml@master";
    const planted = `on: push\njobs:\n  review:\n    ${call}\n    secrets:\n      K: \${{ secrets.NPM_TOKEN }}\n`;
    expect(unlistedWorkflows(["planted.yml", "ci.yml", PUBLISH])).toEqual(["planted.yml"]);
    expect(allowlistProblems({ "planted.yml": planted })).toEqual(["planted.yml: not on the allowlist", "planted.yml: NPM_TOKEN"]);
    const inherited = `on: push\njobs:\n  review:\n    ${call}\n    secrets: inherit\n`;
    expect(allowlistProblems({ "planted.yml": inherited })).toEqual(["planted.yml: not on the allowlist", "planted.yml: secrets: inherit"]);
    expect(inheritsSecrets(inherited)).toBe(true);
    expect(inheritsSecrets(planted)).toBe(false);
  });

  test("[PRS-001] rejects a second secret in the publish workflow", () => {
    const text = `${read(PUBLISH)}env:\n  OTHER: \${{ secrets.OTHER_KEY }}\n`;
    expect(unlistedSecrets(PUBLISH, text)).toEqual([`${PUBLISH}: OTHER_KEY`]);
  });

  test("[PRS-001] rejects NPM_TOKEN in another workflow", () => {
    const text = "jobs:\n  verify:\n    steps:\n      - run: x\n        env:\n          NODE_AUTH_TOKEN: ${{ secrets.NPM_TOKEN }}\n";
    expect(unlistedSecrets("ci.yml", text)).toEqual(["ci.yml: NPM_TOKEN"]);
  });

  test.each([
    ["${{ secrets['SOME_TOKEN'] }}", "secrets["],
    ["${{ toJSON(secrets) }}", "toJSON(secrets)"],
    ["${{ toJSON( secrets ) }}", "toJSON( secrets )"],
    ["${{ SECRETS.PROD_KEY }}", "PROD_KEY"],
    ["${{ Secrets['K'] }}", "Secrets["],
    ["${{ toJson(secrets) }}", "toJson(secrets)"],
    ["${{ format('{0}', secrets) }}", "secrets"],
  ])("[PRS-001] rejects %s in another workflow", (value, found) => {
    expect(unlistedSecrets("ci.yml", `env:\n  X: ${value}\n`)).toEqual([`ci.yml: ${found}`]);
  });

  test("[PRS-001] rejects secrets: inherit", () => {
    const text = "jobs:\n  call:\n    uses: o/r/.github/workflows/w.yml@x\n    secrets: inherit\n";
    expect(unlistedSecrets("ci.yml", text)).toEqual(["ci.yml: secrets: inherit"]);
  });

  test("[PRS-001] allows github.token", () => {
    expect(unlistedSecrets("ci.yml", "env:\n  GH_TOKEN: ${{ github.token }}\n")).toEqual([]);
  });

  test("[PRS-001] allows a secrets: mapping key with listed secrets", () => {
    const text = [
      "jobs:",
      "  publish:",
      "    uses: o/r/.github/workflows/w.yml@x",
      "    secrets:",
      "      E2E_USER_AGENT: ${{ secrets.E2E_USER_AGENT }}",
      "",
    ].join("\n");
    expect(unlistedSecrets(E2E, text)).toEqual([]);
  });

  test("[PRS-001] allows the word secrets outside an expression", () => {
    expect(unlistedSecrets("ci.yml", 'jobs:\n  build:\n    steps:\n      - run: echo "no secrets here"\n')).toEqual([]);
  });
});

test("[PRS-002] no pull_request job references a secret", () => {
  const found = workflowFiles().flatMap((name) => pullRequestJobSecrets(name, read(name)));
  expect(found).toEqual([]);
});

describe("[PRS-002] pull_request jobs", () => {
  test("[PRS-002] rejects a secret in a step's env", () => {
    const text = [
      "on: pull_request",
      "jobs:",
      "  build:",
      "    steps:",
      "      - run: echo hi",
      "        env:",
      "          X: ${{ secrets.ANY_NAME }}",
      "",
    ].join("\n");
    expect(pullRequestJobSecrets("planted.yml", text)).toEqual(["planted.yml: job build"]);
  });

  test("[PRS-002] rejects a secret in a job's secrets mapping", () => {
    const text =
      "on:\n  pull_request:\n    types: [opened]\njobs:\n  call:\n    uses: o/r/.github/workflows/w.yml@x\n    secrets:\n      K: ${{ secrets.K }}\n";
    expect(pullRequestJobSecrets("planted.yml", text)).toEqual(["planted.yml: job call"]);
  });

  test.each([
    "secrets: inherit",
    "with:\n      payload: ${{ secrets['K'] }}",
    "with:\n      payload: ${{ toJSON(secrets) }}",
    "env:\n      ALL: ${{ toJson(secrets) }}",
  ])("[PRS-002] rejects a job with %j", (fragment) => {
    const text = `on: pull_request\njobs:\n  call:\n    uses: o/r/.github/workflows/w.yml@x\n    ${fragment}\n`;
    expect(pullRequestJobSecrets("planted.yml", text)).toEqual(["planted.yml: job call"]);
  });

  test("[PRS-002] rejects a secret in the workflow-level env", () => {
    const text = "on: pull_request\nenv:\n  X: ${{ secrets.K }}\njobs:\n  build:\n    steps:\n      - run: echo hi\n";
    expect(pullRequestJobSecrets("planted.yml", text)).toEqual(["planted.yml: workflow env"]);
  });

  test("[PRS-002] rejects a secret in the workflow-level defaults", () => {
    const text = "on: pull_request\ndefaults:\n  run:\n    shell: ${{ secrets.K }}\njobs:\n  build:\n    steps:\n      - run: echo hi\n";
    expect(pullRequestJobSecrets("planted.yml", text)).toEqual(["planted.yml: workflow defaults"]);
  });

  test("[PRS-002] rejects a secret in the env of a workflow with no jobs", () => {
    const text = "on: pull_request\nenv:\n  X: ${{ secrets.K }}\n";
    expect(pullRequestJobSecrets("planted.yml", text)).toEqual(["planted.yml: workflow env"]);
  });

  test("[PRS-002] The E2E job passes", () => {
    expect(runsOnPullRequest(load(E2E).on)).toBe(true);
    expect(pullRequestJobSecrets(E2E, read(E2E))).toEqual([]);
  });

  test("[PRS-002] An ungated E2E job fails", () => {
    const text = read(E2E);
    const forks = text.replace(`if: ${FORK_SKIP}`, "if: true");
    const environment = text.replace(`environment: ${E2E_ENVIRONMENT}`, "environment: other");
    const build = text.replace(
      "DERIV_CLI_ENV: ${{ env.TARGET }}\n",
      "DERIV_CLI_ENV: ${{ env.TARGET }}\n          X: ${{ secrets.E2E_STAGING_EMAIL }}\n",
    );
    const other = text.replace("E2E_SUITE: ${{ env.SUITE }}", "E2E_SUITE: ${{ secrets.OTHER_KEY }}");
    for (const planted of [forks, environment, build, other]) {
      expect(planted).not.toBe(text);
      expect(pullRequestJobSecrets(E2E, planted)).toEqual([`${E2E}: job e2e`]);
    }
    const guardJob = text.slice(text.indexOf(`  ${USER_AGENT_GUARD}:\n`));
    const guard = text.replace(
      `E2E_USER_AGENT: ${USER_AGENT_SECRET}\n        run:`,
      `E2E_USER_AGENT: ${USER_AGENT_SECRET}\n          E2E_EMAIL: \${{ secrets.E2E_STAGING_EMAIL }}\n        run:`,
    );
    const guardForks = text.replace(guardJob, guardJob.replace(`if: ${FORK_SKIP}`, "if: true"));
    const guardEnvironment = text.replace(guardJob, guardJob.replace(`environment: ${E2E_ENVIRONMENT}`, "environment: other"));
    const guardInstall = text.replace(
      guardJob,
      guardJob.replace("run: npm ci --ignore-scripts", "run: npm ci --ignore-scripts\n        env:\n          X: ${{ secrets.E2E_USER_AGENT }}"),
    );
    for (const planted of [guard, guardForks, guardEnvironment, guardInstall]) {
      expect(planted).not.toBe(text);
      expect(pullRequestJobSecrets(E2E, planted)).toEqual([`${E2E}: job ${USER_AGENT_GUARD}`]);
    }
    expect(pullRequestJobSecrets("planted.yml", text)).toEqual(["planted.yml: job e2e", `planted.yml: job ${USER_AGENT_GUARD}`]);
  });
});

test("[PRS-003] no workflow turns on tracing", () => {
  for (const name of workflowFiles()) expect(tracing(read(name)), name).toBe(false);
});

describe("[PRS-003] the tracing check", () => {
  test.each([
    "run: |\n  set -x\n  echo hi",
    "run: |\n  set -euxo pipefail",
    "run: set -o xtrace",
    "shell: bash -x {0}",
    "run: sh -x script.sh",
    "run: |\n  set -e -x",
    "run: |\n  set -o errexit -o xtrace",
    "shell: bash -e -x {0}",
    "env:\n  ACTIONS_STEP_DEBUG: true",
    "env:\n  ACTIONS_RUNNER_DEBUG: true",
    "shell: bash -o xtrace {0}",
    "env:\n  SHELLOPTS: xtrace",
    "run: shopt -os xtrace",
    "run: shopt -o -s xtrace",
    "run: |\n  set -v",
    "run: set -o verbose",
    "shell: zsh -x {0}",
    "run: dash -x script.sh",
    "run: set -euo xtrace",
    "shell: bash -eo xtrace {0}",
    "shell: bash --verbose {0}",
    "run: bash --xtrace script.sh",
    "run: Set-PSDebug -Trace 1",
    "run: Set-PSDebug -Trace 2",
    "run: set-psdebug -trace 1",
    "run: Set-PSDebug -Trace:1",
    "run: Set-PSDebug -Trace:2",
    "run: set -o 'xtrace'",
    'run: set -o "verbose"',
    "run: set -euo 'xtrace'",
  ])("[PRS-003] rejects %j", (text) => {
    expect(tracing(text)).toBe(true);
  });

  test.each(["run: |\n  set -euo pipefail", "run: |\n  set -o pipefail", "run: Set-PSDebug -Trace 0", "run: Set-PSDebug -Trace:0"])(
    "[PRS-003] allows %j",
    (text) => {
      expect(tracing(text)).toBe(false);
    },
  );
});

test("every workflow declares its token permissions", () => {
  // A top-level permissions block, or one on every job, so no job gets the default.
  for (const name of workflowFiles()) {
    const workflow = load(name);
    if ("permissions" in workflow) continue;
    for (const [jobName, job] of Object.entries(workflow.jobs)) {
      expect(job, `${name}: job ${jobName}`).toHaveProperty("permissions");
    }
  }
});

test("[FMT-006] CI runs format:check after lint and before the tests", () => {
  const steps = load("ci.yml").jobs.verify!.steps ?? [];
  const runs = steps.flatMap((step) => (step.run ? [step.run] : []));
  expect(runs).toEqual(["npm ci", "npm run type-check", "npm run lint", "npm run format:check", "npm test"]);
});

describe("the secrets scan job", () => {
  const job = () => load("ci.yml").jobs["secrets-scan"];
  const scanStep = () => job()?.steps?.find((step) => step.run?.includes("gitleaks"));

  test("[PRS-006] exists apart from verify", () => {
    expect(job()).toBeDefined();
  });

  test("[PRS-006] runs on every CI trigger and fails the run on a finding", () => {
    expect(load("ci.yml").on).toEqual({ pull_request: null, push: { branches: ["master"] } });
    expect(job()).not.toHaveProperty("if");
    expect(job()).not.toHaveProperty("continue-on-error");
    expect(job()).not.toHaveProperty("needs");
    expect(scanStep()).toBeDefined();
    expect(scanStep()).not.toHaveProperty("if");
    expect(scanStep()).not.toHaveProperty("continue-on-error");
  });

  test("[PRS-006] checks out the full history without persisting a token", () => {
    const checkout = job()?.steps?.find((step) => step.uses?.startsWith("actions/checkout@"));
    expect(checkout?.with).toEqual({ "fetch-depth": 0, "persist-credentials": false });
  });

  test("[PRS-006] runs a pinned, checksum-checked gitleaks over every commit with redacted, verbose output", () => {
    const run = scanStep()?.run ?? "";
    expect(run).toContain("set -euo pipefail");
    expect(run).not.toContain("set +e");
    const invocations = run.split("\n").filter((line) => line.includes('gitleaks" '));
    expect(invocations.map((line) => line.trim())).toEqual([
      '"$RUNNER_TEMP/gitleaks" git --redact --verbose --ignore-gitleaks-allow --no-banner --exit-code 1 .',
    ]);
    expect(run.match(/\bVERSION=\d+\.\d+\.\d+\b/g)).toHaveLength(1);
    expect(run.match(/\bSHA256=[0-9a-f]{64}\b/g)).toHaveLength(1);
    expect(run).toContain("sha256sum -c");
    expect(run.indexOf("sha256sum -c")).toBeLessThan(run.indexOf("tar -x"));
    expect(run).toContain('gitleaks" git --redact --verbose');
    expect(run).toContain("--ignore-gitleaks-allow");
    expect(run).toContain("--exit-code 1");
  });

  test("[PRS-006] uses only the read-only token and no secrets", () => {
    expect(load("ci.yml").permissions).toEqual({ contents: "read" });
    expect(job()).not.toHaveProperty("permissions");
    expect(secretRefs(job() ?? {})).toEqual([]);
  });

  const gitleaksConfig = (): string => readFileSync(new URL("../.gitleaks.toml", import.meta.url), "utf8");
  const ruleBlock = (id: string): string =>
    gitleaksConfig()
      .split(/^\[\[rules\]\]\s*$/m)
      .slice(1)
      .find((block) => new RegExp(`^id\\s*=\\s*"${id}"\\s*$`, "m").test(block)) ?? "";
  const ruleRegex = (id: string): RegExp => {
    const rule = ruleBlock(id);
    const source = /^regex\s*=\s*'''(.*)'''\s*$/m.exec(rule)?.[1];
    expect(source, `rule ${id}`).toBeDefined();
    expect(rule).toMatch(/^secretGroup\s*=\s*1\s*$/m);
    return new RegExp(source ?? "");
  };
  const stringArray = (section: string, key: string): string[] => {
    const start = new RegExp(`^${key}\\s*=\\s*\\[`, "m").exec(section);
    expect(start, `${key} array`).not.toBeNull();
    const rest = section.slice((start?.index ?? 0) + (start?.[0].length ?? 0));
    const body = rest.slice(0, /^\]\s*$/m.exec(rest)?.index ?? rest.length);
    const items = [...body.matchAll(/'''(.*?)'''/g)].map((match) => match[1] ?? "");
    expect(
      body
        .replace(/'''.*?'''/g, "")
        .replace(/#[^\n]*/g, "")
        .replace(/[\s,]/g, ""),
    ).toBe("");
    return items;
  };
  const ACCOUNT_ID_ALLOWED_REGEXES = ["^[A-Z]{3}9000000[0-9]$", "^(?:ROT900000(?:17|98|99)|DOT9(?:0004580|9999999))$"];
  const ACCOUNT_ID_ALLOWED_PATHS = ["^schemas/", "^tests/fixtures/schemas/"];

  test("[PRS-006] .gitleaks.toml extends the default rules and allowlists only known fakes for deriv-account-id", () => {
    const text = gitleaksConfig();
    expect(text).toMatch(/^\[extend\]\s*\n(?:[^[\n][^\n]*\n|\n)*?useDefault\s*=\s*true\s*$/m);
    const tables = text.match(/^\s*\[\[?(?:[\w.]+\.)?allowlists?\]\]?/gm) ?? [];
    expect(tables.map((table) => table.trim())).toEqual(["[[rules.allowlists]]"]);
    expect(text).not.toMatch(/^\s*(?:disabledRules|allowlists?|stopwords)\s*=/m);
    expect(text).not.toMatch(/[{,]\s*(?:disabledRules|allowlists?|stopwords)\s*=/);
    expect(ruleBlock("deriv-pat")).not.toContain("allowlist");
    expect(ruleBlock("deriv-ory-access-token")).not.toContain("allowlist");
    const block = ruleBlock("deriv-account-id");
    const allowlist = block.slice(block.indexOf("[[rules.allowlists]]"));
    expect(block).toContain("[[rules.allowlists]]");
    expect(allowlist).toMatch(/^condition\s*=\s*"OR"\s*$/m);
    expect(allowlist).toMatch(/^regexTarget\s*=\s*"secret"\s*$/m);
    expect(stringArray(allowlist, "regexes")).toEqual(ACCOUNT_ID_ALLOWED_REGEXES);
    expect(stringArray(allowlist, "paths")).toEqual(ACCOUNT_ID_ALLOWED_PATHS);
    expect(
      allowlist
        .replace(/^#[^\n]*$/gm, "")
        .match(/^\s*\w+\s*=/gm)
        ?.map((key) => key.replace(/[\s=]/g, "")),
    ).toEqual(["condition", "regexTarget", "regexes", "paths"]);
  });

  test("[PRS-006] .gitleaks.toml catches a real-looking account ID in history", () => {
    const regex = ruleRegex("deriv-account-id");
    expect(ruleBlock("deriv-account-id")).not.toMatch(/^keywords\s*=/m);
    const global = new RegExp(regex.source, "g");
    const ids = (text: string): string[] => [...text.matchAll(global)].map((match) => match[1] ?? "");
    const id = "ROT" + "12345678";
    const other = "DOT" + "87654321";
    const placeholder = "ROT" + "90000002";
    expect(ids(`x ${id}`)).toEqual([id]);
    expect(ids(`loginid_${id}`)).toEqual([id]);
    expect(ids(`_${id}_`)).toEqual([id]);
    expect(ids(id)).toEqual([id]);
    expect(ids(`a\n${id}\nb`)).toEqual([id]);
    expect(ids(`loginid: ${id}`)).toEqual([id]);
    expect(ids(`${placeholder} ${id}`)).toEqual([placeholder, id]);
    expect(ids(`x ${placeholder},${id} y`)).toEqual([placeholder, id]);
    expect(ids(`${id} ${other}`)).toEqual([id, other]);
    expect(ids(`A${id}`)).toEqual([]);
    expect(ids(`${id}9`)).toEqual([]);
    expect("ROTX" + "123456789").not.toMatch(regex);
    expect("rot" + "12345678").not.toMatch(regex);
    expect("ROT" + "123456789").not.toMatch(regex);
  });

  test("[PRS-006] the deriv-account-id allowlist accepts only the placeholder form and the five named fakes", () => {
    const [placeholder = "", fakes = ""] = ACCOUNT_ID_ALLOWED_REGEXES.map((source) => new RegExp(source));
    expect("ROT" + "90000002").toMatch(placeholder);
    expect("ROT" + "12345678").not.toMatch(placeholder);
    for (const id of ["ROT" + "90000017", "ROT" + "90000098", "ROT" + "90000099", "DOT" + "99999999", "DOT" + "90004580"]) {
      expect(id).toMatch(fakes);
    }
    for (const id of ["ROT" + "12345678", "ROT" + "90000018", "ROT" + "90000097", "DOT" + "90000017", "ROT" + "900000170"]) {
      expect(id).not.toMatch(fakes);
    }
  });

  test.each(["pat_", "ory_at_"])("[PRS-006] .gitleaks.toml catches a %s token in history", (prefix) => {
    const regex = ruleRegex(prefix === "pat_" ? "deriv-pat" : "deriv-ory-access-token");
    const body = "a1B2_-".repeat(4);
    expect(`x ${prefix}${body}`).toMatch(regex);
    expect(`access_${prefix}${body}`).toMatch(regex);
    expect(`X${prefix}${body}`).not.toMatch(regex);
    expect(prefix + "a".repeat(8)).not.toMatch(regex);
    expect(`x ${prefix}${"a1B2".repeat(4)}`).toMatch(regex);
    expect(`x ${prefix}${"a1B2_".repeat(3)}`).not.toMatch(regex);
    expect("9" + prefix + body).not.toMatch(regex);
  });
});

const ciNodes = (): string[] => (load("ci.yml").jobs.verify as { strategy: { matrix: { node: string[] } } }).strategy.matrix.node;

// Each `||` alternative of `engines.node` must be `^X.Y.Z` or `>=X.Y.Z`; its
// lower bound is X.Y.Z. Returns null for a part in any other form.
const lowerBound = (range: string): string | null => /^(?:\^|>=)(\d+\.\d+\.\d+)$/.exec(range.trim())?.[1] ?? null;

test("engines lower bounds are read from every range", () => {
  expect(lowerBound("^22.24.0")).toBe("22.24.0");
  expect(lowerBound(">=24.24.0")).toBe("24.24.0");
  expect(lowerBound("22")).toBeNull();
  expect(lowerBound("~22.24.0")).toBeNull();
});

test("CI tests the lowest Node of each range package.json supports", () => {
  // Each `engines` lower bound must be in the matrix: a bare "22" would resolve
  // to the newest 22.x and leave the floor itself untested.
  const pkg = readJson<{ engines: { node: string } }>("../package.json");
  const parts = pkg.engines.node.split("||");
  const floors = parts.map(lowerBound);
  expect(floors, `every part of "${pkg.engines.node}" must be ^X.Y.Z or >=X.Y.Z`).not.toContain(null);
  for (const floor of floors) expect(ciNodes()).toContain(floor);
});

test("the Node 26 floor is 26.15.1, the first release without CVE-2026-143945", () => {
  // 26.15.0 and earlier have the JSON.parse memory corruption; 22.24.0 and 24.24.0 are not affected.
  const pkg = readJson<{ engines: { node: string } }>("../package.json");
  const node26 = pkg.engines.node
    .split("||")
    .map(lowerBound)
    .filter((floor) => floor?.startsWith("26."));
  expect(node26).toEqual(["26.15.1"]);
});

test("CI tests the dev Node pinned in .nvmrc", () => {
  // Bumping .nvmrc alone would otherwise leave CI on the old dev version.
  const nvmrc = readFileSync(new URL("../.nvmrc", import.meta.url), "utf8").trim();
  expect(ciNodes()).toContain(nvmrc);
});

type Dependabot = {
  version: number;
  updates: {
    "package-ecosystem": string;
    directory: string;
    ignore?: { "dependency-name": string; "update-types"?: string[] }[];
  }[];
};
const dependabot = (): Dependabot => parse(readFileSync(new URL("../.github/dependabot.yml", import.meta.url), "utf8")) as Dependabot;

test("Dependabot covers github-actions and npm", () => {
  // Membership, not an exact set, so a later change can add another ecosystem.
  const config = dependabot();
  expect(config.version).toBe(2);
  const ecosystems = config.updates.map((u) => `${u["package-ecosystem"]} ${u.directory}`);
  expect(ecosystems).toEqual(expect.arrayContaining(["github-actions /", "npm /"]));
});

test("Dependabot keeps @types/node on the engines floor's major", () => {
  // A major bump would let code using newer Node APIs type-check on the floor.
  const npm = dependabot().updates.find((u) => u["package-ecosystem"] === "npm");
  expect(npm?.ignore).toContainEqual({
    "dependency-name": "@types/node",
    "update-types": ["version-update:semver-major"],
  });
});

describe("the schemas drift workflow", () => {
  const DEFAULT_BRANCH = "github.ref == format('refs/heads/{0}', github.event.repository.default_branch)";
  const workflow = () => load(DRIFT) as Workflow & { name: string; on: Record<string, unknown>; concurrency: unknown };
  const job = () => {
    const jobs = Object.values(workflow().jobs);
    expect(jobs).toHaveLength(1);
    return jobs[0]! as Job & { "runs-on": string; "timeout-minutes": number };
  };
  const steps = () => job().steps ?? [];
  const runs = () => steps().flatMap((step) => (step.run ? [step.run] : []));
  const fileStep = () => steps().find((step) => step.run?.includes("gh issue create"));
  const closeStep = () => steps().find((step) => step.run?.includes("gh issue close"));

  test("[SCH-007] runs daily and by hand, one run per ref at a time", () => {
    expect(workflow().name).toBe("Schemas drift check");
    expect(workflow().on).toEqual({ schedule: [{ cron: "17 6 * * *" }], workflow_dispatch: null });
    expect(workflow().concurrency).toEqual({ group: "schemas-drift-${{ github.ref }}", "cancel-in-progress": false });
    expect(job()["runs-on"]).toBe("ubuntu-latest");
    expect(job()["timeout-minutes"]).toBe(10);
  });

  test("[SCH-007] uses only GITHUB_TOKEN, limited to reading contents and writing issues", () => {
    expect(workflow()).not.toHaveProperty("permissions");
    expect(job().permissions).toEqual({ contents: "read", issues: "write" });
    expect(read(DRIFT)).not.toContain("secrets.");
    expect(read(DRIFT)).not.toContain(["create", "github", "app", "token"].join("-"));
  });

  test("[SCH-007] checks out without persisting a token and installs no dependencies", () => {
    const checkout = steps().find((step) => step.uses?.startsWith("actions/checkout@"));
    expect(checkout?.with).toEqual({ "persist-credentials": false });
    const setupNode = steps().find((step) => step.uses?.startsWith("actions/setup-node@"));
    expect(setupNode?.with).toEqual({ "node-version-file": ".nvmrc" });
    for (const run of runs()) expect(run).not.toMatch(/\bnpm (?:ci|install|i)\b/);
  });

  test("[SCH-007] runs the check with GITHUB_TOKEN and saves its output", () => {
    const check = steps().find((step) => step.id === "check");
    expect(check?.env).toEqual({ GH_TOKEN: "${{ github.token }}" });
    expect(check?.run).toContain("set -o pipefail");
    expect(check?.run).toContain('node scripts/sync-schemas.mjs --check 2>&1 | tee "$RUNNER_TEMP/schemas-drift.log"');
  });

  test("[SCH-007] files or updates one issue on a red default-branch run", () => {
    const step = fileStep();
    expect(step?.if?.replace(/\s+/g, " ").trim()).toBe(`failure() && steps.check.outcome == 'failure' && ${DEFAULT_BRANCH}`);
    expect(step?.env?.GH_TOKEN).toBe("${{ github.token }}");
    expect(job().env).toEqual({ DRIFT_LABEL: "schemas-drift" });
    const run = step?.run ?? "";
    expect(run).toContain(
      "gh issue list --state open --limit 200 --json number,title,labels --jq 'map(select(any(.labels[]; .name == env.DRIFT_LABEL)))",
    );
    expect(run).not.toContain("--search");
    expect(run).not.toContain("DRIFT_ISSUE_TITLE");
    expect(run).not.toContain(".title ==");
    expect(run).not.toContain("gh issue view");
    expect(run.match(/gh issue edit /g)).toEqual(["gh issue edit "]);
    expect(run).toContain('--body-file "$BODY"');
    expect(run).toContain('gh issue create --title "$TITLE" --label "$DRIFT_LABEL" --body-file "$BODY"');
    expect(run).not.toMatch(/--body\s/);
    expect(run).toContain('BODY="$RUNNER_TEMP/');
    expect(run).toContain("$RUN_URL");
    expect(run).toContain(
      "Run `npm run sync-schemas`, review the diff, update `schemas/confirmed.json` if a confirmed call lost its schema, and open a pull request that closes this issue.",
    );
  });

  test("[SCH-013] creates the schemas-drift label before looking for the issue", () => {
    const run = fileStep()?.run ?? "";
    const label = /^\s*gh label create "\$DRIFT_LABEL" --force\b.*$/m.exec(run)?.[0] ?? "";
    expect(label).toContain("--color ");
    expect(label).toContain("--description ");
    expect(run.indexOf(label)).toBeLessThan(run.indexOf("gh issue list"));
  });

  const between = (name: string): string => {
    const lines = (fileStep()?.run ?? "").split("\n");
    const start = lines.findIndex((line) => line.trim() === `# ${name}:start`);
    const end = lines.findIndex((line) => line.trim() === `# ${name}:end`);
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    return lines.slice(start + 1, end).join("\n");
  };

  const title = (log: string | undefined): string => {
    const dir = mkdtempSync(join(tmpdir(), "deriv-drift-"));
    try {
      const file = join(dir, "schemas-drift.log");
      if (log !== undefined) writeFileSync(file, log);
      const script = `set -euo pipefail\n${between("drift-title")}\nprintf '%s' "$TITLE"`;
      return execFileSync("bash", ["-c", script], { env: { PATH: process.env.PATH, LOG: file }, encoding: "utf8" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  const update = (current: string, tag: string, newTitle: string): string[] => {
    const dir = mkdtempSync(join(tmpdir(), "deriv-drift-"));
    try {
      const calls = join(dir, "calls");
      writeFileSync(calls, "");
      const script = ["set -euo pipefail", `gh() { printf '%s\\n' "$*" >> "$CALLS"; }`, "NUMBER=7; BODY=body.md", between("drift-update")].join("\n");
      execFileSync("bash", ["-c", script], {
        env: { PATH: process.env.PATH, CALLS: calls, CURRENT: current, TAG: tag, TITLE: newTitle },
        encoding: "utf8",
      });
      return readFileSync(calls, "utf8").split("\n").filter(Boolean);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  const BODY_EDIT = "issue edit 7 --body-file body.md";

  describe("[SCH-013] titles the issue with the latest release tag", () => {
    const FALLBACK = /^The schemas drift check failed on \d{4}-\d{2}-\d{2}$/;

    test.each<[string, string | undefined, string | RegExp]>([
      [
        "the behind message",
        "The pinned schemas (production_v20261110_0) are behind the latest release (production_v20261119_0). Run `npm run sync-schemas` and open a pull request.\n",
        "API schemas are behind production_v20261119_0",
      ],
      [
        "the republished message",
        "The latest release production_v20261119_0 was republished with a different schemas.zip (pinned SHA-256 aa, latest bb). Check the release, then run `npm run sync-schemas` and open a pull request.\n",
        /^API schemas republished on \d{4}-\d{2}-\d{2}: production_v20261119_0$/,
      ],
      ["an empty log", "", FALLBACK],
      ["a missing log", undefined, FALLBACK],
      ["a gh error", "gh: Could not resolve to a Repository with the name 'deriv-com/deriv-api-schemas'. (HTTP 404)\n", FALLBACK],
      ["an invalid pinned release.json", "The pinned release.json is invalid. Run `npm run sync-schemas` to reinstall the copy.\n", FALLBACK],
      ["only the pinned tag", "The pinned schemas (production_v20261110_0) failed a check.\n", FALLBACK],
      ["text that isn't a production tag", "Something about the latest release (production_v2026).\n", FALLBACK],
    ])("[SCH-013] %s", (_name, log, expected) => {
      if (typeof expected === "string") expect(title(log)).toBe(expected);
      else expect(title(log)).toMatch(expected);
    });
  });

  test("[SCH-013] replaces the body on update and changes the title only when the whole title differs", () => {
    const run = fileStep()?.run ?? "";
    const update = between("drift-update");
    expect(run).not.toContain("gh issue view");
    expect(run.match(/gh issue edit /g)).toEqual(["gh issue edit "]);
    expect(update).toMatch(/^\s*gh issue edit "\$NUMBER" "\$\{EDIT\[@\]\}"$/m);
    expect(update).toMatch(/^\s*EDIT=\(--body-file "\$BODY"\)$/m);
    expect(update.match(/--title "\$TITLE"/g)).toEqual(['--title "$TITLE"']);
    expect(update).not.toContain('*"$TAG"*');
    expect(run).toContain('gh issue create --title "$TITLE" --label "$DRIFT_LABEL" --body-file "$BODY"');
  });

  describe("[SCH-013] keeps or renames the open issue's title", () => {
    test.each<[string, string, string, string, string | undefined]>([
      [
        "a tagged issue on a later run that names no tag",
        "API schemas are behind production_v20261119_0",
        "",
        "The schemas drift check failed on 2026-11-21",
        undefined,
      ],
      [
        "a behind issue on a newer release",
        "API schemas are behind production_v20261119_0",
        "production_v20261120_0",
        "API schemas are behind production_v20261120_0",
        "API schemas are behind production_v20261120_0",
      ],
      [
        "a republished issue the next day",
        "API schemas republished on 2026-11-20: production_v20261119_0",
        "production_v20261119_0",
        "API schemas republished on 2026-11-21: production_v20261119_0",
        undefined,
      ],
      [
        "a dated fallback issue once a run names a tag",
        "The schemas drift check failed on 2026-11-20",
        "production_v20261119_0",
        "API schemas are behind production_v20261119_0",
        "API schemas are behind production_v20261119_0",
      ],
      [
        "a behind issue whose tag is then republished",
        "API schemas are behind production_v20261119_0",
        "production_v20261119_0",
        "API schemas republished on 2026-11-21: production_v20261119_0",
        "API schemas republished on 2026-11-21: production_v20261119_0",
      ],
      [
        "a title whose tag only starts with the run's tag",
        "API schemas are behind production_v20261119_10",
        "production_v20261119_1",
        "API schemas are behind production_v20261119_1",
        "API schemas are behind production_v20261119_1",
      ],
      [
        "a behind issue on the same release",
        "API schemas are behind production_v20261119_0",
        "production_v20261119_0",
        "API schemas are behind production_v20261119_0",
        undefined,
      ],
      [
        "a republished title whose tag only ends like the run's tag",
        "API schemas republished on 2026-11-20: production_v20261119_10",
        "production_v20261119_1",
        "API schemas republished on 2026-11-21: production_v20261119_1",
        "API schemas republished on 2026-11-21: production_v20261119_1",
      ],
      [
        "a republished issue on a newer release",
        "API schemas republished on 2026-11-20: production_v20261119_0",
        "production_v20261120_0",
        "API schemas are behind production_v20261120_0",
        "API schemas are behind production_v20261120_0",
      ],
    ])("[SCH-013] %s", (_name, current, tag, newTitle, renamed) => {
      expect(update(current, tag, newTitle)).toEqual([renamed === undefined ? BODY_EDIT : `${BODY_EDIT} --title ${renamed}`]);
    });
  });

  test("[SCH-013] keeps the date of the title the workflow gave a republished release", () => {
    const republished = (tag: string): string =>
      title(`The latest release ${tag} was republished with a different schemas.zip (pinned SHA-256 aa, latest bb).\n`);
    const yesterday = republished("production_v20261119_0");
    const day = /\d{4}-\d{2}-\d{2}/.exec(yesterday)?.[0] ?? "";
    expect(day).not.toBe("");
    const today = yesterday.replace(day, day === "2026-11-20" ? "2026-11-21" : "2026-11-20");
    expect(today).not.toBe(yesterday);
    expect(update(yesterday, "production_v20261119_0", today)).toEqual([BODY_EDIT]);
    const other = republished("production_v20261119_10");
    expect(update(yesterday, "production_v20261119_10", other)).toEqual([`${BODY_EDIT} --title ${other}`]);
  });

  test("[SCH-013] reads the open issue's number and title from one lookup", () => {
    const lines = (fileStep()?.run ?? "").split("\n");
    const start = lines.findIndex((l) => l.includes("gh issue list --state open --limit 200 --json number,title,labels "));
    const end = lines.findIndex((l) => /^\s*CURRENT=/.test(l));
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThanOrEqual(start);
    const lookup = (output: string): string => {
      const script = [
        "set -euo pipefail",
        `gh() { printf '%s' "$GH_OUT"; }`,
        ...lines.slice(start, end + 1),
        `printf '%s|%s' "$NUMBER" "$CURRENT"`,
      ].join("\n");
      return execFileSync("bash", ["-c", script], { env: { PATH: process.env.PATH, GH_OUT: output }, encoding: "utf8" });
    };
    expect(lookup("7\tAPI schemas are behind production_v20261119_0\n")).toBe("7|API schemas are behind production_v20261119_0");
    expect(lookup("")).toBe("|");
  });

  test("[SCH-013] the sync's messages still hold the text the title is read from", () => {
    const script = readFileSync(new URL("../scripts/sync-schemas.mjs", import.meta.url), "utf8");
    expect(script).toContain("are behind the latest release (${tag})");
    expect(script).toContain("The latest release ${tag} was republished");
  });

  describe("[SCH-007] finds the open issue by its label after a rename", () => {
    const file = (listed: string): string[] => {
      const dir = mkdtempSync(join(tmpdir(), "deriv-drift-"));
      try {
        const calls = join(dir, "calls");
        writeFileSync(calls, "");
        const script = [
          "set -euo pipefail",
          `gh() { if [ "$1 $2" = "issue list" ]; then printf '%s' "$GH_LIST"; else printf '%s\\n' "$*" >> "$CALLS"; fi; }`,
          between("drift-file"),
        ].join("\n");
        execFileSync("bash", ["-c", script], {
          env: {
            PATH: process.env.PATH,
            CALLS: calls,
            GH_LIST: listed,
            DRIFT_LABEL: "schemas-drift",
            BODY: "body.md",
            TAG: "production_v20261120_0",
            TITLE: "API schemas are behind production_v20261120_0",
          },
          encoding: "utf8",
        });
        return readFileSync(calls, "utf8").split("\n").filter(Boolean);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    };

    test("[SCH-007] edits the labelled issue and files no second one", () => {
      const calls = file("7\tAPI schemas are behind production_v20261110_0\n");
      expect(calls.filter((c) => c.startsWith("issue edit 7 "))).toHaveLength(1);
      expect(calls.filter((c) => c.startsWith("issue create"))).toEqual([]);
    });

    test("[SCH-007] files one issue when none is open", () => {
      const calls = file("");
      expect(calls.filter((c) => c.startsWith("issue create"))).toHaveLength(1);
      expect(calls.filter((c) => c.startsWith("issue edit"))).toEqual([]);
    });
  });

  test("[SCH-007] caps the log and breaks backtick runs in it", () => {
    const run = fileStep()?.run ?? "";
    const limit = Number(/^\s*LIMIT=(\d+)$/m.exec(run)?.[1]);
    expect(limit).toBeGreaterThan(0);
    expect(limit).toBeLessThan(60_000 - 2_000);
    expect(run).toContain('head -c "$LIMIT"');
    expect(run).toContain("sed 's/``*/`/g'");
  });

  test("[SCH-007] closes the issue on a green default-branch run", () => {
    const step = closeStep();
    expect(step?.if?.replace(/\s+/g, " ").trim()).toBe(`success() && ${DEFAULT_BRANCH}`);
    expect(step?.env).toEqual({ GH_TOKEN: "${{ github.token }}" });
    expect(step?.run).toContain(
      "gh issue list --state open --limit 200 --json number,labels --jq 'map(select(any(.labels[]; .name == env.DRIFT_LABEL)))",
    );
    expect(step?.run).not.toContain("--search");
    expect(step?.run).not.toContain("DRIFT_ISSUE_TITLE");
    expect(step?.run).not.toContain(".title ==");
    expect(step?.run).toContain('gh issue close "$NUMBER" --comment "The pinned schemas match the latest release again."');
  });

  test("[SCH-007] never pushes, never touches pull requests and keeps expressions out of run:", () => {
    for (const run of runs()) {
      expect(run).not.toContain("git push");
      expect(run).not.toContain("gh pr");
      expect(run).not.toMatch(/\$\{\{/);
    }
  });

  test("[SCH-007] pins every action to a commit SHA with its version", () => {
    const lines = read(DRIFT)
      .split("\n")
      .filter((line) => USES_LINE.test(line));
    expect(lines).toHaveLength(2);
    for (const line of lines) expect(line).toMatch(/uses: \S+@[0-9a-f]{40} # v\d/);
  });
});

type E2EWorkflow = Workflow & {
  name?: string;
  "run-name"?: string;
  env?: Record<string, string>;
  concurrency?: { group?: string; "cancel-in-progress"?: boolean };
};
type E2EJob = Job & {
  if?: string;
  "timeout-minutes"?: number;
  environment?: unknown;
  "runs-on"?: string;
  needs?: string;
  concurrency?: { group?: string; "cancel-in-progress"?: boolean };
};
const TARGET = "${{ inputs.environment || 'staging' }}";
const SUITE_EXPRESSION = "inputs.test_suite || (github.event_name == 'schedule' && 'regression') || 'smoke'";
const SUITE = `\${{ ${SUITE_EXPRESSION} }}`;
const ENVIRONMENT_INPUT = { type: "choice", options: ["staging", "production"], default: "staging", required: true };
const SUITE_INPUT = { type: "choice", options: ["smoke", "regression"], default: "smoke", required: true };
const PACKAGE_VERSION = "${{ inputs.package_version || '' }}";
const PACKAGE_CLI = "${{ steps.package.outputs.cli }}";
const PUBLIC_IF =
  "${{ !cancelled() && steps.install.outcome == 'success' && (steps.build.outcome == 'success' || steps.package.outcome == 'success') }}";

/** The value a GitHub expression of the form `${{ a && x || b && y || '' }}` takes for the given TARGET, with `values` as the context. */
function evaluateChoice(expression: string, target: string, values: Record<string, string>): string {
  const body = /^\$\{\{\s*(.*?)\s*\}\}$/.exec(expression)?.[1] ?? "";
  for (const branch of body.split("||").map((part) => part.trim())) {
    const pick = /^env\.TARGET == '(\w+)' && ([\w.]+)$/.exec(branch);
    if (pick && pick[1] === target && values[pick[2] as string]) return values[pick[2] as string] as string;
    if (branch === "''") return "";
  }
  return "";
}

/** The suite `SUITE_EXPRESSION` resolves to for a run started by `event`, with `input` as `inputs.test_suite`. */
function evaluateSuite(expression: string, event: string, input: string): string {
  const match = /^inputs\.test_suite \|\| \(github\.event_name == '(\w+)' && '(\w+)'\) \|\| '(\w+)'$/.exec(expression);
  if (!match) return "";
  if (input) return input;
  return event === match[1] ? (match[2] as string) : (match[3] as string);
}

/** Vitest's default limits for a test with none (both E2E configs set `testTimeout: 60_000`) and for a hook with none. */
const VITEST_TEST_TIMEOUT_MS = 60_000;
const VITEST_HOOK_TIMEOUT_MS = 10_000;
/** The signed-in config's `teardownTimeout`, the logout after the suites. */
const E2E_TEARDOWN_MS = 60_000;
/** The job's setup before the suites: npm ci, the Playwright install and the build. */
const E2E_SETUP_MS = 10 * 60_000;
const NAMED_LIMITS_MS: Record<string, number> = {
  ACCOUNT_LIST_RETRY_MS,
  CANCEL_GAP_MS,
  CONTRACT_CHANGE_GAP_MS,
  LEFTOVERS_HOOK_MS,
  LOGIN_TIMEOUT_MS,
  RATE_LIMIT_WAIT_MS,
  SAME_START_RETRY_MS,
  SELLABLE_WAIT_MS,
  TOO_FREQUENT_RETRY_MS,
};

/** The time limit `expression`, a test's or hook's last argument, gives: a number, a named limit, or `timeoutFor(...)` of them. */
function timeLimitMs(expression: string, local: Record<string, number>): number {
  const value = (text: string): number => {
    if (/^[\d_]+$/.test(text)) return Number(text.replaceAll("_", ""));
    const named = local[text] ?? NAMED_LIMITS_MS[text];
    if (named === undefined) throw new Error(`unknown time limit ${text}`);
    return named;
  };
  const sum = (text: string): number => text.split(" + ").reduce((total, part) => total + value(part), 0);
  const call = /^timeoutFor\(([\w]+)(?:, ([\w]+(?: \+ [\w]+)*))?\)$/.exec(expression);
  if (call) return timeoutFor(value(call[1] as string), call[2] === undefined ? 0 : sum(call[2]));
  return sum(expression);
}

/** One test or hook in an E2E file: its kind, its name (a test's), and its time limit. */
interface TimedBlock {
  kind: "test" | "hook" | "each";
  name?: string;
  limitMs: number;
}

/** Every test and hook in `source`, an E2E file, each closing at its opening line's indent. */
function timedBlocks(source: string): TimedBlock[] {
  const lines = source.split("\n");
  const local = Object.fromEntries(
    [...source.matchAll(/^const (\w+_MS) = ([\d_]+);$/gm)].map((match) => [match[1] as string, Number((match[2] as string).replaceAll("_", ""))]),
  );
  const blocks: TimedBlock[] = [];
  lines.forEach((line, index) => {
    const open = /^( *)(test|it|beforeAll|afterAll|beforeEach|afterEach)(?:\.skipIf\(.*?\))?\((?:"([^"]*)"|'([^']*)')?/.exec(line);
    if (!open) return;
    const indent = open[1] as string;
    const fn = open[2] as string;
    const hook = !["test", "it"].includes(fn);
    const titled = open[3] ?? open[4] ?? undefined;
    const wrappedTitle = /^ *(?:"([^"]*)"|'([^']*)'),$/.exec(line.endsWith("(") ? (lines[index + 1] ?? "") : "");
    const name = titled ?? wrappedTitle?.[1] ?? wrappedTitle?.[2];
    const closingAt = line.endsWith(");")
      ? index
      : lines.findIndex((next, at) => at > index && (next === `${indent});` || (next.startsWith(`${indent}}`) && next.endsWith(");"))));
    if (closingAt === -1) throw new Error(`no end for ${fn}(`);
    const closing = lines[closingAt] as string;
    const lastArgument = /^ *(.+),$/.exec(lines[closingAt - 1] ?? "")?.[1];
    const limit = closing === `${indent});` ? (lastArgument?.startsWith("}") ? undefined : lastArgument) : /^ *}, (.+)\);$/.exec(closing)?.[1];
    const limitMs = limit === undefined ? (hook ? VITEST_HOOK_TIMEOUT_MS : VITEST_TEST_TIMEOUT_MS) : timeLimitMs(limit, local);
    const kind = !hook ? "test" : ["beforeEach", "afterEach"].includes(fn) ? "each" : "hook";
    blocks.push({ kind, ...(name === undefined ? {} : { name }), limitMs });
  });
  return blocks;
}

/** The sum of the time limits of every test and hook in `source`, an E2E file, each hook counted once. */
function fileLimitsMs(source: string): number {
  return timedBlocks(source).reduce((total, block) => total + block.limitMs, 0);
}

/**
 * The longest a run of `suite` can take once set up: every test it runs, each `beforeEach` once per such test, the other hooks
 * of every file it runs a test in, the package checks, sign-in, the token check's logout and the teardown's logout. Smoke runs
 * every public test and the signed-in tests in its list.
 */
function suiteLimitsMs(suite: E2ESuite): number {
  const files = readdirSync(new URL("./e2e/", import.meta.url), { recursive: true })
    .map(String)
    .filter((file) => file.endsWith(".e2e.ts"));
  let total = PACKAGE_CHECK_MS + LOGIN_TIMEOUT_MS + LOGOUT_TIMEOUT_MS + E2E_TEARDOWN_MS;
  for (const file of files) {
    const signedIn = file.startsWith("signed-in");
    const runs = (name: string) => suite === "regression" || !signedIn || (SMOKE_SIGNED_IN_TESTS as readonly string[]).includes(name);
    total += runLimitsMs(timedBlocks(readFileSync(new URL(`./e2e/${file}`, import.meta.url), "utf8")), runs);
  }
  return total;
}

/** The limits of the tests in `blocks` that `runs`, each `beforeEach` once per such test, and the other hooks when any test runs. */
function runLimitsMs(blocks: TimedBlock[], runs: (name: string) => boolean): number {
  const sum = (list: TimedBlock[]) => list.reduce((total, block) => total + block.limitMs, 0);
  const tests = blocks.filter((block) => block.kind === "test" && runs(block.name ?? ""));
  if (tests.length === 0) return 0;
  return sum(tests) + sum(blocks.filter((block) => block.kind === "hook")) + tests.length * sum(blocks.filter((block) => block.kind === "each"));
}

/** The job's time limit in whole minutes for `suite`: a run's limits and the setup, rounded up. */
const suiteMinutes = (suite: E2ESuite) => Math.ceil((suiteLimitsMs(suite) + E2E_SETUP_MS) / 60_000);

/** The minutes `e2e.yml`'s `timeout-minutes` expression gives a regression run and a smoke run, or `undefined` when it isn't by suite. */
function timeoutBySuite(value: unknown): { regression: number; smoke: number } | undefined {
  const match = /^\$\{\{ \((.*)\) == 'regression' && (\d+) \|\| (\d+) \}\}$/.exec(String(value));
  if (!match || match[1] !== SUITE_EXPRESSION) return undefined;
  return { regression: Number(match[2]), smoke: Number(match[3]) };
}

const e2eWorkflow = () => load(E2E) as E2EWorkflow;
const e2eJob = (): E2EJob => {
  const jobs = e2eWorkflow().jobs as Record<string, E2EJob>;
  expect(Object.keys(jobs)).toEqual(["e2e", USER_AGENT_GUARD]);
  return jobs.e2e!;
};
const guardJob = (): E2EJob => (e2eWorkflow().jobs as Record<string, E2EJob>)[USER_AGENT_GUARD]!;
const e2eSteps = () => e2eJob().steps ?? [];
const e2eStep = (run: string) => e2eSteps().find((step) => step.run === run);

describe("e2e.yml", () => {
  test("[E2E-006] Triggers and steps", () => {
    const workflow = e2eWorkflow();
    expect(workflow.name).toBe("E2E");
    expect(Object.keys(workflow.on as object).sort()).toEqual(["pull_request", "schedule", "workflow_dispatch"]);
    expect((workflow.on as Record<string, unknown>).schedule).toEqual([{ cron: "0 0 * * 1-5" }]);
    expect((workflow.on as Record<string, unknown>).pull_request).toBeNull();
    expect(e2eJob()["runs-on"]).toBe("github-hosted-playwright01");
    const checkout = e2eSteps().find((step) => step.uses?.startsWith("actions/checkout@"));
    expect(checkout?.with).toMatchObject({ "persist-credentials": false });
    const setupNode = e2eSteps().find((step) => step.uses?.startsWith("actions/setup-node@"));
    expect(setupNode?.with).toMatchObject({ "node-version-file": ".nvmrc" });
    expect(
      e2eSteps()
        .filter((step) => step.run)
        .map((step) => step.id ?? step.run),
    ).toEqual(["package-input", "install", "build", "package", "npx playwright install --with-deps chromium", SIGNED_IN_RUN, "npm run test:e2e"]);
    expect(e2eSteps().find((step) => step.id === "install")?.if).toBeUndefined();
    expect(e2eStep("npm run test:e2e")?.if).toBe(PUBLIC_IF);
    expect(e2eStep("npm run build")?.id).toBe("build");
    expect(e2eStep("npm run test:e2e")?.env?.E2E_SKIP_BUILD).toBe("1");
    expect(e2eStep(SIGNED_IN_RUN)?.env ?? {}).not.toHaveProperty("E2E_SKIP_BUILD");
    expect(workflowFiles()).not.toContain("e2e-signed-in.yml");
  });

  test("[E2E-029] [E2E-036] The job's time limit", () => {
    expect(suiteLimitsMs("regression")).toBeGreaterThan(LOGIN_TIMEOUT_MS + 2 * LEFTOVERS_HOOK_MS);
    expect(suiteLimitsMs("smoke")).toBeGreaterThan(PACKAGE_CHECK_MS + LOGIN_TIMEOUT_MS + LOGOUT_TIMEOUT_MS + E2E_TEARDOWN_MS);
    expect(PACKAGE_CHECK_MS).toBe(2 * CLI_TIMEOUT_MS);
    expect(suiteLimitsMs("smoke")).toBeLessThan(suiteLimitsMs("regression"));
    const limits = timeoutBySuite(e2eJob()["timeout-minutes"]);
    expect(limits).toBeDefined();
    expect(limits?.regression).toBeGreaterThanOrEqual(suiteMinutes("regression"));
    expect(limits?.smoke).toBeGreaterThanOrEqual(suiteMinutes("smoke"));
    expect(limits?.smoke).toBeLessThan(limits?.regression ?? 0);
    expect(read(E2E)).toContain(
      `# The sum of every hook and test time limit in the run's suite, sign-in and setup (E2E-029).\n    timeout-minutes: \${{ (${SUITE_EXPRESSION}) == 'regression' && ${limits?.regression} || ${limits?.smoke} }}\n`,
    );
  });

  test("[E2E-029] The job's time limit: every limit is counted", () => {
    expect(timeLimitMs("timeoutFor(2, LEFTOVERS_HOOK_MS)", {})).toBe(timeoutFor(2, LEFTOVERS_HOOK_MS));
    expect(timeLimitMs("timeoutFor(1, 60_000)", {})).toBe(timeoutFor(1, 60_000));
    expect(timeLimitMs("CLEANUP_HOOK_MS", { CLEANUP_HOOK_MS: 600_000 })).toBe(600_000);
    expect(() => timeLimitMs("UNKNOWN_MS", {})).toThrow("UNKNOWN_MS");
    const source =
      'test("a", async () => {\n  x();\n});\nbeforeAll(async () => {\n  y();\n}, LEFTOVERS_HOOK_MS);\n  beforeEach(({ skip }) => skip(false));\n';
    expect(fileLimitsMs(source)).toBe(VITEST_TEST_TIMEOUT_MS + LEFTOVERS_HOOK_MS + VITEST_HOOK_TIMEOUT_MS);
    expect(
      timedBlocks(`${source}test("b", () => undefined);\n`)
        .filter((block) => block.kind === "test")
        .map((block) => block.name),
    ).toEqual(["a", "b"]);
    expect(timeoutBySuite(`\${{ (${SUITE_EXPRESSION}) == 'regression' && 150 || 60 }}`)).toEqual({ regression: 150, smoke: 60 });
    expect(timeoutBySuite("150")).toBeUndefined();
    const blocks = timedBlocks(`${source}test("b", () => undefined);\n`);
    expect(runLimitsMs(blocks, () => true)).toBe(2 * VITEST_TEST_TIMEOUT_MS + LEFTOVERS_HOOK_MS + 2 * VITEST_HOOK_TIMEOUT_MS);
    expect(runLimitsMs(blocks, (name) => name === "b")).toBe(VITEST_TEST_TIMEOUT_MS + LEFTOVERS_HOOK_MS + VITEST_HOOK_TIMEOUT_MS);
    expect(runLimitsMs(blocks, () => false)).toBe(0);
    expect(() => fileLimitsMs('test("a", async () => {\n  x();\n')).toThrow("test(");
    const wrapped = (limit: string) => `test(\n  "w",\n  async () => {\n    x();\n  },${limit}\n);\n`;
    expect(timedBlocks(wrapped(""))).toEqual([{ kind: "test", name: "w", limitMs: VITEST_TEST_TIMEOUT_MS }]);
    expect(timedBlocks(wrapped("\n  20_000,"))).toEqual([{ kind: "test", name: "w", limitMs: 20_000 }]);
    const quoted = "test('say \"hi\"', () => undefined);\ntest(\n  'wrap \"hi\"',\n  async () => {\n    x();\n  },\n  20_000,\n);\n";
    expect(timedBlocks(quoted)).toEqual([
      { kind: "test", name: 'say "hi"', limitMs: VITEST_TEST_TIMEOUT_MS },
      { kind: "test", name: 'wrap "hi"', limitMs: 20_000 },
    ]);
  });

  test("[E2E-006] A read-only token", () => {
    expect(e2eWorkflow().permissions).toEqual({ contents: "read" });
    expect(workflowFiles()).toContain(E2E);
  });

  test("[E2E-006] A fork's pull request doesn't run", () => {
    expect(e2eJob().if).toBe(FORK_SKIP);
    expect(guardJob().if).toBe(FORK_SKIP);
  });

  test("[E2E-006] A Dependabot pull request doesn't run", () => {
    expect(e2eJob().if).toBe(FORK_SKIP);
    expect(FORK_SKIP.split(" || ")).toEqual([
      "github.event_name != 'pull_request'",
      "github.event.pull_request.head.repo.full_name == github.repository && github.actor != 'dependabot[bot]'",
    ]);
    const lines = read(E2E).split("\n");
    const ifLine = lines.findIndex((line) => line.trim().startsWith("if: github.event_name"));
    expect(lines.slice(ifLine - 2, ifLine).join(" ")).toMatch(/^\s+#.*Dependabot's\s+#\s+pull requests get no Actions or environment secrets/);
  });

  test("[E2E-013] One run per environment at a time", () => {
    expect(e2eWorkflow().concurrency).toBeUndefined();
    expect(e2eJob().concurrency).toEqual({ group: `e2e-${TARGET}`, "cancel-in-progress": false });
    expect(guardJob().concurrency).toBeUndefined();
    const lines = read(E2E).split("\n");
    const at = lines.findIndex((line) => line === "    concurrency:");
    expect(at).toBeGreaterThan(lines.findIndex((line) => line.trim().startsWith("if: github.event_name")));
    let start = at;
    while (lines[start - 1]?.trim().startsWith("#")) start -= 1;
    const comment = lines
      .slice(start, at)
      .map((line) => line.trim().replace(/^# ?/, ""))
      .join(" ");
    expect(comment).toContain("GitHub keeps only the newest waiting run");
  });

  test("[E2E-013] One run per environment at a time: a workflow-level group fails", () => {
    expect(read(E2E)).not.toMatch(/^concurrency:/m);
  });

  test("[E2E-013] The client ID is used only here", () => {
    const setters = workflowFiles().flatMap((name) =>
      Object.values(load(name).jobs).flatMap((job) =>
        (job.steps ?? []).filter((step) => step.env && "DERIV_CLI_CLIENT_ID" in step.env).map((step) => ({ name, step })),
      ),
    );
    // publish.yml sets the production client ID from vars.DERIV_CLI_CLIENT_ID (PUB-008, PUB-009).
    expect(setters.filter(({ name }) => name !== PUBLISH).map(({ name, step }) => [name, step.run])).toEqual([[E2E, "npm run build"]]);
    expect(e2eStep("npm run build")?.env?.DERIV_CLI_ENV).toBe("${{ env.TARGET }}");
    for (const name of workflowFiles()) expect(read(name), name).not.toContain("E2E_STAGING_CLIENT_ID");
    for (const name of workflowFiles().filter((file) => file !== E2E)) {
      expect(read(name), name).not.toMatch(/E2E_(?:STAGING|PRODUCTION)_CLIENT_ID/);
      if (name !== PUBLISH) expect(read(name), name).not.toContain("DERIV_CLI_CLIENT_ID");
    }
    expect(readFileSync(new URL("../package.json", import.meta.url), "utf8")).not.toMatch(/E2E_(?:STAGING|PRODUCTION)_CLIENT_ID/);
  });

  test("[E2E-013] The account secrets reach only the signed-in step", () => {
    const names = ["E2E_PRODUCTION_EMAIL", "E2E_PRODUCTION_PASSWORD", "E2E_STAGING_EMAIL", "E2E_STAGING_PASSWORD", "E2E_USER_AGENT"];
    expect([...new Set(secretNames(read(E2E)))].sort()).toEqual(names);
    const step = e2eStep(SIGNED_IN_RUN);
    expect(secretRefs(step?.env).sort()).toEqual(names);
    expect(step?.env?.E2E_USER_AGENT).toBe("${{ secrets.E2E_USER_AGENT }}");
    expect(secretRefs({ ...step, env: undefined })).toEqual([]);
    for (const other of e2eSteps().filter((candidate) => candidate.run !== SIGNED_IN_RUN))
      expect(secretRefs(other), JSON.stringify(other)).toEqual([]);
    expect(secretRefs({ ...e2eJob(), steps: undefined })).toEqual([]);
    for (const other of (guardJob().steps ?? []).filter((candidate) => candidate.id !== USER_AGENT_GUARD))
      expect(secretRefs(other), JSON.stringify(other)).toEqual([]);
    expect(secretRefs({ ...guardJob(), steps: undefined })).toEqual([]);
    expect(secretRefs(e2eWorkflow().env)).toEqual([]);
  });

  test("[E2E-008] The user agent guard runs in e2e.yml", () => {
    const job = guardJob();
    expect(job.if).toBe(FORK_SKIP);
    expect(job.environment).toBe(E2E_ENVIRONMENT);
    expect(job["runs-on"]).toBe("ubuntu-latest");
    expect(job.permissions).toEqual({ contents: "read" });
    expect(job.concurrency).toBeUndefined();
    expect(e2eJob().needs).toBe(USER_AGENT_GUARD);
    const steps = job.steps ?? [];
    expect(steps.find((step) => step.uses?.startsWith("actions/checkout@"))?.with).toMatchObject({ "persist-credentials": false });
    expect(steps.find((step) => step.uses?.startsWith("actions/setup-node@"))?.with).toMatchObject({ "node-version-file": ".nvmrc" });
    const ids = steps.map((step) => step.id ?? step.run ?? step.uses);
    const index = ids.indexOf(USER_AGENT_GUARD);
    const guard = steps[index];
    expect(isUserAgentGuard(guard ?? {})).toBe(true);
    expect(guard?.if).toBeUndefined();
    expect((guard as Record<string, unknown> | undefined)?.["continue-on-error"]).toBeUndefined();
    expect(index).toBe(steps.length - 1);
    expect(index).toBeGreaterThan(ids.indexOf("npm ci --ignore-scripts"));
    expect(ids.indexOf("npm ci --ignore-scripts")).toBeGreaterThan(-1);
    const config = readFileSync(new URL("../vitest.user-agent.config.ts", import.meta.url), "utf8");
    expect(config).toContain('include: ["tests/e2e-guards.test.ts"]');
    expect(config).not.toContain("globalSetup");
  });

  test("[E2E-008] The user agent guard runs in e2e.yml: its filter names an existing test", () => {
    const filter = /-t "([^"]+)"$/.exec(guardJob().steps?.find((step) => step.id === USER_AGENT_GUARD)?.run ?? "")?.[1];
    expect(filter).toBeDefined();
    const guards = readFileSync(new URL("./e2e-guards.test.ts", import.meta.url), "utf8");
    const titles = [...guards.matchAll(/\bit(?:\.skipIf\([^)]*\))?\("([^"]+)"/g)].map((match) => match[1] ?? "");
    expect(titles.filter((title) => title.includes(filter ?? "\0"))).toEqual(["[E2E-008] The test user agent: no file holds its value"]);
  });

  test("[E2E-013] The job runs in the environment's GitHub environment", () => {
    expect(e2eJob().environment).toBe(E2E_ENVIRONMENT);
    expect(guardJob().environment).toBe(E2E_ENVIRONMENT);
  });

  test("[E2E-019] The suite for each trigger", () => {
    const dispatch = (e2eWorkflow().on as { workflow_dispatch?: { inputs?: Record<string, Record<string, unknown>> } }).workflow_dispatch;
    expect(dispatch?.inputs?.test_suite).toMatchObject(SUITE_INPUT);
    expect(e2eWorkflow().env?.SUITE).toBe(SUITE);
    expect(e2eWorkflow()["run-name"]).toBe(`E2E | ${TARGET} | ${SUITE}`);
    expect(e2eStep(SIGNED_IN_RUN)?.env?.E2E_SUITE).toBe("${{ env.SUITE }}");
    expect(e2eStep("npm run test:e2e")?.env).toEqual({ DERIV_CLI_ENV: "${{ env.TARGET }}", E2E_SKIP_BUILD: "1", E2E_CLI: PACKAGE_CLI });
    expect(evaluateSuite(SUITE_EXPRESSION, "pull_request", "")).toBe("smoke");
    expect(evaluateSuite(SUITE_EXPRESSION, "schedule", "")).toBe("regression");
    expect(evaluateSuite(SUITE_EXPRESSION, "workflow_dispatch", "smoke")).toBe("smoke");
    expect(evaluateSuite(SUITE_EXPRESSION, "workflow_dispatch", "regression")).toBe("regression");
    expect(read(E2E).match(/inputs\.test_suite/g)).toHaveLength(3);
  });

  test("[E2E-016] A manual production run", () => {
    const workflow = e2eWorkflow();
    const dispatch = (workflow.on as { workflow_dispatch?: { inputs?: Record<string, Record<string, unknown>> } }).workflow_dispatch;
    expect(Object.keys(dispatch?.inputs ?? {})).toEqual(["environment", "test_suite", "package_version"]);
    expect(dispatch?.inputs?.environment).toMatchObject(ENVIRONMENT_INPUT);
    expect(workflow.env).toEqual({ TARGET, SUITE, E2E_PACKAGE_VERSION: PACKAGE_VERSION });
    expect(workflow["run-name"]).toContain(TARGET);
    const vars = { "vars.E2E_STAGING_CLIENT_ID": "staging-id", "vars.E2E_PRODUCTION_CLIENT_ID": "production-id" };
    const clientId = e2eStep("npm run build")?.env?.DERIV_CLI_CLIENT_ID ?? "";
    expect(evaluateChoice(clientId, "production", vars)).toBe("production-id");
    expect(evaluateChoice(clientId, "staging", vars)).toBe("");
    expect(evaluateChoice(clientId, "production", { ...vars, "vars.E2E_PRODUCTION_CLIENT_ID": "" })).toBe("");
    const secrets = {
      "secrets.E2E_STAGING_EMAIL": "staging-email",
      "secrets.E2E_STAGING_PASSWORD": "staging-password",
      "secrets.E2E_PRODUCTION_EMAIL": "production-email",
      "secrets.E2E_PRODUCTION_PASSWORD": "production-password",
    };
    const env = e2eStep(SIGNED_IN_RUN)?.env ?? {};
    expect(Object.keys(env).sort()).toEqual(["DERIV_CLI_ENV", "E2E_CLI", "E2E_EMAIL", "E2E_PASSWORD", "E2E_SUITE", "E2E_USER_AGENT"]);
    expect(env.DERIV_CLI_ENV).toBe("${{ env.TARGET }}");
    expect(evaluateChoice(env.E2E_EMAIL ?? "", "production", secrets)).toBe("production-email");
    expect(evaluateChoice(env.E2E_PASSWORD ?? "", "production", secrets)).toBe("production-password");
    expect(evaluateChoice(env.E2E_EMAIL ?? "", "staging", secrets)).toBe("staging-email");
    expect(evaluateChoice(env.E2E_PASSWORD ?? "", "staging", secrets)).toBe("staging-password");
    // A missing production secret never falls back to the staging account.
    expect(evaluateChoice(env.E2E_EMAIL ?? "", "production", { ...secrets, "secrets.E2E_PRODUCTION_EMAIL": "" })).toBe("");
  });

  test("[E2E-028] The package input", () => {
    const dispatch = (e2eWorkflow().on as { workflow_dispatch?: { inputs?: Record<string, Record<string, unknown>> } }).workflow_dispatch;
    expect(dispatch?.inputs?.package_version).toMatchObject({ type: "string", default: "", required: false });
    expect(e2eWorkflow().env?.E2E_PACKAGE_VERSION).toBe(PACKAGE_VERSION);
    expect(read(E2E).match(/inputs\.package_version/g)).toHaveLength(1);
    const steps = e2eSteps();
    expect(steps[0]?.id).toBe("package-input");
    const ids = steps.map((step) => step.id ?? step.run ?? step.uses);
    expect(ids.indexOf("package-input")).toBeLessThan(ids.indexOf("install"));
    expect(ids.indexOf("build")).toBeLessThan(ids.indexOf("package"));
    expect(ids.indexOf("package")).toBeLessThan(ids.indexOf(SIGNED_IN_RUN));
    const build = steps.find((step) => step.id === "build");
    expect(build?.if).toBe("env.E2E_PACKAGE_VERSION == ''");
    const install = steps.find((step) => step.id === "package");
    expect(install?.if).toBe("env.E2E_PACKAGE_VERSION != ''");
    const lines = (install?.run ?? "").trim().split("\n");
    expect(lines).toEqual([
      'npm install -g --ignore-scripts "@deriv-com/trading-cli@$E2E_PACKAGE_VERSION"',
      'echo "cli=$(npm prefix -g)/bin/deriv" >> "$GITHUB_OUTPUT"',
    ]);
    expect(e2eStep(SIGNED_IN_RUN)?.env?.E2E_CLI).toBe(PACKAGE_CLI);
    expect(e2eStep("npm run test:e2e")?.env?.E2E_CLI).toBe(PACKAGE_CLI);
    expect(e2eStep("npm run test:e2e")?.if).toBe(PUBLIC_IF);
    for (const step of steps) expect(step.run ?? "", step.id ?? step.run).not.toMatch(/\$\{\{/);
  });

  test.skipIf(process.platform === "win32")("[E2E-028] A package run installs the test tools without the checkout's build", () => {
    const script = e2eSteps().find((step) => step.id === "install")?.run ?? "";
    expect(script).not.toBe("");
    const folder = mkdtempSync(join(tmpdir(), "e2e-install-"));
    try {
      writeFileSync(join(folder, "npm"), '#!/bin/sh\necho "npm $*"\n', { mode: 0o755 });
      const run = (version: string) =>
        spawnSync("bash", ["-c", script], {
          env: { PATH: `${folder}:${process.env.PATH ?? ""}`, E2E_PACKAGE_VERSION: version },
          encoding: "utf8",
        }).stdout.trim();
      expect(run("")).toBe("npm ci");
      expect(run("1.2.3")).toBe("npm ci --ignore-scripts");
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  test.skipIf(process.platform === "win32")("[E2E-028] A package run on staging or regression fails", () => {
    const script = e2eSteps().find((step) => step.id === "package-input")?.run ?? "";
    expect(script).not.toBe("");
    const run = (env: Record<string, string>) => {
      const result = spawnSync("bash", ["-c", script], { env: { PATH: process.env.PATH ?? "", ...env }, encoding: "utf8" });
      return { status: result.status, stdout: result.stdout.trim() };
    };
    const production = { TARGET: "production", SUITE: "smoke" };
    expect(run({ ...production, E2E_PACKAGE_VERSION: "1.2.3" })).toEqual({ status: 0, stdout: "" });
    expect(run({ TARGET: "staging", SUITE: "regression", E2E_PACKAGE_VERSION: "" })).toEqual({ status: 0, stdout: "" });
    expect(run({ TARGET: "staging", SUITE: "smoke", E2E_PACKAGE_VERSION: "1.2.3" })).toEqual({
      status: 1,
      stdout: "package_version needs environment set to production.",
    });
    expect(run({ TARGET: "production", SUITE: "regression", E2E_PACKAGE_VERSION: "1.2.3" })).toEqual({
      status: 1,
      stdout: "package_version needs test_suite set to smoke.",
    });
    for (const version of ["1.2", "v1.2.3", "1.2.3-beta.1", "latest", "1.2.3; touch planted", "1.2.3\nx", "$(id)"]) {
      expect(run({ ...production, E2E_PACKAGE_VERSION: version }), version).toEqual({
        status: 1,
        stdout: "package_version must be a version number such as 1.2.3.",
      });
    }
  });

  test("[E2E-016] Scheduled and pull request runs use staging", () => {
    // A schedule or pull_request run has no inputs, so TARGET falls back to staging.
    expect(e2eWorkflow().env?.TARGET).toBe(TARGET);
    expect(read(E2E).match(/inputs\.environment/g)).toHaveLength(5);
    const values = e2eSteps().flatMap((step) => Object.values(step.env ?? {}));
    expect(values.filter((value) => /^(?:staging|production)$/.test(value))).toEqual([]);
  });
});

describe("the publish workflow", () => {
  type Step = NonNullable<Job["steps"]>[number];
  type PublishJob = Job & { if?: string; environment?: unknown; "runs-on"?: string; "timeout-minutes"?: number };
  const workflow = () =>
    load(PUBLISH) as Workflow & { env?: Record<string, string>; concurrency?: { group?: string; "cancel-in-progress"?: boolean } };
  const job = (): PublishJob => {
    expect(Object.keys(workflow().jobs)).toEqual(["publish"]);
    return workflow().jobs.publish! as PublishJob;
  };
  const steps = (): Step[] => job().steps ?? [];
  const index = (match: (step: Step) => boolean): number => {
    const found = steps().findIndex(match);
    expect(found).toBeGreaterThanOrEqual(0);
    return found;
  };
  const runIs = (run: string) => (step: Step) => step.run === run;
  const PREFLIGHT = runIs("node scripts/publish-preflight.mjs");
  const INSTALL = runIs("npm ci --ignore-scripts");
  const BUILD = runIs("npm run build");
  const CHECK_DIST = runIs("node scripts/check-dist.mjs");
  const PUBLISH_STEP = (step: Step) => /\bnpm\s+(?:stage\s+)?publish\b/.test(step.run ?? "");
  const ciUses = (action: string) => (load("ci.yml").jobs.verify!.steps ?? []).find((step) => step.uses?.startsWith(`${action}@`))!.uses;

  /** Whether a workflow's on: is exactly a release of type published. */
  const onlyReleasePublished = (on: unknown): boolean =>
    typeof on === "object" &&
    on !== null &&
    Object.keys(on).length === 1 &&
    JSON.stringify((on as { release?: unknown }).release) === JSON.stringify({ types: ["published"] });

  test("[PUB-001] runs only when a release is published", () => {
    expect(workflow().on).toEqual({ release: { types: ["published"] } });
    expect(onlyReleasePublished(workflow().on)).toBe(true);
  });

  test("[PUB-001] runs its job only for a production_V tag on a release that is not a pre-release", () => {
    expect(job().if).toBe("startsWith(github.event.release.tag_name, 'production_V') && !github.event.release.prerelease");
  });

  test.each([
    ["workflow_dispatch", null],
    ["push", { branches: ["master"] }],
    ["pull_request", null],
    ["pull_request_target", null],
    ["schedule", [{ cron: "0 0 * * *" }]],
  ])("[PUB-001] rejects a planted %s trigger", (trigger, value) => {
    const on = { ...(workflow().on as object), [trigger]: value };
    expect(onlyReleasePublished(on)).toBe(false);
  });

  test("[PUB-002] waits for the npm environment with a minimal token, one publish at a time", () => {
    expect(workflow().permissions).toEqual({});
    expect(job().environment).toBe("npm");
    expect(job().permissions).toEqual({ contents: "read", actions: "read", "id-token": "write" });
    expect(workflow().concurrency?.group).toBeTruthy();
    expect(workflow().concurrency?.["cancel-in-progress"]).toBe(false);
    expect(job()["runs-on"]).toBe("ubuntu-latest");
    expect(job()["timeout-minutes"]).toBe(15);
  });

  const checkoutIndex = () => index((step) => step.uses?.startsWith("actions/checkout@") ?? false);
  const checkoutStep = () => steps()[checkoutIndex()]!;

  test("[PUB-002] checks out with the CI pin and keeps no token", () => {
    const checkout = checkoutStep();
    expect(checkout.uses).toBe(ciUses("actions/checkout"));
    expect(checkout.with).toMatchObject({ "persist-credentials": false });
  });

  test("[PUB-017] checks out the full history and keeps no token", () => {
    expect(checkoutStep().with).toEqual({ "fetch-depth": 0, "persist-credentials": false });
    expect(checkoutStep().uses).toBe(ciUses("actions/checkout"));
  });

  test("[PUB-017] checks out before the preflight", () => {
    expect(checkoutIndex()).toBeLessThan(index(PREFLIGHT));
  });

  test("[PUB-008] runs the preflight after setup and before npm ci --ignore-scripts, with its inputs from env", () => {
    const setup = index((step) => step.uses?.startsWith("actions/setup-node@") ?? false);
    const preflight = index(PREFLIGHT);
    expect(setup).toBeLessThan(preflight);
    expect(preflight).toBeLessThan(index(INSTALL));
    expect(steps()[preflight]!.env).toEqual({
      RELEASE_TAG: "${{ github.event.release.tag_name }}",
      REPO_VISIBILITY: "${{ github.event.repository.visibility }}",
      DERIV_CLI_CLIENT_ID: "${{ vars.DERIV_CLI_CLIENT_ID }}",
      GITHUB_TOKEN: "${{ github.token }}",
      GITHUB_SHA: "${{ github.sha }}",
      GITHUB_REPOSITORY: "${{ github.repository }}",
    });
  });

  test("[PUB-008] keeps expressions out of every run:", () => {
    const runs = steps().flatMap((step) => (step.run ? [step.run] : []));
    expect(runs.length).toBeGreaterThan(0);
    for (const run of runs) expect(run).not.toContain("${{");
  });

  test("[PUB-009] installs with npm ci --ignore-scripts, then builds for production on the build step only", () => {
    const install = index(INSTALL);
    const build = index(BUILD);
    expect(install).toBeLessThan(build);
    expect(steps()[install]!.env ?? {}).not.toHaveProperty("DERIV_CLI_ENV");
    expect(steps()[build]!.env).toEqual({
      DERIV_CLI_ENV: "production",
      DERIV_CLI_CLIENT_ID: "${{ vars.DERIV_CLI_CLIENT_ID }}",
    });
    expect(job().env ?? {}).not.toHaveProperty("DERIV_CLI_ENV");
    expect(workflow().env ?? {}).not.toHaveProperty("DERIV_CLI_ENV");
    expect(steps().filter((step) => step.env && "DERIV_CLI_ENV" in step.env)).toHaveLength(1);
  });

  test("[PUB-010] checks the built output after the production build and before publishing", () => {
    const check = index(CHECK_DIST);
    expect(index(BUILD)).toBeLessThan(check);
    expect(check).toBeLessThan(index(PUBLISH_STEP));
  });

  test("[PUB-011] publishes once, with provenance and no lifecycle scripts, with trusted publishing and no token", () => {
    const publishes = steps().filter(PUBLISH_STEP);
    expect(publishes).toHaveLength(1);
    expect(publishes[0]!.run).toBe("npm publish --provenance --access public --ignore-scripts");
    expect(publishes[0]!.env).toBeUndefined();
    for (const env of [workflow().env, job().env]) {
      expect(Object.keys(env ?? {})).not.toContainEqual(expect.stringMatching(/NODE_AUTH_TOKEN|NPM_TOKEN|NPM_CONFIG_.*AUTH/i));
    }
    expect(job().permissions).toMatchObject({ "id-token": "write" });
    expect(job().environment).toBe("npm");
  });

  test("[PUB-011] sets up Node from .nvmrc for the npm registry, with the CI pin", () => {
    const setup = steps()[index((step) => step.uses?.startsWith("actions/setup-node@") ?? false)]!;
    expect(setup.uses).toBe(ciUses("actions/setup-node"));
    expect(setup.uses).toMatch(/@[0-9a-f]{40}$/);
    expect(setup.with).toEqual({ "node-version-file": ".nvmrc", "registry-url": "https://registry.npmjs.org" });
  });

  test("[PUB-012] ends by writing the name, version and tag to the job summary", () => {
    const last = steps()[steps().length - 1]!;
    expect(steps().length - 1).toBeGreaterThan(index(PUBLISH_STEP));
    expect(last.env).toEqual({ RELEASE_TAG: "${{ github.event.release.tag_name }}" });
    expect(last.run).toContain("$GITHUB_STEP_SUMMARY");
    expect(last.run).toContain("$RELEASE_TAG");
    expect(last.run).toContain(".name");
    expect(last.run).toContain(".version");
  });
});
