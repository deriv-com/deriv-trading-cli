import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";
import { e2eOutput } from "../../e2e/support/output.js";

export default defineConfig({
  root: fileURLToPath(new URL(".", import.meta.url)),
  test: {
    include: ["output.e2e.ts"],
    ...e2eOutput,
  },
});
