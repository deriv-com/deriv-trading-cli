import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, test } from "vitest";
import { copyForPack, packedPaths } from "./support/pack.js";
import { snapshot } from "./support/snapshot.js";
import { flat } from "./support/source.js";

const root = fileURLToPath(new URL("../", import.meta.url));
const self = "tests/test-isolation.test.ts";

/** Every guarded npm or npx call in `sources` whose `cwd` is not the temporary copy `copy` (a missing `cwd` included), as `file: call`. */
function rootNpmCalls(sources: [file: string, source: string][]): string[] {
  const found: string[] = [];
  for (const [file, source] of sources) {
    const text = flat(source);
    for (const match of text.matchAll(/"npm",\["(?:pack|publish|exec|x)"|"npx",\[/g)) {
      let depth = 0;
      let end = match.index;
      for (; end < text.length; end++) {
        const char = text[end];
        if (char === "(" || char === "[" || char === "{") depth++;
        else if (char === ")" || char === "]" || char === "}") {
          if (depth === 0) break;
          depth--;
        }
      }
      const call = text.slice(match.index, end);
      const cwd = /\bcwd:\s*(\w+)/.exec(call)?.[1];
      if (cwd !== "copy") found.push(`${file}: ${call}`);
    }
  }
  return found;
}

const PACK_TIMEOUT = 30_000;
const temps: string[] = [];

afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const tempDir = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
};

describe("[TSI-001] packing never rebuilds the shared dist", () => {
  test("[TSI-001] the copy's package.json has no prepack, prepare or postpack script and keeps every other field", () => {
    const copy = copyForPack();
    temps.push(copy);
    const original = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { scripts: Record<string, string> };
    const copied = JSON.parse(readFileSync(join(copy, "package.json"), "utf8")) as { scripts: Record<string, string> };
    expect(copy).not.toBe(root);
    expect(copied.scripts).not.toHaveProperty("prepack");
    expect(copied.scripts).not.toHaveProperty("prepare");
    expect(copied.scripts).not.toHaveProperty("postpack");
    const scripts = Object.fromEntries(Object.entries(original.scripts).filter(([name]) => !["prepack", "prepare", "postpack"].includes(name)));
    expect(copied).toEqual({ ...original, scripts });
  });

  test(
    "[TSI-001] the repo root's dist is unchanged after a pack",
    () => {
      const dist = join(root, "dist");
      const before = snapshot(dist);
      expect(Object.keys(before).length).toBeGreaterThan(0);
      packedPaths();
      expect(snapshot(dist)).toEqual(before);
    },
    PACK_TIMEOUT,
  );
});

describe("[TSI-002] the packed copy holds what npm would pack from the repo root", () => {
  test(
    "[TSI-002] the packed copy holds the always-packed files, dist and schemas",
    () => {
      expect(packedPaths()).toEqual(
        expect.arrayContaining([
          "package.json",
          "README.md",
          "LICENSE",
          "npm-shrinkwrap.json",
          "dist/cli.js",
          "dist/build-env.js",
          "schemas/confirmed.json",
        ]),
      );
    },
    PACK_TIMEOUT,
  );

  test(
    "[TSI-002] an extra folder named in files shows in the pack",
    () => {
      const fixture = tempDir("deriv-pack-fixture-");
      writeFileSync(
        join(fixture, "package.json"),
        JSON.stringify({ name: "pack-fixture", version: "1.0.0", files: ["dist", "extra"], scripts: { prepare: "exit 1" } }),
      );
      for (const folder of ["dist", "extra", "ignored"]) mkdirSync(join(fixture, folder));
      writeFileSync(join(fixture, "dist", "index.js"), "");
      writeFileSync(join(fixture, "extra", "note.txt"), "extra");
      writeFileSync(join(fixture, "ignored", "skip.txt"), "skip");
      const paths = packedPaths(fixture);
      expect(paths).toEqual(expect.arrayContaining(["package.json", "dist/index.js", "extra/note.txt"]));
      expect(paths).not.toContain("ignored/skip.txt");
    },
    PACK_TIMEOUT,
  );

  const binFixture = (pkg: Record<string, unknown>): string => {
    const fixture = tempDir("deriv-pack-fixture-");
    writeFileSync(
      join(fixture, "package.json"),
      JSON.stringify({ name: "pack-fixture", version: "1.0.0", files: ["dist"], scripts: { prepare: "exit 1" }, ...pkg }),
    );
    for (const folder of ["dist", "lib", "tool", "ignored"]) mkdirSync(join(fixture, folder));
    writeFileSync(join(fixture, "dist", "index.js"), "");
    writeFileSync(join(fixture, "lib", "index.js"), "");
    writeFileSync(join(fixture, "tool", "run.js"), "");
    writeFileSync(join(fixture, "ignored", "skip.txt"), "skip");
    return fixture;
  };

  test(
    "[TSI-002] the main and bin targets show in the pack even when files leaves them out",
    () => {
      const paths = packedPaths(binFixture({ main: "lib/index.js", bin: { tool: "tool/run.js" } }));
      expect(paths).toEqual(expect.arrayContaining(["package.json", "dist/index.js", "lib/index.js", "tool/run.js"]));
      expect(paths).not.toContain("ignored/skip.txt");
    },
    PACK_TIMEOUT,
  );

  test(
    "[TSI-002] a string bin target shows in the pack",
    () => {
      const paths = packedPaths(binFixture({ bin: "tool/run.js" }));
      expect(paths).toEqual(expect.arrayContaining(["package.json", "dist/index.js", "tool/run.js"]));
      expect(paths).not.toContain("ignored/skip.txt");
    },
    PACK_TIMEOUT,
  );

  test("[TSI-002] a files entry that does not exist is refused", () => {
    const fixture = tempDir("deriv-pack-fixture-");
    writeFileSync(join(fixture, "package.json"), JSON.stringify({ name: "pack-fixture", version: "1.0.0", files: ["dist", "missing"] }));
    mkdirSync(join(fixture, "dist"));
    writeFileSync(join(fixture, "dist", "index.js"), "");
    expect(() => copyForPack(fixture)).toThrow(/missing/);
  });
});

describe("[TSI-003] npm and npx working directory guard", () => {
  test("[TSI-003] reports a pack with cwd: root", () => {
    const source = `const out = execFileSync("npm", ["pack", "--dry-run", "--json"], { cwd: root, encoding: "utf8" });`;
    const found = rootNpmCalls([["tests/a.test.ts", source]]);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatch(/^tests\/a\.test\.ts: "npm",\["pack","--dry-run","--json"\]/);
  });

  test("[TSI-003] reports a publish with no cwd", () => {
    const source = `spawnSync(\n  "npm",\n  ["publish", "--dry-run"],\n  { encoding: "utf8" },\n);`;
    const found = rootNpmCalls([["tests/b.test.ts", source]]);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatch(/^tests\/b\.test\.ts: "npm",\["publish","--dry-run"\]/);
  });

  test.each(["cwd: repoRoot", "cwd: process.cwd()", "cwd: undefined", 'cwd: join(root, ".")'])(
    "[TSI-003] reports a guarded call whose cwd is not the temporary copy (%s)",
    (cwd) => {
      const found = rootNpmCalls([["tests/a.test.ts", `execFileSync("npm", ["pack", "--dry-run", "--json"], { ${cwd} });`]]);
      expect(found).toHaveLength(1);
      expect(found[0]).toMatch(/^tests\/a\.test\.ts: /);
    },
  );

  test.each(['"npx", ["--no-install", "deriv"]', '"npm", ["exec", "--", "deriv"]', '"npm", ["x", "--", "deriv"]'])(
    "[TSI-003] checks the working directory for %s",
    (command) => {
      for (const options of [", { cwd: root }", ""]) {
        const call = `execFileSync(${command}${options});`;
        expect(rootNpmCalls([["tests/bin.test.ts", call]])).toEqual([`tests/bin.test.ts: ${flat(command + options)}`]);
      }
      expect(rootNpmCalls([["tests/bin.test.ts", `execFileSync(${command}, { cwd: copy });`]])).toEqual([]);
    },
  );

  test("[TSI-003] allows a pack or publish with cwd: copy", () => {
    const source = [
      `execFileSync("npm", ["pack", "--dry-run", "--json"], { cwd: copy, encoding: "utf8" });`,
      `spawnSync("npm", ["publish", "--dry-run"], {\n  cwd: copy,\n  env,\n  encoding: "utf8",\n});`,
    ].join("\n");
    expect(rootNpmCalls([["tests/c.test.ts", source]])).toEqual([]);
  });

  test("[TSI-003] no test runs npm pack, npm publish, npm exec or npx in the repo root", () => {
    const files = (readdirSync(join(root, "tests"), { recursive: true }) as string[])
      .map((file) => `tests/${file.split("\\").join("/")}`)
      .filter((file) => file.endsWith(".ts") && file !== self);
    expect(rootNpmCalls(files.map((file) => [file, readFileSync(join(root, file), "utf8")]))).toEqual([]);
  });
});
