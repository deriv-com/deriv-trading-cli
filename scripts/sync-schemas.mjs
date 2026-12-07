// Replaces schemas/deriv-api-v2/ with the schemas.zip of the latest deriv-api-v2 production release, read from
// the public deriv-api-schemas mirror, which republishes each one with the same tag and a byte-identical zip:
// node scripts/sync-schemas.mjs [--zip <file> --tag <tag>] [--tag <tag>] [--out <dir>] [--confirmed <file>]
// node scripts/sync-schemas.mjs --check [--pinned <release.json>] [--confirmed <file>] exits 1 when a newer release changes a schema file or the release was republished.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const REPO = "deriv-com/deriv-api-schemas";
const TAG = /^production_v(\d{8})_(\d+)$/;
const OPENAPI = "rest-api-openapi.json";
const DEFAULT_OUT = fileURLToPath(new URL("../schemas/deriv-api-v2/", import.meta.url));

const temps = [];

/** A new temp folder in `parent`, removed when the script ends. */
function tempDir(prefix, parent = tmpdir()) {
  const dir = mkdtempSync(join(parent, prefix));
  temps.push(dir);
  return dir;
}

function cleanUp() {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
}

function fail(message) {
  cleanUp();
  process.stderr.write(`${message}\n`);
  process.exit(1);
}

function run(command, args, options = {}) {
  try {
    return execFileSync(command, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], ...options });
  } catch (error) {
    if (error.code === "ENOENT") fail(`${command} isn't installed. Install it and run the sync again.`);
    fail(`${command} ${args[0]} failed: ${String(error.stderr ?? error.message).trim()}`);
  }
}

/** Above 0 when production tag `a` is newer than `b`, below 0 when older, 0 when they are the same release. */
function compareTags(a, b) {
  const [, dayA, numberA] = TAG.exec(a);
  const [, dayB, numberB] = TAG.exec(b);
  return dayA.localeCompare(dayB) || Number(numberA) - Number(numberB);
}

/** The newest production tag in the repository's releases. */
function latestTag() {
  const releases = JSON.parse(run("gh", ["release", "list", "--repo", REPO, "--json", "tagName,isPrerelease,isDraft", "--limit", "50"]));
  const tags = releases
    .filter((release) => !release.isPrerelease && !release.isDraft && TAG.test(release.tagName))
    .map((release) => release.tagName)
    .sort((a, b) => compareTags(b, a));
  if (tags.length === 0) fail(`No production release found in ${REPO}.`);
  return tags[0];
}

function download(tag, dir) {
  run("gh", ["release", "download", tag, "--repo", REPO, "--pattern", "schemas.zip", "--dir", dir]);
  return join(dir, "schemas.zip");
}

/** The name of the first entry in `dir` that isn't a regular file, such as a symlink, or `undefined`. */
export function irregularEntry(dir) {
  return readdirSync(dir).find((name) => !lstatSync(join(dir, name)).isFile());
}

/** Whether both folders hold the same file names with the same bytes, leaving out release.json; an unreadable pinned entry is a difference. */
export function sameFiles(extractedDir, pinnedDir) {
  const names = (dir) =>
    readdirSync(dir)
      .filter((name) => name !== "release.json")
      .sort();
  const extracted = names(extractedDir);
  const pinned = names(pinnedDir);
  if (extracted.length !== pinned.length || extracted.some((name, i) => name !== pinned[i])) return false;
  try {
    return pinned.every(
      (name) => lstatSync(join(pinnedDir, name)).isFile() && readFileSync(join(pinnedDir, name)).equals(readFileSync(join(extractedDir, name))),
    );
  } catch {
    return false;
  }
}

/** Extracts the zip into a new temp folder after checking every entry is a top-level .json file. */
function extract(zip) {
  const names = run("unzip", ["-Z1", zip])
    .split("\n")
    .filter((name) => name !== "");
  for (const name of names) {
    if (name.endsWith("/") || /[/\\]/.test(name) || name.includes("..")) fail(`The zip holds a folder or a path: ${name}`);
    if (!name.endsWith(".json")) fail(`The zip holds a file that isn't .json: ${name}`);
  }
  if (!names.includes(OPENAPI)) fail(`The zip has no ${OPENAPI}.`);
  const dir = tempDir("deriv-schemas-");
  run("unzip", ["-q", zip, "-d", dir]);
  const irregular = irregularEntry(dir);
  if (irregular !== undefined) fail(`The zip holds an entry that isn't a regular file: ${irregular}`);
  const files = {};
  for (const name of readdirSync(dir)) {
    try {
      files[name] = JSON.parse(readFileSync(join(dir, name), "utf8"));
    } catch {
      fail(`${name} in the zip isn't valid JSON.`);
    }
  }
  return { dir, files };
}

/** The confirmed calls and operations the extracted files don't cover. */
function missingConfirmed(confirmed, files) {
  const missing = [];
  for (const call of Object.keys(confirmed.ws ?? {})) {
    if (!(`${call}_request.schema.json` in files) || !(`${call}_response.schema.json` in files)) missing.push(call);
  }
  const paths = files[OPENAPI]?.paths ?? {};
  for (const { method, path } of confirmed.rest ?? []) {
    if (paths[path]?.[method.toLowerCase()] === undefined) missing.push(`${method} ${path}`);
  }
  return missing;
}

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    fail(`Can't read ${path}.`);
  }
}

