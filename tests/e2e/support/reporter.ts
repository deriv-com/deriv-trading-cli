import type { Reporter, SerializedError, TestCase, TestModule } from "vitest/node";

const LABELS = { passed: "PASS", failed: "FAIL", skipped: "SKIP", pending: "SKIP" } as const;

/** Vitest's own text for a test or hook that ran past its time limit. */
const TIMEOUT = /^(Test|Hook) timed out in \d+ms/;

/** The indented line for one error: a check's message, `timed out`, or else only `unexpected error`, so no reply is printed. */
export function errorLine(error: Partial<SerializedError> | undefined): string {
  const message = typeof error?.message === "string" ? error.message : undefined;
  if (error?.name === "E2ECheckError" && message !== undefined) return `  ${message}`;
  if (message !== undefined && TIMEOUT.test(message)) return "  timed out";
  return "  unexpected error";
}

/** The errors a module had outside its tests, such as in an `afterAll` hook. */
function moduleErrors(testModule: TestModule): ReadonlyArray<SerializedError> {
  return [...testModule.errors(), ...[...testModule.children.allSuites()].flatMap((suite) => suite.errors())];
}

/** Whether a module failed outside its tests, whether or not a test failed too. */
function moduleLevelFailure(testModule: TestModule, errors: ReadonlyArray<SerializedError>): boolean {
  if (errors.length > 0) return true;
  return testModule.state() === "failed" && [...testModule.children.allTests("failed")].length === 0;
}

/** Writes `PASS|FAIL|SKIP <test name>` per test, a line per error of a failure (see `errorLine`), and one counts line. */
export class E2EReporter implements Reporter {
  private counts = { passed: 0, failed: 0, skipped: 0 };

  constructor(private readonly write: (line: string) => void = (line) => process.stdout.write(`${line}\n`)) {}

  onTestRunStart(): void {
    this.counts = { passed: 0, failed: 0, skipped: 0 };
  }

  onTestCaseResult(testCase: TestCase): void {
    const result = testCase.result();
    this.counts[result.state === "pending" ? "skipped" : result.state] += 1;
    this.write(`${LABELS[result.state]} ${testCase.fullName}`);
    if (result.state === "failed") this.writeErrors(result.errors ?? []);
  }

  onTestRunEnd(testModules: ReadonlyArray<TestModule>, unhandledErrors: ReadonlyArray<SerializedError>): void {
    for (const testModule of testModules) {
      const errors = moduleErrors(testModule);
      if (!moduleLevelFailure(testModule, errors)) continue;
      this.write(`FAIL ${testModule.relativeModuleId} hook or module error`);
      this.writeErrors(errors);
    }
    for (const error of unhandledErrors) {
      this.write("FAIL unhandled error");
      this.writeErrors([error]);
    }
    const { passed, failed, skipped } = this.counts;
    this.write(`${passed} passed, ${failed} failed, ${skipped} skipped`);
  }

  private writeErrors(errors: ReadonlyArray<Partial<SerializedError>>): void {
    for (const error of errors) this.write(errorLine(error));
  }
}
