import { join } from "node:path";
import { pathToFileURL } from "node:url";

export type E2EEnvironment = "staging" | "production";

/** `value` when it names a build environment; staging when it's unset or empty; else `undefined`. */
export function parseE2EEnvironment(value: string | undefined): E2EEnvironment | undefined {
  const name = value || "staging";
  return name === "staging" || name === "production" ? name : undefined;
}

/** The environment the E2E suites build and test, from `DERIV_CLI_ENV` (staging when unset); throws on any other value. */
export function e2eEnvironment(env: NodeJS.ProcessEnv): E2EEnvironment {
  const environment = parseE2EEnvironment(env.DERIV_CLI_ENV);
  if (environment === undefined) throw new Error('DERIV_CLI_ENV must be "production" or "staging".');
  return environment;
}

/** The workflow names of the environment's test account secrets and client ID variable. */
export function e2eAccountNames(environment: E2EEnvironment): { email: string; password: string; clientId: string } {
  const prefix = `E2E_${environment.toUpperCase()}`;
  return { email: `${prefix}_EMAIL`, password: `${prefix}_PASSWORD`, clientId: `${prefix}_CLIENT_ID` };
}

export interface BuildEnv {
  environment: string | undefined;
  clientId: string | undefined;
}

/** The `ENVIRONMENT` and `CLIENT_ID` that `<distDir>/build-env.js` exports, or `undefined` when it can't be imported. */
export async function readBuildEnv(distDir: string): Promise<BuildEnv | undefined> {
  let module: Record<string, unknown>;
  try {
    module = (await import(pathToFileURL(join(distDir, "build-env.js")).href)) as Record<string, unknown>;
  } catch {
    return undefined;
  }
  const text = (value: unknown) => (typeof value === "string" ? value : undefined);
  return { environment: text(module.ENVIRONMENT), clientId: text(module.CLIENT_ID) };
}
