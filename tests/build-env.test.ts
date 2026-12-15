import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, test } from "vitest";
import { build, removeBuilds } from "./support/build.js";

const root = fileURLToPath(new URL("../", import.meta.url));

function files(dir: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name));
}

function readSources(dir: string): string[] {
  return files(dir).map((file) => readFileSync(file, "utf8"));
}

afterEach(removeBuilds);

describe("build environment", { timeout: 60_000 }, () => {
  test("[CEN-001] a production build connects to api.derivws.com", () => {
    const { dir, status } = build("production");
    expect(status).toBe(0);
    expect(readFileSync(join(dir, "build-env.js"), "utf8")).toContain('"api.derivws.com"');
  });

  test("[CEN-001] a production build signs in on auth.deriv.com and names its environment", () => {
    const { dir, status } = build("production");
    expect(status).toBe(0);
    const text = readFileSync(join(dir, "build-env.js"), "utf8");
    expect(text).toContain('"auth.deriv.com"');
    expect(text).toContain('"production"');
  });

  test("[CEN-001] an unset DERIV_CLI_ENV builds for staging", () => {
    const { dir, status } = build(undefined);
    expect(status).toBe(0);
    const text = readFileSync(join(dir, "build-env.js"), "utf8");
    expect(text).toContain('"staging-api.derivws.com"');
    expect(text).toContain('"staging-auth.deriv.com"');
    expect(text).toContain('"staging"');
  });

  test("[CEN-001] an invalid DERIV_CLI_ENV fails the build and writes no CLI", () => {
    for (const value of ["prod", ""]) {
      const { dir, status, stderr } = build(value);
      expect(status).not.toBe(0);
      expect(stderr).toContain("production");
      expect(stderr).toContain("staging");
      expect(existsSync(join(dir, "cli.js"))).toBe(false);
    }
  });

  test("[CEN-002] a production build contains no staging host", () => {
    const { dir, status } = build("production");
    expect(status).toBe(0);
    for (const text of readSources(dir)) {
      expect(text).not.toContain("staging-api.derivws.");
      expect(text).not.toContain("staging-auth.deriv.");
    }
    const text = readFileSync(join(dir, "build-env.js"), "utf8");
    expect(text).toContain("api.derivws.com");
    expect(text).toContain("auth.deriv.com");
  });

  test("[CEN-005] DERIV_CLI_CLIENT_ID is built in as the client ID", () => {
    for (const env of [undefined, "staging", "production"]) {
      const { dir, status } = build(env, "test-app-123");
      expect(status).toBe(0);
      expect(readFileSync(join(dir, "build-env.js"), "utf8")).toContain('CLIENT_ID = "test-app-123"');
    }
  });

  test("[CEN-005] an unset or empty DERIV_CLI_CLIENT_ID builds a staging build with the official staging app", () => {
    for (const env of [undefined, "staging"]) {
      for (const value of [undefined, ""]) {
        const { dir, status } = build(env, value);
        expect(status).toBe(0);
        expect(readFileSync(join(dir, "build-env.js"), "utf8")).toContain('CLIENT_ID = "350aPN3lr3Pxvjyk5IStI"');
      }
    }
  });

  test("[CEN-005] an unset or empty DERIV_CLI_CLIENT_ID builds a production build with no client ID", () => {
    for (const value of [undefined, ""]) {
      const { dir, status } = build("production", value);
      expect(status).toBe(0);
      expect(readFileSync(join(dir, "build-env.js"), "utf8")).toContain("CLIENT_ID = undefined");
    }
  });
});

test("[CEN-003] the source reads only XDG_CONFIG_HOME, APPDATA, NO_COLOR and FORCE_COLOR, in src/cli.ts", () => {
  const reading: string[] = [];
  for (const file of files(join(root, "src"))) {
    const reads = [...readFileSync(file, "utf8").matchAll(/process\.env(\.\w+)?/g)];
    for (const [, name] of reads) expect([".XDG_CONFIG_HOME", ".APPDATA", ".NO_COLOR", ".FORCE_COLOR"], file).toContain(name);
    if (reads.length > 0) reading.push(relative(root, file));
  }
  expect(reading).toEqual([join("src", "cli.ts")]);
});
