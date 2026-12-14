// Refuses an npm publish until every release prerequisite is in place: a public, licensed, non-private package
// with a release version (not the placeholder 0.0.0 or a prerelease version) in a public repo, a production client ID,
// a version not yet on npm and newer than npm's latest, a production_V<YYYYMMDD>_<n> tag, a release commit on origin/master and a completed,
// successful push run of the CI workflow (.github/workflows/ci.yml) on it, which must be the commit GITHUB_SHA names.
// Run from the package root by .github/workflows/publish.yml with RELEASE_TAG, REPO_VISIBILITY, DERIV_CLI_CLIENT_ID,
// GITHUB_TOKEN, GITHUB_SHA and GITHUB_REPOSITORY set: node scripts/publish-preflight.mjs
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { DEFAULT_CLIENT_IDS } from "./build-config.mjs";

const RELEASE_TAG = /^production_V[0-9]{8}_[0-9]+$/;
const RELEASE_VERSION = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/;
// npm's latest may also be a prerelease or carry build metadata.
const REGISTRY_VERSION = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

const pkg = JSON.parse(readFileSync("package.json", "utf8"));
const id = `${pkg.name}@${pkg.version}`;
const tag = process.env.RELEASE_TAG ?? "";
const failures = [];

if (pkg.private === true) failures.push('package.json has "private": true; remove it at the green light.');
if (!pkg.license) failures.push('package.json has no "license".');
if (!pkg.repository) failures.push('package.json has no "repository".');
if (typeof pkg.version !== "string") {
  failures.push('package.json has no "version" string.');
} else if (pkg.version === "0.0.0") {
  failures.push("package.json has the placeholder version 0.0.0; set the release version in a reviewed pull request.");
} else if (pkg.version.includes("-")) {
  failures.push(`package.json has the prerelease version ${pkg.version}; publish only release versions.`);
} else if (!RELEASE_VERSION.test(pkg.version)) {
  failures.push(`package.json has the version ${pkg.version}, not a plain <major>.<minor>.<patch> release version.`);
}

const visibility = process.env.REPO_VISIBILITY || "unknown";
if (visibility !== "public") {
  failures.push(`The repository is ${visibility}, not public; npm generates provenance only for public repositories.`);
}

if (!process.env.DERIV_CLI_CLIENT_ID && !DEFAULT_CLIENT_IDS.production) {
  failures.push("No production client ID: set the DERIV_CLI_CLIENT_ID variable on the npm environment.");
}

// npm's own output is never echoed; an E404 or an empty answer means the version isn't published.
const view = spawnSync("npm", ["view", id, "version", "--no-json"], { encoding: "utf8" });
const answer = `${view.stdout ?? ""}${view.stderr ?? ""}`;
if (view.status === 0) {
  if (view.stdout.trim() !== "") failures.push(`${id} is already on npm; bump "version" in a reviewed pull request.`);
} else if (!answer.includes("E404")) {
  const outcome = view.status === null ? "did not run" : `exited ${view.status}`;
  failures.push(`Could not ask npm whether ${id} is published (npm view ${outcome}).`);
}

// npm 11.21.3 rejects implicit latest for a version below the highest published release.
// This check fails before the CI build and also protects local publishes with npm 10 (Node 22).
// A release is newer than a prerelease of the same <major>.<minor>.<patch> (SemVer precedence).
const isNewer = (release, latest) => {
  const x = RELEASE_VERSION.exec(release).slice(1, 4).map(Number);
  const match = REGISTRY_VERSION.exec(latest);
  const y = match.slice(1, 4).map(Number);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i];
  return match[4] !== undefined;
};
if (typeof pkg.version === "string" && RELEASE_VERSION.test(pkg.version)) {
  const latestView = spawnSync("npm", ["view", pkg.name, "dist-tags.latest", "--no-json"], { encoding: "utf8" });
  const latestAnswer = `${latestView.stdout ?? ""}${latestView.stderr ?? ""}`;
  const latest = latestView.status === 0 ? latestView.stdout.trim() : "";
  if (latestView.status === 0 && latest !== "") {
    if (!REGISTRY_VERSION.test(latest)) {
      failures.push(`Could not compare ${pkg.version} with npm's latest version.`);
    } else if (!isNewer(pkg.version, latest)) {
      failures.push(`${id} is not newer than npm's latest version ${latest}; publish only a newer version.`);
    }
  } else if (latestView.status !== 0 && !latestAnswer.includes("E404")) {
    const outcome = latestView.status === null ? "did not run" : `exited ${latestView.status}`;
    failures.push(`Could not ask npm for the latest version of ${pkg.name} (npm view ${outcome}).`);
  }
}

if (!RELEASE_TAG.test(tag)) failures.push(`The release tag "${tag}" is not a production_V<YYYYMMDD>_<n> tag.`);

