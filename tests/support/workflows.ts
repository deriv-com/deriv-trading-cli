import { existsSync, readdirSync, readFileSync } from "node:fs";
import { parse, stringify } from "yaml";

export type Job = {
  uses?: string;
  steps?: {
    uses?: string;
    run?: string;
    id?: string;
    if?: string;
    env?: Record<string, string>;
    with?: Record<string, unknown>;
  }[];
  permissions?: unknown;
  env?: Record<string, string>;
  with?: unknown;
  secrets?: unknown;
};
export type Workflow = { on: unknown; permissions?: unknown; jobs: Record<string, Job> };

const workflowsDir = new URL("../../.github/workflows/", import.meta.url);
// A reusable workflow in deriv-com/shared-actions is called at master, as
// deriv-api-v2 calls it, so fixes there reach this repo without a pin bump.
// Only a job-level call to one of those workflows qualifies. Every step action,
// a shared-actions one included, stays pinned to a commit SHA.
export const SHARED_WORKFLOW = /^deriv-com\/shared-actions\/\.github\/workflows\/[A-Za-z0-9_.-]+\.ya?ml$/;
export const SHARED_REF = "master";

export const workflowFiles = (): string[] =>
  readdirSync(workflowsDir)
    .filter((name) => /\.ya?ml$/.test(name))
    .sort();
export const read = (name: string): string => readFileSync(new URL(name, workflowsDir), "utf8");
export const load = (name: string): Workflow => parse(read(name)) as Workflow;

/** Whether a workflow's `on` (a string, a list or an object) includes `pull_request`. */
export const runsOnPullRequest = (on: unknown): boolean =>
  on === "pull_request" ||
  (Array.isArray(on) && on.includes("pull_request")) ||
  (typeof on === "object" && on !== null && !Array.isArray(on) && "pull_request" in on);

/** Extra workflow rules: secret allowlist entries and the files allowed to use `pull_request_target`. */
export type ExtraWorkflowRules = { secretAllowlist: Record<string, string[]>; pullRequestTarget: string[] };

const EXTRA_RULES = new URL("../internal/workflow-rules.ts", import.meta.url);

/** The rules in `../internal/workflow-rules.ts` when that file exists, and none otherwise. */
export async function extraWorkflowRules(): Promise<ExtraWorkflowRules> {
  if (!existsSync(EXTRA_RULES)) return { secretAllowlist: {}, pullRequestTarget: [] };
  const { secretAllowlist, pullRequestTarget } = (await import(/* @vite-ignore */ EXTRA_RULES.href)) as ExtraWorkflowRules;
  return { secretAllowlist, pullRequestTarget };
}

// Any use of the secrets context inside a ${{ }} expression, in any casing (GitHub ignores
// case): secrets.NAME, secrets[...], toJSON(secrets) or the bare context.
const EXPRESSION = /\$\{\{([\s\S]*?)\}\}/g;
const SECRET_REF = /\btoJSON\(\s*secrets\s*\)|\bsecrets\s*(?:\.([A-Za-z0-9_]+)|\[)|\bsecrets\b/gi;
export const INHERIT = /\bsecrets:\s*inherit\b/gi;

/** Every secret a parsed YAML value references: its NAME, or the match for any other form. */
export function secretRefs(value: unknown): string[] {
  const text = stringify(value, { lineWidth: 0 });
  const inExpressions = [...text.matchAll(EXPRESSION)].flatMap(([, body = ""]) => [...body.matchAll(SECRET_REF)].map((m) => m[1] ?? m[0]));
  return [...inExpressions, ...[...text.matchAll(INHERIT)].map((m) => m[0])];
}

/** Every secret a workflow's YAML references, comments left out. */
export const secretNames = (text: string): string[] => secretRefs(parse(text));

/** The workflow:secret pairs in `text` that `allowlist` doesn't list for `name`. */
export const unlistedIn = (allowlist: Record<string, string[]>, name: string, text: string): string[] =>
  secretNames(text)
    .filter((secret) => !(allowlist[name] ?? []).includes(secret))
    .map((secret) => `${name}: ${secret}`);
