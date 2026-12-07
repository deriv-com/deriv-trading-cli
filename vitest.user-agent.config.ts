import { defineConfig } from "vitest/config";

if (!process.env.E2E_USER_AGENT) throw new Error("E2E_USER_AGENT is empty, so the user agent guard can't run.");

export default defineConfig({
  test: {
    include: ["tests/e2e-guards.test.ts"],
  },
});
