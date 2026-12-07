import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";
import { e2eOutput } from "../../e2e/support/output.js";
import { suiteNamePattern } from "../../e2e/support/suites.js";

const pattern = suiteNamePattern("smoke");

export default defineConfig({
  root: fileURLToPath(new URL(".", import.meta.url)),
  test: {
    include: ["smoke.e2e.ts"],
    ...(pattern && { testNamePattern: pattern }),
    ...e2eOutput,
  },
});
