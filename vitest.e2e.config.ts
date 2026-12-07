import { defineConfig } from "vitest/config";
import { e2eOutput } from "./tests/e2e/support/output.js";

export default defineConfig({
  test: {
    include: ["tests/e2e/*.e2e.ts"],
    globalSetup: ["tests/e2e/global-setup.ts"],
    fileParallelism: false,
    testTimeout: 60_000,
    ...e2eOutput,
  },
});
