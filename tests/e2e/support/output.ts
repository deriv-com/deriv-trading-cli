import { E2EReporter } from "./reporter.js";

/** The output settings both E2E configs spread into `test`, so only test names, pass or fail and failed checks reach the log. */
export const e2eOutput = {
  reporters: [new E2EReporter()],
  silent: true,
  onConsoleLog: () => false,
  printConsoleTrace: false,
};
