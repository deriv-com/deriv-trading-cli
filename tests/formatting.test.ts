import { readFileSync } from "node:fs";
import { expect, test } from "vitest";

const readJson = (path: string): Record<string, unknown> => JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8"));

type Package = { devDependencies: Record<string, string>; scripts: Record<string, string> };
type Shrinkwrap = { packages: Record<string, { version?: string; dev?: boolean }> };

test("[FMT-001] Prettier is pinned to an exact version that matches npm-shrinkwrap.json", () => {
  const version = (readJson("../package.json") as Package).devDependencies.prettier;
  expect(version).toMatch(/^\d+\.\d+\.\d+$/);
  const locked = (readJson("../npm-shrinkwrap.json") as Shrinkwrap).packages["node_modules/prettier"];
  expect(locked?.version).toBe(version);
  expect(locked?.dev).toBe(true);
});

test("[FMT-001] .prettierrc.json sets only printWidth and trailingComma", () => {
  expect(readJson("../.prettierrc.json")).toEqual({ printWidth: 150, trailingComma: "all" });
});

test("[FMT-001] .prettierignore leaves Markdown, schemas/ and npm-shrinkwrap.json alone", () => {
  const lines = readFileSync(new URL("../.prettierignore", import.meta.url), "utf8").split("\n");
  expect(lines).toEqual(expect.arrayContaining(["*.md", "schemas/", "npm-shrinkwrap.json"]));
});

test("[FMT-002] format and format:check run Prettier over code files only", () => {
  const { scripts } = readJson("../package.json") as Package;
  expect(scripts.format).toBe('prettier --write "**/*.{ts,mjs,js}"');
  expect(scripts["format:check"]).toBe('prettier --check "**/*.{ts,mjs,js}"');
});
