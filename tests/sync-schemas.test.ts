import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, test } from "vitest";

const SCRIPT = fileURLToPath(new URL("../scripts/sync-schemas.mjs", import.meta.url));
const TAG = "production_v20261110_0";
const OPENAPI = { openapi: "3.1.0", paths: { "/v1/health": { get: { responses: {} } } } };
const CONFIRMED = { ws: { time: { socket: "public" } }, rest: [{ method: "GET", path: "/v1/health", sign_in: false }] };

/** Files for a zip that holds every schema `CONFIRMED` needs. */
function validFiles(): Record<string, string> {
  return {
    "time_request.schema.json": '{"type":"object"}',
    "time_response.schema.json": '{"type":"object"}',
    "rest-api-openapi.json": JSON.stringify(OPENAPI),
  };
}

interface Workspace {
  dir: string;
  out: string;
  confirmed: string;
}

function workspace(): Workspace {
  const dir = mkdtempSync(join(tmpdir(), "deriv-sync-"));
  const out = join(dir, "out");
  mkdirSync(out);
  const confirmed = join(dir, "confirmed.json");
  writeFileSync(confirmed, JSON.stringify(CONFIRMED));
  return { dir, out, confirmed };
}

/** Builds a zip of `files` (names may hold a folder) with the `zip` command and returns its path. */
function makeZip(space: Workspace, files: Record<string, string>, name = "schemas.zip"): string {
  const source = mkdtempSync(join(space.dir, "src-"));
  for (const [file, content] of Object.entries(files)) {
    const path = join(source, file);
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, content);
  }
  const zip = join(space.dir, name);
  execFileSync("zip", ["-q", "-r", zip, ...Object.keys(files).map((file) => file.split("/")[0] ?? file)], { cwd: source });
  return zip;
}

/** Renames a same-length entry inside a zip, in its local header and its central directory. */
function renameEntry(zip: string, from: string, to: string): void {
  const bytes = readFileSync(zip);
  const source = Buffer.from(from);
  let at = bytes.indexOf(source);
  while (at !== -1) {
    Buffer.from(to).copy(bytes, at);
    at = bytes.indexOf(source, at + 1);
  }
  writeFileSync(zip, bytes);
}

function sync(space: Workspace, args: string[] = [], env: NodeJS.ProcessEnv = process.env) {
  const result = spawnSync(process.execPath, [SCRIPT, "--out", space.out, "--confirmed", space.confirmed, ...args], { encoding: "utf8", env });
  return { code: result.status, stdout: result.stdout, stderr: result.stderr };
}

