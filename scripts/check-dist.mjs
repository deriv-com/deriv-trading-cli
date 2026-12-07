// Fails unless the built CLI is a production build with a client ID and no staging host: node scripts/check-dist.mjs [dir]
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { DEFAULT_CLIENT_IDS } from "./build-config.mjs";

const STAGING_HOSTS = ["staging-api.derivws.", "staging-auth.deriv."];

const dir = resolve(process.argv[2] ?? "dist");
const problems = [];

const files = existsSync(dir)
  ? readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => join(entry.parentPath, entry.name))
  : [];
for (const file of files) {
  const text = readFileSync(file, "utf8");
  for (const host of STAGING_HOSTS) {
    if (text.includes(host)) problems.push(`${relative(dir, file)} holds the staging host ${host}`);
  }
}

const buildEnvFile = join(dir, "build-env.js");
if (!existsSync(buildEnvFile)) {
  problems.push(`build-env.js is missing from ${dir}; run the production build first.`);
} else {
  const { ENVIRONMENT, CLIENT_ID } = await import(pathToFileURL(buildEnvFile).href);
  if (ENVIRONMENT !== "production") problems.push(`build-env.js is built for ${ENVIRONMENT}, not production.`);
  if (!CLIENT_ID) problems.push("build-env.js has no client ID; set DERIV_CLI_CLIENT_ID on the production build.");
  if (CLIENT_ID === DEFAULT_CLIENT_IDS.staging) {
    problems.push("build-env.js holds the staging client ID; set the production client ID on the production build.");
  }
}

if (problems.length > 0) {
  for (const problem of problems) process.stderr.write(`${problem}\n`);
  process.exit(1);
}
process.stdout.write(`The built CLI in ${dir} is a production build with a client ID.\n`);