// git's own output is never echoed; --is-ancestor exits 1 for "not an ancestor" and 128 for a missing ref.
const MASTER_REF = "refs/remotes/origin/master";
const cannotCheck = (reason) => `Could not check that the release commit is on origin/master (${reason}).`;
const runGit = (...args) => spawnSync("git", args, { encoding: "utf8" });
const gitOutcome = (run) => (run.status === null ? "did not run" : `exited ${run.status}`);
const shallow = runGit("rev-parse", "--is-shallow-repository");
if (shallow.status !== 0) {
  failures.push(cannotCheck(`git rev-parse ${gitOutcome(shallow)}`));
} else if (shallow.stdout.trim() === "true") {
  failures.push(cannotCheck("the checkout is shallow; fetch the full history"));
} else {
  const ancestor = runGit("merge-base", "--is-ancestor", "HEAD", MASTER_REF);
  if (ancestor.status === 1) {
    failures.push("The release commit is not on origin/master; publish only a commit that was merged to master.");
  } else if (ancestor.status !== 0) {
    failures.push(cannotCheck(`git merge-base ${gitOutcome(ancestor)}`));
  }
}

// A HEAD that can't be read was reported above, so the CI check has no commit to ask about.
const headRun = runGit("rev-parse", "HEAD");
const headSha = headRun.status === 0 ? headRun.stdout.trim() : undefined;

// The API's own output, thrown errors and the token are never echoed; only the fixed reasons below are.
const cannotCheckCi = (reason) => `Could not check that CI passed for the release commit (${reason}).`;
const COMMIT_MISMATCH = "The checked-out commit differs from GITHUB_SHA; publish only the commit this workflow run started on.";
const REPORTED_CONCLUSIONS = new Set(["failure", "cancelled", "timed_out", "action_required", "stale", "startup_failure", "skipped", "neutral"]);

class CiCheckError extends Error {}

const ciInputs = () => {
  const token = process.env.GITHUB_TOKEN ?? "";
  const sha = process.env.GITHUB_SHA ?? "";
  const repo = process.env.GITHUB_REPOSITORY ?? "";
  const apiUrl = process.env.GITHUB_API_URL || "https://api.github.com";
  if (!/^[\x21-\x7e]+$/.test(token)) throw new CiCheckError("GITHUB_TOKEN is not set or is not valid");
  if (!/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i.test(sha)) throw new CiCheckError("GITHUB_SHA is not a commit SHA");
  if (!/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(repo) || repo.split("/").some((part) => part === "." || part === "..")) {
    throw new CiCheckError("GITHUB_REPOSITORY is not owner/repo");
  }
  let base;
  try {
    base = new URL(apiUrl);
  } catch {
    throw new CiCheckError("GITHUB_API_URL is not a valid URL");
  }
  if (!["http:", "https:"].includes(base.protocol) || base.username || base.password || base.search || base.hash) {
    throw new CiCheckError("GITHUB_API_URL is not a valid URL");
  }
  const timeout = process.env.PUBLISH_PREFLIGHT_TIMEOUT_MS ?? "";
  const timeoutMs = /^[1-9][0-9]*$/.test(timeout) ? Number(timeout) : 15_000;
  return { token, sha, repo, base, timeoutMs };
};

const isObject = (value) => typeof value === "object" && value !== null && !Array.isArray(value);

const fetchCiRuns = async ({ token, sha, repo, base, timeoutMs }) => {
  const url = new URL(`${base.pathname.replace(/\/+$/, "")}/repos/${repo}/actions/workflows/ci.yml/runs`, base);
  url.searchParams.set("head_sha", sha);
  url.searchParams.set("event", "push");
  url.searchParams.set("per_page", "100");
  let response;
  let text;
  try {
    response = await fetch(url, {
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "deriv-trading-cli-publish-preflight",
      },
    });
    text = await response.text();
  } catch (error) {
    throw new CiCheckError(error?.name === "TimeoutError" ? "the request timed out" : "the request failed or was redirected");
  }
  if (!response.ok) throw new CiCheckError(`GitHub API returned HTTP ${response.status}`);
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    throw new CiCheckError("the response was not valid JSON");
  }
  const valid =
    isObject(body) &&
    Array.isArray(body.workflow_runs) &&
    body.workflow_runs.every((run) => isObject(run) && Number.isSafeInteger(run.run_number) && run.run_number >= 0);
  if (!valid) throw new CiCheckError("the response was not a list of workflow runs");
  return body.workflow_runs;
};

const newestRun = (runs) => runs.reduce((newest, run) => (newest === undefined || run.run_number > newest.run_number ? run : newest), undefined);

const ciFailures = async (head) => {
  try {
    const inputs = ciInputs();
    if (head === undefined) return [];
    if (head.toLowerCase() !== inputs.sha.toLowerCase()) return [COMMIT_MISMATCH];
    const run = newestRun(await fetchCiRuns({ ...inputs, sha: head }));
    if (run === undefined) return ["No CI run found for the release commit; publish only a commit whose CI run passed."];
    if (run.status !== "completed") return ["CI is still running for the release commit; wait for it to finish before publishing."];
    if (run.conclusion === "success") return [];
    const conclusion = REPORTED_CONCLUSIONS.has(run.conclusion) ? run.conclusion : run.conclusion === null ? "none" : "unrecognised";
    return [`CI finished with ${conclusion} for the release commit; publish only a commit whose CI run passed.`];
  } catch (error) {
    return [cannotCheckCi(error instanceof CiCheckError ? error.message : "unexpected error")];
  }
};

failures.push(...(await ciFailures(headSha)));

if (failures.length > 0) {
  for (const failure of failures) process.stderr.write(`${failure}\n`);
  process.exit(1);
}
process.stdout.write(`Preflight passed for ${id} (${tag}).\n`);