/** An environment whose `gh` lists `releases` and downloads `zip`, and whose temp dir is a new empty folder. */
function fakeGh(space: Workspace, releases: object[], zip: string): { env: NodeJS.ProcessEnv; temp: string } {
  const bin = mkdtempSync(join(space.dir, "bin-"));
  const temp = mkdtempSync(join(space.dir, "tmp-"));
  const list = join(space.dir, "releases.json");
  writeFileSync(list, JSON.stringify(releases));
  const gh = join(bin, "gh");
  writeFileSync(
    gh,
    `#!/bin/sh
if [ "$2" = "list" ]; then cat '${list}'; exit 0; fi
if [ "$2" = "download" ]; then
  while [ $# -gt 0 ]; do if [ "$1" = "--dir" ]; then cp '${zip}' "$2/schemas.zip"; fi; shift; done
  exit 0
fi
exit 1
`,
  );
  chmodSync(gh, 0o755);
  return { env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}`, TMPDIR: temp }, temp };
}

const leftovers = (temp: string) => readdirSync(temp).filter((name) => name.startsWith("deriv-schemas-"));

function snapshot(dir: string): Record<string, string> {
  return Object.fromEntries(readdirSync(dir).map((name) => [name, readFileSync(join(dir, name), "utf8")]));
}

describe("scripts/sync-schemas.mjs", () => {
  test("[SCH-006] installs a zip with its tag and SHA-256", () => {
    const space = workspace();
    const zip = makeZip(space, validFiles());
    const result = sync(space, ["--zip", zip, "--tag", TAG]);
    expect(result.stderr).toBe("");
    expect(result.code).toBe(0);
    expect(readdirSync(space.out).sort()).toEqual(["release.json", "rest-api-openapi.json", "time_request.schema.json", "time_response.schema.json"]);
    const sha256 = createHash("sha256").update(readFileSync(zip)).digest("hex");
    expect(JSON.parse(readFileSync(join(space.out, "release.json"), "utf8"))).toEqual({ tag: TAG, sha256 });
    expect(readFileSync(join(space.out, "rest-api-openapi.json"), "utf8")).toBe(JSON.stringify(OPENAPI));
  });

  test("[SCH-006] removes a schema the new zip doesn't have", () => {
    const space = workspace();
    writeFileSync(join(space.out, "old_request.schema.json"), "{}");
    const result = sync(space, ["--zip", makeZip(space, validFiles()), "--tag", TAG]);
    expect(result.code).toBe(0);
    expect(existsSync(join(space.out, "old_request.schema.json"))).toBe(false);
  });

  test("[SCH-006] replaces the copy and leaves no temp folder beside it", () => {
    const space = workspace();
    writeFileSync(join(space.out, "old_request.schema.json"), "{}");
    const zip = makeZip(space, validFiles());
    const before = readdirSync(space.dir).sort();
    const result = sync(space, ["--zip", zip, "--tag", TAG]);
    expect(result.code).toBe(0);
    expect(readdirSync(space.out).sort()).toEqual(["release.json", "rest-api-openapi.json", "time_request.schema.json", "time_response.schema.json"]);
    expect(readdirSync(space.dir).filter((name) => name.startsWith(".out-"))).toEqual([]);
    expect(readdirSync(space.dir).sort()).toEqual(before);
  });

  test("[SCH-006] leaves the old copy unchanged when building the new one fails", () => {
    const space = workspace();
    const parent = join(space.dir, "locked");
    mkdirSync(parent);
    const locked = { ...space, out: join(parent, "out") };
    mkdirSync(locked.out);
    writeFileSync(join(locked.out, "time_request.schema.json"), '{"old":true}');
    writeFileSync(join(locked.out, "release.json"), JSON.stringify({ tag: "production_v20261101_0", sha256: "0".repeat(64) }));
    const before = snapshot(locked.out);
    const zip = makeZip(space, validFiles());
    chmodSync(parent, 0o555);
    try {
      const result = sync(locked, ["--zip", zip, "--tag", TAG]);
      expect(result.code).toBe(1);
      expect(result.stderr).toContain("so the pinned copy is unchanged");
      expect(snapshot(locked.out)).toEqual(before);
      expect(readdirSync(parent)).toEqual(["out"]);
    } finally {
      chmodSync(parent, 0o755);
    }
  });

  test.each([
    ["a parent path", "abcevil.json", "../evil.json"],
    ["a folder", "dir/a.json", undefined],
  ])("[SCH-006] refuses a zip with %s and leaves the folder unchanged", (_name, entry, renamed) => {
    const space = workspace();
    writeFileSync(join(space.out, "kept.json"), "{}");
    const zip = makeZip(space, { ...validFiles(), [entry]: "{}" });
    if (renamed !== undefined) renameEntry(zip, entry, renamed);
    const before = snapshot(space.out);
    const result = sync(space, ["--zip", zip, "--tag", TAG]);
    expect(result.code).not.toBe(0);
    expect(snapshot(space.out)).toEqual(before);
  });

  test.each([
    ["a file that isn't JSON", { "bad.json": "not json" }],
    ["a file not ending in .json", { "notes.txt": "{}" }],
  ])("[SCH-006] refuses a zip with %s", (_name, extra) => {
    const space = workspace();
    writeFileSync(join(space.out, "kept.json"), "{}");
    const result = sync(space, ["--zip", makeZip(space, { ...validFiles(), ...extra }), "--tag", TAG]);
    expect(result.code).not.toBe(0);
    expect(snapshot(space.out)).toEqual({ "kept.json": "{}" });
  });

  test("[SCH-006] refuses a zip with no rest-api-openapi.json", () => {
    const space = workspace();
    const files = validFiles();
    delete files["rest-api-openapi.json"];
    const result = sync(space, ["--zip", makeZip(space, files), "--tag", TAG]);
    expect(result.code).not.toBe(0);
    expect(readdirSync(space.out)).toEqual([]);
  });

  test("[SCH-006] refuses a tag that isn't a production release", () => {
    const space = workspace();
    const result = sync(space, ["--zip", makeZip(space, validFiles()), "--tag", "staging_v20261110_0"]);
    expect(result.code).not.toBe(0);
    expect(readdirSync(space.out)).toEqual([]);
  });

  test("[SCH-006] names a confirmed call that lost its schema and changes nothing", () => {
    const space = workspace();
    const files = validFiles();
    delete files["time_request.schema.json"];
    const result = sync(space, ["--zip", makeZip(space, files), "--tag", TAG]);
    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain("time");
    expect(readdirSync(space.out)).toEqual([]);
  });

  test("[SCH-006] names a confirmed REST operation missing from the OpenAPI file", () => {
    const space = workspace();
    const files = { ...validFiles(), "rest-api-openapi.json": JSON.stringify({ openapi: "3.1.0", paths: {} }) };
    const result = sync(space, ["--zip", makeZip(space, files), "--tag", TAG]);
    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain("GET /v1/health");
  });

  test("[SCH-006] skips a draft release and installs the newest published one", () => {
    const space = workspace();
    const releases = [
      { tagName: "production_v20261111_0", isPrerelease: false, isDraft: true },
      { tagName: "production_v20261110_1", isPrerelease: true, isDraft: false },
      { tagName: TAG, isPrerelease: false, isDraft: false },
    ];
    const { env } = fakeGh(space, releases, makeZip(space, validFiles()));
    const result = sync(space, [], env);
    expect(result.stderr).toBe("");
    expect(result.code).toBe(0);
    expect((JSON.parse(readFileSync(join(space.out, "release.json"), "utf8")) as { tag: string }).tag).toBe(TAG);
  });

  test("[SCH-006] leaves no temp folder after a successful run", () => {
    const space = workspace();
    const { env, temp } = fakeGh(space, [{ tagName: TAG, isPrerelease: false, isDraft: false }], makeZip(space, validFiles()));
    const result = sync(space, [], env);
    expect(result.code).toBe(0);
    expect(leftovers(temp)).toEqual([]);
  });

  test("[SCH-006] leaves no temp folder after a run that fails the confirmed check", () => {
    const space = workspace();
    const files = validFiles();
    delete files["time_request.schema.json"];
    const { env, temp } = fakeGh(space, [{ tagName: TAG, isPrerelease: false, isDraft: false }], makeZip(space, files));
    const result = sync(space, [], env);
    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain("time");
    expect(leftovers(temp)).toEqual([]);
  });

  test("[SCH-006] names the folder holding the old copy when it can't be moved back", () => {
    const space = workspace();
    writeFileSync(join(space.out, "time_request.schema.json"), '{"old":true}');
    const before = snapshot(space.out);
    const zip = makeZip(space, validFiles());
    const preload = join(space.dir, "rename-fails.mjs");
    writeFileSync(
      preload,
      `import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const rename = fs.renameSync;
fs.renameSync = (from, to) => {
  if (to === process.env.FAIL_RENAME_TO) throw new Error("rename refused");
  return rename(from, to);
};
syncBuiltinESMExports();
`,
    );
    const result = spawnSync(
      process.execPath,
      ["--import", pathToFileURL(preload).href, SCRIPT, "--out", space.out, "--confirmed", space.confirmed, "--zip", zip, "--tag", TAG],
      { encoding: "utf8", env: { ...process.env, FAIL_RENAME_TO: space.out } },
    );
    expect(result.status).toBe(1);
    const aside = readdirSync(space.dir).filter((name) => /^\.out-new-.*-old$/.test(name));
    expect(aside).toHaveLength(1);
    const kept = join(space.dir, aside[0] ?? "");
    expect(result.stderr).toBe(`Couldn't restore the pinned copy: it is in ${kept}. Move it back to ${space.out}.\n`);
    expect(snapshot(kept)).toEqual(before);
    expect(existsSync(space.out)).toBe(false);
  });

  test("[SCH-006] names an extracted entry that isn't a regular file", async () => {
    const { irregularEntry } = (await import(pathToFileURL(SCRIPT).href)) as { irregularEntry(dir: string): string | undefined };
    const dir = mkdtempSync(join(tmpdir(), "deriv-sync-entries-"));
    writeFileSync(join(dir, "time_request.schema.json"), "{}");
    expect(irregularEntry(dir)).toBeUndefined();
    symlinkSync("/etc/hosts", join(dir, "link.json"));
    expect(irregularEntry(dir)).toBe("link.json");
  });
});