const sha256Of = (zip) => createHash("sha256").update(readFileSync(zip)).digest("hex");

/** The pinned `{ tag, sha256 }`; anything else fails with a message to reinstall the copy. */
function readPinned(path) {
  let pinned;
  try {
    pinned = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    pinned = undefined;
  }
  const valid =
    pinned !== null &&
    typeof pinned === "object" &&
    !Array.isArray(pinned) &&
    typeof pinned.tag === "string" &&
    TAG.test(pinned.tag) &&
    typeof pinned.sha256 === "string" &&
    /^[0-9a-f]{64}$/.test(pinned.sha256);
  if (!valid) fail("The pinned release.json is invalid. Run `npm run sync-schemas` to reinstall the copy.");
  return pinned;
}

/** Compares the pinned release with the latest one on the mirror and exits 1 when a newer release changes a schema file or the release was republished. */
function check(pinnedPath, confirmedPath) {
  const pinned = readPinned(pinnedPath);
  const tag = latestTag();
  const order = compareTags(tag, pinned.tag);
  if (order < 0) {
    process.stdout.write(
      `The pinned schemas (${pinned.tag}) are newer than the latest release on the mirror (${tag}), so there is nothing to update.\n`,
    );
    return;
  }
  const zip = download(tag, tempDir("deriv-schemas-zip-"));
  const { dir, files } = extract(zip);
  const sha256 = sha256Of(zip);
  if (order === 0 && sha256 === pinned.sha256) {
    process.stdout.write(`The pinned schemas are up to date (${tag}).\n`);
    return;
  }
  if (order > 0 && sameFiles(dir, dirname(pinnedPath))) {
    process.stdout.write(`The pinned schemas (${pinned.tag}) match the latest release (${tag}), so there is nothing to update.\n`);
    return;
  }
  const lines = [
    order === 0
      ? `The latest release ${tag} was republished with a different schemas.zip (pinned SHA-256 ${pinned.sha256}, latest ${sha256}). Check the release, then run \`npm run sync-schemas\` and open a pull request.`
      : `The pinned schemas (${pinned.tag}) are behind the latest release (${tag}). Run \`npm run sync-schemas\` and open a pull request.`,
  ];
  const missing = missingConfirmed(readJson(confirmedPath), files);
  if (missing.length > 0)
    lines.push(`The release has no schema for these confirmed calls: ${missing.join(", ")}. Update schemas/confirmed.json first.`);
  fail(lines.join("\n"));
}

/** Builds the new copy beside `out`, then swaps it in, so a failure leaves the old copy in place. */
function install(dir, out, release) {
  const target = resolve(out);
  const parent = dirname(target);
  let fresh;
  try {
    mkdirSync(parent, { recursive: true });
    fresh = tempDir(`.${basename(target)}-new-`, parent);
    cpSync(dir, fresh, { recursive: true });
    writeFileSync(join(fresh, "release.json"), release);
  } catch (error) {
    fail(`Couldn't build the new schemas next to ${target}, so the pinned copy is unchanged: ${error.message}`);
  }
  const old = existsSync(target) ? `${fresh}-old` : undefined;
  try {
    if (old !== undefined) renameSync(target, old);
  } catch (error) {
    fail(`Couldn't move the pinned copy aside, so it is unchanged: ${error.message}`);
  }
  try {
    renameSync(fresh, target);
  } catch (error) {
    if (old !== undefined) {
      try {
        renameSync(old, target);
      } catch {
        fail(`Couldn't restore the pinned copy: it is in ${old}. Move it back to ${target}.`);
      }
    }
    fail(`Couldn't move the new schemas into ${target}, so the pinned copy is unchanged: ${error.message}`);
  }
  if (old !== undefined) rmSync(old, { recursive: true, force: true });
}

function main() {
  const { values } = parseArgs({
    options: {
      check: { type: "boolean", default: false },
      zip: { type: "string" },
      tag: { type: "string" },
      out: { type: "string" },
      pinned: { type: "string", default: join(DEFAULT_OUT, "release.json") },
      confirmed: { type: "string", default: fileURLToPath(new URL("../schemas/confirmed.json", import.meta.url)) },
    },
  });

  if (values.check) {
    if (values.zip !== undefined || values.tag !== undefined || values.out !== undefined) fail("--check can't be used with --zip, --tag or --out.");
    check(values.pinned, values.confirmed);
    return;
  }
  const out = values.out ?? DEFAULT_OUT;
  if (values.zip !== undefined && values.tag === undefined) fail("--zip needs --tag.");
  const tag = values.tag ?? latestTag();
  if (!TAG.test(tag)) fail("--tag must be a production release tag, such as production_v20261110_0.");
  const zip = values.zip ?? download(tag, tempDir("deriv-schemas-zip-"));
  if (!existsSync(zip)) fail(`No zip at ${zip}.`);

  const { dir, files } = extract(zip);
  const confirmed = readJson(values.confirmed);
  const missing = missingConfirmed(confirmed, files);
  if (missing.length > 0) fail(`The release has no schema for these confirmed calls: ${missing.join(", ")}. Update schemas/confirmed.json first.`);

  const sha256 = sha256Of(zip);
  install(dir, out, `${JSON.stringify({ tag, sha256 }, null, 2)}\n`);
  process.stdout.write(`Installed the schemas of ${tag} in ${out}.\n`);
}

if (process.argv[1] !== undefined && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  try {
    main();
  } finally {
    cleanUp();
  }
}
