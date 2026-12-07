import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));
const dirs: string[] = [];

/** Builds the CLI into a new temp dir with DERIV_CLI_ENV, DERIV_CLI_CLIENT_ID and npm_command set, or removed when undefined. */
export function build(env: string | undefined, clientId?: string, npmCommand?: string) {
  const dir = mkdtempSync(join(tmpdir(), "deriv-build-"));
  dirs.push(dir);
  const childEnv = { ...process.env };
  if (env === undefined) delete childEnv.DERIV_CLI_ENV;
  else childEnv.DERIV_CLI_ENV = env;
  if (clientId === undefined) delete childEnv.DERIV_CLI_CLIENT_ID;
  else childEnv.DERIV_CLI_CLIENT_ID = clientId;
  if (npmCommand === undefined) delete childEnv.npm_command;
  else childEnv.npm_command = npmCommand;
  const result = spawnSync(process.execPath, ["scripts/build.mjs", dir], { cwd: root, env: childEnv, encoding: "utf8" });
  return { dir, status: result.status, stderr: result.stderr };
}

/** Removes every temp dir `build` made; call it from `afterEach`. */
export function removeBuilds(): void {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
}
