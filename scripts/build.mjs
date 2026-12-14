// Builds the CLI for the environment in DERIV_CLI_ENV (staging when unset; npm publish needs production) with the client ID in DERIV_CLI_CLIENT_ID (else the default in build-config.mjs): node scripts/build.mjs [outDir]
import { execFileSync } from "node:child_process";
import { chmodSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_CLIENT_IDS, HOSTS } from "./build-config.mjs";

const env = process.env.DERIV_CLI_ENV ?? "staging";
if (!Object.hasOwn(HOSTS, env)) {
  process.stderr.write(`DERIV_CLI_ENV must be "production" or "staging" (got "${env}").\n`);
  process.exit(1);
}
// npm stage publish runs lifecycle scripts with npm_command "stage".
if ((process.env.npm_command === "publish" || process.env.npm_command === "stage") && env !== "production") {
  process.stderr.write("npm publish needs a production build: set DERIV_CLI_ENV=production.\n");
  process.exit(1);
}
const clientId = process.env.DERIV_CLI_CLIENT_ID || DEFAULT_CLIENT_IDS[env];

const outDir = process.argv[2] ?? "dist";
const tsc = createRequire(import.meta.url).resolve("typescript/bin/tsc");
const project = fileURLToPath(new URL("../tsconfig.build.json", import.meta.url));
try {
  execFileSync(process.execPath, [tsc, "-p", project, "--outDir", outDir], { stdio: "inherit" });
} catch {
  process.exit(1);
}

const buildEnv = {
  ENVIRONMENT: env,
  API_HOST: HOSTS[env].api,
  AUTH_HOST: HOSTS[env].auth,
  CLIENT_ID: clientId,
};
writeFileSync(
  join(outDir, "build-env.js"),
  Object.entries(buildEnv)
    .map(([name, value]) => `export const ${name} = ${value === undefined ? "undefined" : JSON.stringify(value)};\n`)
    .join(""),
);
chmodSync(join(outDir, "cli.js"), 0o755);
