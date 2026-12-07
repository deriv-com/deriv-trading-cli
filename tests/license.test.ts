import { readFileSync } from "node:fs";
import { expect, test } from "vitest";

const root = new URL("../", import.meta.url);
const read = (path: string) => readFileSync(new URL(path, root), "utf8");
const flat = (text: string) => text.replace(/\s+/g, " ");

test("[MITL-001] LICENSE holds the standard MIT text with the Deriv copyright line", () => {
  const license = read("LICENSE");
  expect(license.startsWith("MIT License\n")).toBe(true);
  expect(license.split("\n")).toContain("Copyright (c) 2026 Deriv");
  expect(flat(license)).toContain("Permission is hereby granted, free of charge");
  expect(flat(license)).toContain('THE SOFTWARE IS PROVIDED "AS IS"');
});

test("[MITL-002] package.json declares the MIT license", () => {
  const pkg = JSON.parse(read("package.json")) as Record<string, unknown>;
  expect(pkg.license).toBe("MIT");
});