describe("scripts/sync-schemas.mjs --check", () => {
  const NEWER = "production_v20261111_0";
  const published = (tag: string) => [{ tagName: tag, isPrerelease: false, isDraft: false }];
  const sha256 = (zip: string) => createHash("sha256").update(readFileSync(zip)).digest("hex");

  /** Pins `tag` and `sha` in `space.out/release.json` and runs the check against it. */
  function check(space: Workspace, pinned: { tag: string; sha256: string }, env: NodeJS.ProcessEnv, args: string[] = []) {
    const release = join(space.out, "release.json");
    writeFileSync(release, JSON.stringify(pinned));
    const result = spawnSync(process.execPath, [SCRIPT, "--check", "--pinned", release, "--confirmed", space.confirmed, ...args], {
      encoding: "utf8",
      env,
    });
    return { code: result.status, stdout: result.stdout, stderr: result.stderr };
  }

  /** Writes `files` into the pinned folder, `space.out`. */
  function pin(space: Workspace, files: Record<string, string>): void {
    for (const [name, content] of Object.entries(files)) writeFileSync(join(space.out, name), content);
  }

  test("[SCH-007] exits 0 when the pinned tag and SHA-256 match the latest release", () => {
    const space = workspace();
    const zip = makeZip(space, validFiles());
    const { env, temp } = fakeGh(space, published(TAG), zip);
    const result = check(space, { tag: TAG, sha256: sha256(zip) }, env);
    expect(result.stderr).toBe("");
    expect(result.stdout).toBe(`The pinned schemas are up to date (${TAG}).\n`);
    expect(result.code).toBe(0);
    expect(leftovers(temp)).toEqual([]);
  });

  test("[SCH-007] exits 0 naming both tags when a newer release has the same files", () => {
    const space = workspace();
    pin(space, validFiles());
    const { env, temp } = fakeGh(space, published(NEWER), makeZip(space, validFiles()));
    const result = check(space, { tag: TAG, sha256: "0".repeat(64) }, env);
    expect(result.stderr).toBe("");
    expect(result.stdout).toBe(`The pinned schemas (${TAG}) match the latest release (${NEWER}), so there is nothing to update.\n`);
    expect(result.code).toBe(0);
    expect(leftovers(temp)).toEqual([]);
  });

  test("[SCH-007] exits 1 naming both tags when a newer release changes a file", () => {
    const space = workspace();
    pin(space, { ...validFiles(), "time_response.schema.json": '{"type":"string"}' });
    const zip = makeZip(space, validFiles());
    const { env } = fakeGh(space, published(NEWER), zip);
    const result = check(space, { tag: TAG, sha256: sha256(zip) }, env);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain(
      `The pinned schemas (${TAG}) are behind the latest release (${NEWER}). Run \`npm run sync-schemas\` and open a pull request.`,
    );
    expect(result.stderr).not.toContain("no schema for these confirmed calls");
  });

  test.each([
    ["adds a file", validFiles(), { ...validFiles(), "ping_request.schema.json": '{"type":"object"}' }],
    ["drops a file", { ...validFiles(), "ping_request.schema.json": '{"type":"object"}' }, validFiles()],
  ])("[SCH-007] exits 1 when a newer release %s", (_name, pinnedFiles, zipFiles) => {
    const space = workspace();
    pin(space, pinnedFiles);
    const { env } = fakeGh(space, published(NEWER), makeZip(space, zipFiles));
    const result = check(space, { tag: TAG, sha256: "0".repeat(64) }, env);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain(`The pinned schemas (${TAG}) are behind the latest release (${NEWER}).`);
    expect(result.stdout).not.toContain("match the latest release");
  });

  test("[SCH-007] exits 1 when the pinned folder holds an entry that isn't a file", () => {
    const space = workspace();
    const pinned = validFiles();
    delete pinned["time_request.schema.json"];
    pin(space, pinned);
    mkdirSync(join(space.out, "time_request.schema.json"));
    const { env } = fakeGh(space, published(NEWER), makeZip(space, validFiles()));
    const result = check(space, { tag: TAG, sha256: "0".repeat(64) }, env);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain(`The pinned schemas (${TAG}) are behind the latest release (${NEWER}).`);
    expect(result.stderr).not.toContain("EISDIR");
  });

  test("[SCH-007] sameFiles compares names and bytes and rejects a pinned symlink", async () => {
    const { sameFiles } = (await import(pathToFileURL(SCRIPT).href)) as { sameFiles(extractedDir: string, pinnedDir: string): boolean };
    const extracted = mkdtempSync(join(tmpdir(), "deriv-sync-same-"));
    const pinned = mkdtempSync(join(tmpdir(), "deriv-sync-same-"));
    const outside = mkdtempSync(join(tmpdir(), "deriv-sync-same-"));
    for (const dir of [extracted, pinned]) writeFileSync(join(dir, "time_request.schema.json"), '{"type":"object"}');
    writeFileSync(join(extracted, "release.json"), '{"tag":"a"}');
    writeFileSync(join(pinned, "release.json"), '{"tag":"b"}');
    expect(sameFiles(extracted, pinned)).toBe(true);
    const target = join(outside, "time_request.schema.json");
    writeFileSync(target, '{"type":"object"}');
    rmSync(join(pinned, "time_request.schema.json"));
    symlinkSync(target, join(pinned, "time_request.schema.json"));
    expect(sameFiles(extracted, pinned)).toBe(false);
  });

  test("[SCH-007] exits 1 naming both SHA-256s when the tag matches but the zip was republished", () => {
    const space = workspace();
    const zip = makeZip(space, validFiles());
    const { env } = fakeGh(space, published(TAG), zip);
    const result = check(space, { tag: TAG, sha256: "0".repeat(64) }, env);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain(
      `The latest release ${TAG} was republished with a different schemas.zip (pinned SHA-256 ${"0".repeat(64)}, latest ${sha256(zip)}). Check the release, then run \`npm run sync-schemas\` and open a pull request.`,
    );
    expect(result.stderr).not.toContain("are behind");
  });

  test("[SCH-007] exits 0 when the pinned tag is newer than the latest release", () => {
    const space = workspace();
    const { env, temp } = fakeGh(space, published(TAG), makeZip(space, validFiles()));
    const result = check(space, { tag: NEWER, sha256: "0".repeat(64) }, env);
    expect(result.stderr).toBe("");
    expect(result.stdout).toBe(
      `The pinned schemas (${NEWER}) are newer than the latest release on the mirror (${TAG}), so there is nothing to update.\n`,
    );
    expect(result.code).toBe(0);
    expect(leftovers(temp)).toEqual([]);
  });

  test("[SCH-007] adds the coverage line when the newer zip misses a confirmed call", () => {
    const space = workspace();
    const files = validFiles();
    delete files["time_request.schema.json"];
    const { env } = fakeGh(space, published(NEWER), makeZip(space, files));
    const result = check(space, { tag: TAG, sha256: "0".repeat(64) }, env);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain(`are behind the latest release (${NEWER})`);
    expect(result.stderr).toContain("The release has no schema for these confirmed calls: time.");
  });

  test("[SCH-007] exits 1 with the zip check's message when the latest zip fails it", () => {
    const space = workspace();
    const { env } = fakeGh(space, published(NEWER), makeZip(space, { ...validFiles(), "notes.txt": "{}" }));
    const result = check(space, { tag: TAG, sha256: "0".repeat(64) }, env);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("The zip holds a file that isn't .json: notes.txt");
  });

  test.each([
    ["--zip", "x.zip"],
    ["--tag", TAG],
    ["--out", "out"],
  ])("[SCH-007] refuses --check with %s", (flag, value) => {
    const space = workspace();
    const result = check(space, { tag: TAG, sha256: "0".repeat(64) }, process.env, [flag, value]);
    expect(result.code).toBe(1);
    expect(result.stderr).toBe("--check can't be used with --zip, --tag or --out.\n");
  });

  test.each([
    ["no tag", JSON.stringify({ sha256: "0".repeat(64) })],
    ["a malformed tag", JSON.stringify({ tag: "production_v2026", sha256: "0".repeat(64) })],
    ["a malformed sha256", JSON.stringify({ tag: TAG, sha256: "abc" })],
    ["a value that isn't an object", "[]"],
    ["text that isn't JSON", "{"],
  ])("[SCH-007] a pinned release.json with %s is reported as invalid", (_name, text) => {
    const space = workspace();
    const { env } = fakeGh(space, published(NEWER), makeZip(space, validFiles()));
    const release = join(space.out, "release.json");
    writeFileSync(release, text);
    const result = spawnSync(process.execPath, [SCRIPT, "--check", "--pinned", release, "--confirmed", space.confirmed], { encoding: "utf8", env });
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe("The pinned release.json is invalid. Run `npm run sync-schemas` to reinstall the copy.\n");
    expect(result.stderr).not.toContain("undefined");
  });

  test("[SCH-007] a missing pinned release.json is reported as invalid", () => {
    const space = workspace();
    const result = spawnSync(process.execPath, [SCRIPT, "--check", "--pinned", join(space.out, "release.json"), "--confirmed", space.confirmed], {
      encoding: "utf8",
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toBe("The pinned release.json is invalid. Run `npm run sync-schemas` to reinstall the copy.\n");
  });

  test("[SCH-007] writes nothing to the output folder", () => {
    const space = workspace();
    const repoRelease = fileURLToPath(new URL("../schemas/deriv-api-v2/release.json", import.meta.url));
    const repoBefore = readFileSync(repoRelease, "utf8");
    const { env } = fakeGh(space, published(NEWER), makeZip(space, validFiles()));
    writeFileSync(join(space.out, "release.json"), JSON.stringify({ tag: TAG, sha256: "0".repeat(64) }));
    const before = snapshot(space.out);
    const result = check(space, { tag: TAG, sha256: "0".repeat(64) }, env);
    expect(result.code).toBe(1);
    expect(snapshot(space.out)).toEqual(before);
    expect(readFileSync(repoRelease, "utf8")).toBe(repoBefore);
  });
});
