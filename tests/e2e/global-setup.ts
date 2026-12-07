import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { CLI_DIST, CLI_PATH, cliLabel, REPO_ROOT } from "./support/cli.js";
import { e2eEnvironment, readBuildEnv, type BuildEnv, type E2EEnvironment } from "./support/environment.js";
import { checkPackageCli } from "./support/package.js";

/** Runs `build` for `environment` unless `E2E_SKIP_BUILD` is `1` or `E2E_CLI` names an installed package; resolves whether it built. */
export function buildUnlessSkipped(env: NodeJS.ProcessEnv, environment: E2EEnvironment, build: (environment: E2EEnvironment) => void): boolean {
  if (env.E2E_SKIP_BUILD === "1" || env.E2E_CLI) return false;
  build(environment);
  return true;
}

/** `npm run build`'s environment: `env` for `environment`, keeping the client ID of `existing`, the build in `dist/`, when `DERIV_CLI_CLIENT_ID` isn't set and it is for `environment`. */
export function rebuildEnv(env: NodeJS.ProcessEnv, environment: E2EEnvironment, existing: BuildEnv | undefined): NodeJS.ProcessEnv {
  const kept = !env.DERIV_CLI_CLIENT_ID && existing?.environment === environment ? existing.clientId : undefined;
  return { ...env, DERIV_CLI_ENV: environment, ...(kept ? { DERIV_CLI_CLIENT_ID: kept } : {}) };
}

/** Throws unless the CLI (`label`, `dist/cli.js` by default) exists and `build`, what its `build-env.js` exports, is for `environment`. */
export function assertBuiltFor(environment: E2EEnvironment, distExists: boolean, build: BuildEnv | undefined, label = "dist/cli.js"): void {
  if (!distExists || build?.environment !== environment) throw new Error(`${label} is not built for ${environment}`);
}

/**
 * Builds the CLI for the environment `e2eEnvironment` reads from `DERIV_CLI_ENV`, or, with `E2E_SKIP_BUILD=1` or an installed
 * package in `E2E_CLI`, checks that CLI was built for it; the signed-in setup checks the package's version.
 */
export default async function setup(): Promise<void> {
  checkPackageCli(process.env);
  const existing = await readBuildEnv(CLI_DIST);
  const built = buildUnlessSkipped(process.env, e2eEnvironment(process.env), (environment) =>
    execFileSync("npm", ["run", "build"], {
      cwd: REPO_ROOT,
      env: rebuildEnv(process.env, environment, existing),
      stdio: "inherit",
    }),
  );
  if (built) return;
  assertBuiltFor(e2eEnvironment(process.env), existsSync(CLI_PATH), existing, cliLabel(process.env));
}
