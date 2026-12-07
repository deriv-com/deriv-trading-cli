import { defineConfig } from "vitest/config";
import { e2eOutput } from "./tests/e2e/support/output.js";
import { SignedInSequencer } from "./tests/e2e/support/sequencer.js";
import { e2eSuite, suiteNamePattern } from "./tests/e2e/support/suites.js";

const pattern = suiteNamePattern(e2eSuite(process.env));

export default defineConfig({
  test: {
    include: ["tests/e2e/signed-in/*.e2e.ts"],
    globalSetup: ["tests/e2e/signed-in/global-setup.ts"],
    fileParallelism: false,
    sequence: { sequencer: SignedInSequencer },
    testTimeout: 60_000,
    teardownTimeout: 60_000,
    ...(pattern && { testNamePattern: pattern }),
    ...e2eOutput,
  },
});
