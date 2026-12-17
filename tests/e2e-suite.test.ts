import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { beforeAll, describe, expect, test, vi } from "vitest";
import { ExitCode } from "../src/exit-codes.js";
import {
  apiCodeNote,
  check,
  checkExit,
  COMMAND_PATHS,
  commandLabel,
  E2ECheckError,
  exitNote,
  lastErrorRecord,
  parseJsonList,
  parseJsonRecord,
} from "./e2e/support/check.js";
import { CLI_TIMEOUT_MS, cliEnv, cliLabel, cliPath, REPO_ROOT, withConfigHome } from "./e2e/support/cli.js";
import { e2eEnvironment, readBuildEnv } from "./e2e/support/environment.js";
import ts from "typescript";
import type { SerializedError, TestCase, TestModule } from "vitest/node";
import { e2eOutput } from "./e2e/support/output.js";
import { E2EReporter } from "./e2e/support/reporter.js";
import { SignedInSequencer } from "./e2e/support/sequencer.js";
import { checkStake, STAKES } from "./e2e/support/stakes.js";
import { e2eSuite, SIGNED_IN_FILES, signedInOrder, SMOKE_SIGNED_IN_TESTS, suiteNamePattern } from "./e2e/support/suites.js";
import { runCard, scriptArgs, shellWords, stripControlCodes } from "./e2e/support/terminal.js";
import {
  ACCOUNT_LIST_RETRY_MS,
  acceptConsent,
  assertSignedInPreconditions,
  beforeDeadline,
  BROWSER_LAUNCH_TIMEOUT_MS,
  BROWSER_PAGE_TIMEOUT_MS,
  CANCEL_GAP_MS,
  checkClosed,
  checkLeftovers,
  checkRunEnded,
  CLEANUP_LISTING_CAP_MS,
  cleanupAfter,
  CLI_CALLBACK_DEADLINE_MS,
  CliExitError,
  closeLeftovers,
  CONSENT_TIMEOUT_MS,
  CONTRACT_CHANGE_GAP_MS,
  CONTRACT_CLOSE_MS,
  contractUpdateTooFrequent,
  type ContractState,
  leftoversBudget,
  LEFTOVERS_HOOK_MS,
  LOGIN_TIMEOUT_MS,
  newIds,
  RATE_LIMIT_BACKOFF_MS,
  RATE_LIMIT_WAIT_MS,
  rateLimited,
  realUsdAccount,
  runEnded,
  runStatusIn,
  runWithRetry,
  SAME_START_RETRY_MS,
  sameStartSellTime,
  SETTLE_MS,
  SIGN_IN_STEP_LIMITS_MS,
  signedInPreconditions,
  smallestMultiplier,
  stopRunAfter,
  TOO_FREQUENT_RETRY_MS,
  waitSince,
  waitUntilSellable,
  withinLimit,
} from "./e2e/signed-in/preconditions.js";
import { checkInstalledPackage, checkPackageVersion, packageVersion, runBin } from "./e2e/support/package.js";
import { e2eFiles, filesUnder, signedInFiles, titlesIn } from "./support/e2e-files.js";
import { flat, testStart } from "./support/source.js";

describe("E2E config folders", () => {
  test("[E2E-002] A new folder per public test", async () => {
    const first = await withConfigHome(async (configHome) => {
      expect(existsSync(configHome)).toBe(true);
      return configHome;
    });
    const second = await withConfigHome(async (configHome) => configHome);
    expect(first).not.toBe(second);
    expect(dirname(first)).toBe(tmpdir());
    expect(dirname(second)).toBe(tmpdir());
    expect(existsSync(first)).toBe(false);
    expect(existsSync(second)).toBe(false);
  });

  test("[E2E-002] The developer's folder is never used", async () => {
    await withConfigHome(async (configHome) => {
      const env = cliEnv({ XDG_CONFIG_HOME: "/home/dev/.config", PATH: "/usr/bin" }, configHome);
      expect(env.XDG_CONFIG_HOME).toBe(configHome);
      expect(Object.values(env)).not.toContain("/home/dev/.config");
      expect(env.PATH).toBe("/usr/bin");
    });
  });

  test("[E2E-002] The developer's folder is never used: nor the Windows config folder", async () => {
    await withConfigHome(async (configHome) => {
      const env = cliEnv({ APPDATA: "C:\\Users\\dev\\AppData\\Roaming", PATH: "/usr/bin" }, configHome);
      expect(env.APPDATA).toBe(configHome);
      expect(Object.values(env)).not.toContain("C:\\Users\\dev\\AppData\\Roaming");
    });
    const context = readFileSync(join(REPO_ROOT, "src/context.ts"), "utf8");
    const read = [
      ...context
        .slice(context.indexOf("export interface CliEnv"), context.indexOf("}", context.indexOf("export interface CliEnv")))
        .matchAll(/^\s+(\w+)\?:/gm),
    ].map((match) => match[1]);
    expect(read.sort()).toEqual(["APPDATA", "XDG_CONFIG_HOME"]);
  });

  test("[E2E-002] The developer's folder is never used: nor the test account's variables", () => {
    const env = cliEnv(
      { E2E_EMAIL: "planted-email@example.com", E2E_PASSWORD: "planted-password", E2E_USER_AGENT: "planted-agent", PATH: "/usr/bin" },
      "/tmp/x",
    );
    expect(env).toEqual({ PATH: "/usr/bin", XDG_CONFIG_HOME: "/tmp/x", APPDATA: "/tmp/x" });
  });

  test("[CLS-010] The CLI child processes never inherit the color variables", () => {
    const env = cliEnv({ FORCE_COLOR: "1", NO_COLOR: "1", PATH: "/usr/bin" }, "/tmp/x");
    expect(env).not.toHaveProperty("FORCE_COLOR");
    expect(env).not.toHaveProperty("NO_COLOR");
    expect(env.PATH).toBe("/usr/bin");
  });

  test("[E2E-002] A new folder per public test: removed after a failure", async () => {
    let seen = "";
    await expect(
      withConfigHome(async (configHome) => {
        seen = configHome;
        throw new Error("planted failure");
      }),
    ).rejects.toThrow("planted failure");
    expect(existsSync(seen)).toBe(false);
  });
});

describe("E2E check messages", () => {
  const planted = "planted-reply-7f3a <html>not json";

  test("[E2E-005] Output that isn't JSON", () => {
    const label = commandLabel(["market", "symbols", "--output", "json"]);
    let message = "";
    try {
      parseJsonList(label, planted);
    } catch (error) {
      expect(error).toBeInstanceOf(E2ECheckError);
      message = (error as Error).message;
    }
    expect(message).toBe("deriv market symbols: stdout is a JSON list");
    expect(message).not.toContain("planted");
    expect(message).not.toContain("html");
  });

  test("[E2E-005] Output that isn't JSON: a record", () => {
    expect(() => parseJsonRecord("deriv quote", "[1]")).toThrow(new E2ECheckError("deriv quote: stdout is a JSON record"));
    expect(() => parseJsonRecord("deriv quote", planted)).toThrow(/^deriv quote: stdout is a JSON record$/);
    expect(parseJsonRecord("deriv quote", '{"a":1}')).toEqual({ a: 1 });
    expect(parseJsonList("deriv market symbols", '[{"a":1}]')).toEqual([{ a: 1 }]);
  });

  test("[E2E-005] A contract ID is left out", () => {
    const label = commandLabel(["trade", "sell", "250331908408", "--output", "json"]);
    expect(label).toBe("deriv trade sell");
    expect(() => check(label, "exits 0", false)).toThrow(/^deriv trade sell: exits 0$/);
    try {
      check(label, "exits 0", false);
    } catch (error) {
      expect((error as Error).message).not.toContain("250331908408");
    }
    expect(() => check(label, "exits 0", true)).not.toThrow();
  });

  test("[E2E-005] A contract ID is left out: labels stop at the first value", () => {
    expect(commandLabel(["quote", "R_100", "--type", "CALL"])).toBe("deriv quote");
    expect(commandLabel(["api", "ws", '{"portfolio":1}'])).toBe("deriv api ws");
    expect(commandLabel(["auto", "stop", "run-123"])).toBe("deriv auto stop");
    expect(commandLabel(["profit-table", "--output", "json"])).toBe("deriv profit-table");
  });

  test("[E2E-005] A contract ID is left out: labels hold only command paths, never an operand", () => {
    for (const operand of ["abcdefgh", "run-planted-abc", "martingale"]) {
      for (const args of [
        ["auto", "stop", operand],
        ["auto", "get", operand, "--output", "json"],
        ["trade", "sell", operand],
        ["schema", operand],
        [operand, "--output", "json"],
      ]) {
        expect(commandLabel(args), args.join(" ")).not.toContain(operand);
      }
    }
    expect(commandLabel(["auto", "start", "martingale", "R_100"])).toBe("deriv auto start");
    expect(commandLabel(["schema", "ticks"])).toBe("deriv schema");
    expect(commandLabel(["config", "get", "path"])).toBe("deriv config get");
    expect(commandLabel(["auth", "login", "--output", "json"])).toBe("deriv auth login");
    expect(commandLabel(["constructor"])).toBe("deriv");
    expect(commandLabel([])).toBe("deriv");
    const program = ["account-data", "accounts", "api", "auth", "auto", "config", "market", "quote", "schema", "trade"]
      .map((file) => readFileSync(join(REPO_ROOT, `src/${file}.ts`), "utf8"))
      .join("\n");
    for (const [command, subcommands] of Object.entries(COMMAND_PATHS)) {
      expect(program, command).toContain(`command("${command}")`);
      for (const subcommand of subcommands)
        expect(program, `${command} ${subcommand}`).toMatch(new RegExp(`command\\("${subcommand}"\\)|\\["${subcommand}", "`));
    }
  });

  test("[E2E-005] A failed exit check names the exit code it got", () => {
    expect(() => checkExit("deriv accounts list", { code: 4 }, 0)).toThrow(new E2ECheckError("deriv accounts list: exits 0 (got 4)"));
    expect(() => checkExit("deriv trade buy", { code: 1 }, 2)).toThrow(new E2ECheckError("deriv trade buy: exits 2 (got 1)"));
    expect(() => checkExit("deriv accounts list", { code: null }, 0)).toThrow(new E2ECheckError("deriv accounts list: exits 0"));
    expect(() => checkExit("deriv accounts list", { code: 0 }, 0)).not.toThrow();
    expect(exitNote(3)).toBe(" (got 3)");
    for (const code of [null, -1, 256, 1.5, Number.NaN]) expect(exitNote(code), String(code)).toBe("");
  });

  test("[E2E-005] A failed API-code check names only a well-formed API code", () => {
    for (const code of ["RunNotRunning", "InvalidState", "RateLimit", "ABC", `A${"b".repeat(40)}`])
      expect(apiCodeNote(code), code).toBe(` (got ${code})`);
    const malformed = [
      "Run1Stopped",
      "Run Stopped",
      "Run is already stopped.",
      `A${"b".repeat(41)}`,
      "AB",
      "runNotRunning",
      "RUN_NOT_RUNNING",
      "",
      "Run\nStopped",
      "RunNotRunning\n",
      "1234567890",
    ];
    for (const code of malformed) expect(apiCodeNote(code), JSON.stringify(code)).toBe("");
    for (const value of [undefined, null, 7, {}, ["RunNotRunning"]]) expect(apiCodeNote(value)).toBe("");
  });

  test("[E2E-005] A failed API-code check names only a well-formed API code: an ended run's error", () => {
    const stderr = (apiCode: unknown, code = "api_error") =>
      `${JSON.stringify({ error: { code, message: "Run is already stopped.", exitCode: 1, apiCode } })}\n`;
    const label = "deriv auto stop";
    for (const apiCode of ["RunNotRunning", "RunAlreadyStopped", "InvalidState"])
      expect(() => checkRunEnded(label, stderr(apiCode)), apiCode).not.toThrow();
    expect(() => checkRunEnded(label, stderr("RateLimit"))).toThrow(
      new E2ECheckError("deriv auto stop: stopping it again is an ended run's error (got RateLimit)"),
    );
    expect(() => checkRunEnded(label, stderr("RunNotRunning", "unexpected_error"))).toThrow(
      new E2ECheckError("deriv auto stop: stopping it again is an ended run's error"),
    );
    for (const apiCode of ["Run1Stopped", "Run Stopped", "Run is already stopped.", `A${"b".repeat(41)}`, undefined]) {
      expect(() => checkRunEnded(label, stderr(apiCode)), String(apiCode)).toThrow(
        new E2ECheckError("deriv auto stop: stopping it again is an ended run's error"),
      );
    }
    expect(() => checkRunEnded(label, "")).toThrow(new E2ECheckError("deriv auto stop: stopping it again is an ended run's error"));
  });
});

/** The only values a check's name may interpolate: exit codes, counts and time limits the test chose, a sign-in step name, and the exit and API code notes. */
const SAFE_INTERPOLATIONS = new Set([
  "code",
  "failed",
  "stayedOpen",
  "options.timeoutMs / 1000",
  'signInFailure ?? "sign-in"',
  "exitNote(result.code)",
]);
/** The note of an API code that may be named: `apiCodeNote` over an `apiCode` property or variable, which it filters to a well-formed code. */
const API_CODE_NOTE = /^apiCodeNote\((?:\w+\??\.)?apiCode\)$/;
const LABEL_CALLS = new Set(["parseJsonList", "parseJsonRecord", "parseJsonRecords"]);

/** One problem per check whose label or name could carry something other than fixed text, a command label, a chosen number or a step name (with `stepOnPage`'s page). */
function checkMessageProblems(file: string, source: string): string[] {
  const sourceFile = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const problems: string[] = [];
  const consts = new Map<string, ts.Expression[]>();
  const params = new Set<string>();
  const isCommandLabel = (node: ts.Expression) => ts.isCallExpression(node) && node.expression.getText() === "commandLabel";
  const isFixed = (node: ts.Expression | undefined) => node !== undefined && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node));
  const collect = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      consts.set(node.name.text, [...(consts.get(node.name.text) ?? []), node.initializer]);
    }
    if (ts.isParameter(node) && ts.isIdentifier(node.name)) params.add(node.name.text);
    ts.forEachChild(node, collect);
  };
  collect(sourceFile);
  const safeLabel = (node: ts.Expression | undefined): boolean => {
    if (node === undefined) return false;
    if (isFixed(node) || isCommandLabel(node)) return true;
    if (!ts.isIdentifier(node)) return false;
    const inits = consts.get(node.text) ?? [];
    if (inits.length === 0) return node.text === "label" && params.has("label");
    return inits.every((init) => isFixed(init) || isCommandLabel(init));
  };
  const safeName = (node: ts.Expression | undefined): boolean =>
    isFixed(node) ||
    (node !== undefined &&
      ts.isTemplateExpression(node) &&
      node.templateSpans.every((span) => SAFE_INTERPOLATIONS.has(span.expression.getText()) || API_CODE_NOTE.test(span.expression.getText())));
  /** Whether `name` is the step-name parameter of the `runStep` that holds `node`, whose callers pass fixed names. */
  const runStepParam = (node: ts.Node, name: string): boolean => {
    let parent: ts.Node | undefined = node.parent;
    while (parent !== undefined && !ts.isFunctionDeclaration(parent)) parent = parent.parent;
    return parent !== undefined && parent.name?.text === "runStep" && parent.parameters[0]?.name.getText() === name;
  };
  const visit = (node: ts.Node): void => {
    const where = () => `${file}:${sourceFile.getLineAndCharacterOfPosition(node.getStart()).line + 1}`;
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
      const [first, second, third] = node.arguments;
      const callee = node.expression.text;
      if (callee === "check" || callee === "checkExit" || LABEL_CALLS.has(callee)) {
        if (!safeLabel(first)) problems.push(`${where()}: ${callee} label`);
      }
      if (callee === "check" && !safeName(second)) problems.push(`${where()}: check name`);
      if (callee === "checkExit" && !(third !== undefined && ts.isNumericLiteral(third))) problems.push(`${where()}: checkExit code`);
      if (callee === "runStep" && !isFixed(first)) problems.push(`${where()}: runStep name`);
    }
    if (ts.isNewExpression(node) && ts.isIdentifier(node.expression)) {
      const stepName = (arg: ts.Expression) =>
        isFixed(arg) ||
        (ts.isIdentifier(arg) && runStepParam(node, arg.text)) ||
        (ts.isCallExpression(arg) && arg.expression.getText() === "stepOnPage");
      if (node.expression.text === "SignInStepError" && !(node.arguments ?? []).every(stepName)) problems.push(`${where()}: SignInStepError message`);
      if (node.expression.text === "E2ECheckError" && file !== "tests/e2e/support/check.ts") problems.push(`${where()}: new E2ECheckError`);
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return problems;
}

describe("E2E check message guard", () => {
  test("[E2E-005] Every check message is built from safe parts", () => {
    const files = filesUnder("tests/e2e").filter((file) => file.endsWith(".ts"));
    expect(files).toContain("tests/e2e/signed-in/demo.e2e.ts");
    expect(files).toContain("tests/e2e/signed-in/preconditions.ts");
    expect(files.flatMap((file) => checkMessageProblems(file, readFileSync(join(REPO_ROOT, file), "utf8")))).toEqual([]);
  });

  test("[E2E-005] A check that interpolates a reply fails the guard", () => {
    const source = [
      'const label = commandLabel(["balance"]);',
      "const id = record.contract_id;",
      "check(label, `balance is ${record.balance}`, false);",
      'check(`deriv trade sell ${id}`, "exits 0", false);',
      'check(id, "exits 0", false);',
      "checkExit(label, result, record.code);",
      "parseJsonRecord(`deriv ${id}`, stdout);",
      "runStep(`open ${url}`, async () => undefined);",
      'throw new SignInStepError("token", `token ${token}`);',
      "throw new E2ECheckError(stdout);",
      "check(label, `exits ${code}`, true);",
      'check("deriv auth login", `the ${signInFailure ?? "sign-in"} step passes`, true);',
      "checkExit(label, result, 0);",
      "throw new SignInStepError(stepOnPage(name, await page?.()));",
      "throw new SignInStepError(`${name} on ${url}`);",
      "check(label, `exits ${code}${exitNote(result.code)}`, true);",
      "check(label, `is an ended run${apiCodeNote(error.apiCode)}`, true);",
      "check(label, `is an ended run${apiCodeNote(apiCode)}`, true);",
      "check(label, `exits ${code} (got ${result.code})`, true);",
      "check(label, `is an ended run (got ${error.apiCode})`, true);",
      "check(label, `is an ended run${apiCodeNote(error.message)}`, true);",
      "check(label, `exits ${code}${exitNote(result.stderr)}`, true);",
      "check(label, `exits ${code} (got ${result.stderr})`, true);",
    ].join("\n");
    expect(checkMessageProblems("tests/e2e/planted.e2e.ts", source)).toEqual([
      "tests/e2e/planted.e2e.ts:3: check name",
      "tests/e2e/planted.e2e.ts:4: check label",
      "tests/e2e/planted.e2e.ts:5: check label",
      "tests/e2e/planted.e2e.ts:6: checkExit code",
      "tests/e2e/planted.e2e.ts:7: parseJsonRecord label",
      "tests/e2e/planted.e2e.ts:8: runStep name",
      "tests/e2e/planted.e2e.ts:9: SignInStepError message",
      "tests/e2e/planted.e2e.ts:10: new E2ECheckError",
      "tests/e2e/planted.e2e.ts:15: SignInStepError message",
      "tests/e2e/planted.e2e.ts:19: check name",
      "tests/e2e/planted.e2e.ts:20: check name",
      "tests/e2e/planted.e2e.ts:21: check name",
      "tests/e2e/planted.e2e.ts:22: check name",
      "tests/e2e/planted.e2e.ts:23: check name",
    ]);
  });
});

describe("E2E output", () => {
  const PLANTED = "planted-reply-7f3a";

  interface FixtureRun {
    stdout: string;
    stderr: string;
    status: number | null;
  }

  function runFixture(mode: "fail" | "pass"): Promise<FixtureRun> {
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("VITEST")));
    return new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ["node_modules/vitest/vitest.mjs", "run", "--config", "tests/fixtures/e2e-output/vitest.config.ts"], {
        cwd: REPO_ROOT,
        env: { ...env, E2E_OUTPUT_FIXTURE: mode },
        timeout: 60_000,
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
      child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
      child.on("error", reject);
      child.on("close", (status) => resolve({ stdout, stderr, status }));
    });
  }

  let failed: FixtureRun;
  let passed: FixtureRun;
  beforeAll(async () => {
    [failed, passed] = await Promise.all([runFixture("fail"), runFixture("pass")]);
  }, 60_000);

  /** The line after `line` in the failed run's stdout. */
  const lineAfter = (line: string) => {
    const lines = failed.stdout.split("\n");
    const at = lines.indexOf(line);
    return at === -1 ? undefined : lines[at + 1];
  };

  test("[E2E-004] A failure that holds a reply", () => {
    const output = `${failed.stdout}\n${failed.stderr}`;
    expect(output).toContain("FAIL planted fixture test");
    expect(lineAfter("FAIL planted fixture test")).toBe("  unexpected error");
    expect(output).toContain("FAIL unhandled error");
    expect(lineAfter("FAIL unhandled error")).toBe("  unexpected error");
    expect(output).not.toContain(PLANTED);
    expect(failed.status).not.toBe(0);
    expect(failed.status).not.toBeNull();
  });

  test("[E2E-004] A failed check", () => {
    expect(lineAfter("FAIL planted check test")).toBe("  deriv trade buy: exits 0");
  });

  test("[E2E-004] A thrown reply", () => {
    expect(lineAfter("FAIL planted thrown reply test")).toBe("  unexpected error");
    expect(`${failed.stdout}\n${failed.stderr}`).not.toContain("balance");
  });

  test("[E2E-004] A timeout", () => {
    expect(lineAfter("FAIL planted timeout test")).toBe("  timed out");
  });

  test("[E2E-004] A cleanup failure", () => {
    const output = `${failed.stdout}\n${failed.stderr}`;
    expect(output).toContain("FAIL planted fixture test");
    expect(output.split("\n").filter((line) => line === "FAIL output.e2e.ts hook or module error")).toHaveLength(1);
    expect(lineAfter("FAIL output.e2e.ts hook or module error")).toBe("  unexpected error");
    expect(output).not.toContain(PLANTED);
  });

  test("[E2E-004] A pass", () => {
    expect(passed.stdout).toContain("PASS planted fixture test");
    expect(passed.stdout).toContain("4 passed, 0 failed, 0 skipped");
    expect(passed.stdout).not.toMatch(/^ {2}/m);
    expect(passed.stdout).not.toContain("hook or module error");
    expect(passed.status).toBe(0);
  });
});

describe("E2E reporter error lines", () => {
  const PLANTED = "planted-reply-7f3a";
  const checkError = { name: "E2ECheckError", message: "deriv portfolio: the contracts earlier runs left open were checked" };
  const reply = { name: "Error", message: `deriv balance: ${PLANTED}` };
  const timeout = {
    name: "Error",
    message:
      'Hook timed out in 10000ms.\nIf this is a long-running hook, pass a timeout value as the last argument or configure it globally with "hookTimeout".',
  };

  function fakeTest(fullName: string, state: "passed" | "failed", errors: unknown[] = []) {
    return { fullName, result: () => ({ state, errors }) } as unknown as TestCase;
  }

  function fakeModule(errors: unknown[], suiteErrors: unknown[]) {
    return {
      relativeModuleId: "signed-in/demo.e2e.ts",
      errors: () => errors,
      state: () => "failed",
      children: {
        allSuites: () => [{ errors: () => suiteErrors }],
        allTests: () => [],
      },
    } as unknown as TestModule;
  }

  test("[E2E-004] A failed check: one line per error, by the error's name", () => {
    const lines: string[] = [];
    const reporter = new E2EReporter((line) => lines.push(line));
    reporter.onTestRunStart();
    reporter.onTestCaseResult(fakeTest("[TRD-001] Buy a contract", "failed", [checkError, reply, timeout]));
    reporter.onTestCaseResult(fakeTest("[MKT-001] Symbols", "passed"));
    reporter.onTestRunEnd([fakeModule([reply], [checkError, timeout])], [checkError, reply] as SerializedError[]);
    expect(lines).toEqual([
      "FAIL [TRD-001] Buy a contract",
      `  ${checkError.message}`,
      "  unexpected error",
      "  timed out",
      "PASS [MKT-001] Symbols",
      "FAIL signed-in/demo.e2e.ts hook or module error",
      "  unexpected error",
      `  ${checkError.message}`,
      "  timed out",
      "FAIL unhandled error",
      `  ${checkError.message}`,
      "FAIL unhandled error",
      "  unexpected error",
      "1 passed, 1 failed, 0 skipped",
    ]);
    expect(lines.join("\n")).not.toContain(PLANTED);
  });

  test("[E2E-004] A thrown reply: an error is a check only by its name", () => {
    const lines: string[] = [];
    const reporter = new E2EReporter((line) => lines.push(line));
    reporter.onTestCaseResult(fakeTest("[ACC-001] Balance", "failed", [{ message: "deriv balance: exits 0" }, { name: "E2ECheckError" }]));
    expect(lines).toEqual(["FAIL [ACC-001] Balance", "  unexpected error", "  unexpected error"]);
  });
});

interface TestSettings {
  include?: string[];
  globalSetup?: string[];
  reporters?: unknown;
  silent?: unknown;
  onConsoleLog?: unknown;
  printConsoleTrace?: unknown;
  testNamePattern?: unknown;
}

async function testSettings(file: string): Promise<TestSettings> {
  const config = (await import(pathToFileURL(join(REPO_ROOT, file)).href)) as { default: { test?: TestSettings } };
  return config.default.test ?? {};
}

function packageScripts(): Record<string, string> {
  return (JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8")) as { scripts: Record<string, string> }).scripts;
}

function globToRegExp(glob: string): RegExp {
  const source = glob
    .split(/(\*\*\/|\*)/)
    .map((part) => (part === "**/" ? "(?:.*/)?" : part === "*" ? "[^/]*" : part.replace(/[.+?^${}()|[\]\\]/g, "\\$&")))
    .join("");
  return new RegExp(`^${source}$`);
}

describe("E2E configs", () => {
  test("[E2E-001] The E2E script and config", async () => {
    expect(packageScripts()["test:e2e"]).toBe("vitest run --config vitest.e2e.config.ts");
    const settings = await testSettings("vitest.e2e.config.ts");
    expect(settings.include).toEqual(["tests/e2e/*.e2e.ts"]);
    expect(settings.globalSetup).toEqual(["tests/e2e/global-setup.ts"]);
    const setup = readFileSync(join(REPO_ROOT, "tests/e2e/global-setup.ts"), "utf8");
    expect(setup).toContain('execFileSync("npm", ["run", "build"]');
    expect(setup).toContain("buildUnlessSkipped(process.env, e2eEnvironment(process.env),");
    expect(setup).toContain("env: rebuildEnv(process.env, environment, existing),");
  });

  test("[E2E-001] A build for the environment is kept", async () => {
    const { buildUnlessSkipped } = await import("./e2e/global-setup.js");
    const build = vi.fn();
    expect(buildUnlessSkipped({}, "staging", build)).toBe(true);
    expect(buildUnlessSkipped({ E2E_SKIP_BUILD: "" }, "production", build)).toBe(true);
    expect(buildUnlessSkipped({ E2E_SKIP_BUILD: "0" }, "staging", build)).toBe(true);
    expect(build.mock.calls).toEqual([["staging"], ["production"], ["staging"]]);
    build.mockClear();
    expect(buildUnlessSkipped({ E2E_SKIP_BUILD: "1" }, "staging", build)).toBe(false);
    expect(build).not.toHaveBeenCalled();
  });

  test("[E2E-001] A local rebuild keeps the build's client ID", async () => {
    const { rebuildEnv } = await import("./e2e/global-setup.js");
    const staging = { environment: "staging", clientId: "planted-staging-id" };
    const base = { PATH: "/bin", DERIV_CLI_ENV: "staging" };
    expect(rebuildEnv(base, "staging", staging)).toEqual({ PATH: "/bin", DERIV_CLI_ENV: "staging", DERIV_CLI_CLIENT_ID: "planted-staging-id" });
    expect(rebuildEnv({ ...base, DERIV_CLI_CLIENT_ID: "" }, "staging", staging).DERIV_CLI_CLIENT_ID).toBe("planted-staging-id");
    expect(rebuildEnv({ ...base, DERIV_CLI_CLIENT_ID: "planted-own-id" }, "staging", staging).DERIV_CLI_CLIENT_ID).toBe("planted-own-id");
    expect(rebuildEnv({ PATH: "/bin" }, "production", staging)).toEqual({ PATH: "/bin", DERIV_CLI_ENV: "production" });
    expect(rebuildEnv(base, "staging", undefined)).toEqual({ PATH: "/bin", DERIV_CLI_ENV: "staging" });
    expect(rebuildEnv(base, "staging", { environment: "staging", clientId: undefined })).toEqual({ PATH: "/bin", DERIV_CLI_ENV: "staging" });
    const setup = readFileSync(join(REPO_ROOT, "tests/e2e/global-setup.ts"), "utf8");
    expect(setup.indexOf("const existing = await readBuildEnv(CLI_DIST);")).toBeGreaterThan(-1);
    expect(setup.indexOf("const existing = await readBuildEnv(CLI_DIST);")).toBeLessThan(setup.indexOf("buildUnlessSkipped(process.env"));
  });

  test("[E2E-001] A kept build is checked against the environment", async () => {
    const { assertBuiltFor } = await import("./e2e/global-setup.js");
    const dist = (environment: string) => {
      const dir = mkdtempSync(join(tmpdir(), "deriv-e2e-dist-"));
      writeFileSync(join(dir, "build-env.js"), `export const ENVIRONMENT = "${environment}";\nexport const CLIENT_ID = "";\n`);
      return dir;
    };
    const staging = await readBuildEnv(dist("staging"));
    const production = await readBuildEnv(dist("production"));
    expect(() => assertBuiltFor("staging", true, staging)).not.toThrow();
    expect(() => assertBuiltFor("production", true, production)).not.toThrow();
    expect(() => assertBuiltFor("production", true, staging)).toThrow(/^dist\/cli\.js is not built for production$/);
    expect(() => assertBuiltFor("staging", true, production)).toThrow(/^dist\/cli\.js is not built for staging$/);
    expect(() => assertBuiltFor("staging", false, staging)).toThrow(/^dist\/cli\.js is not built for staging$/);
    const missing = await readBuildEnv(join(tmpdir(), "deriv-e2e-no-dist"));
    expect(() => assertBuiltFor("staging", true, missing)).toThrow(/^dist\/cli\.js is not built for staging$/);
    const setup = readFileSync(join(REPO_ROOT, "tests/e2e/global-setup.ts"), "utf8");
    expect(setup).toContain("assertBuiltFor(e2eEnvironment(process.env), existsSync(CLI_PATH), existing, cliLabel(process.env));");
    expect(setup.indexOf("if (built) return;")).toBeLessThan(setup.indexOf("assertBuiltFor(e2eEnvironment"));
  });

  test("[E2E-001] npm test leaves the E2E files out", async () => {
    const settings = await testSettings("vitest.config.ts");
    expect(settings.include).toEqual(["tests/**/*.test.ts"]);
    const files = filesUnder("tests/e2e");
    expect(files.length).toBeGreaterThan(0);
    expect(files.filter((file) => file.endsWith(".test.ts"))).toEqual([]);
  });

  test("[E2E-004] Both configs use the settings", async () => {
    for (const file of ["vitest.e2e.config.ts", "vitest.e2e-signed-in.config.ts"]) {
      const settings = await testSettings(file);
      expect(settings.reporters, file).toBe(e2eOutput.reporters);
      expect(settings.onConsoleLog, file).toBe(e2eOutput.onConsoleLog);
      expect(settings.silent, file).toBe(true);
      expect(settings.printConsoleTrace, file).toBe(false);
    }
  });

  test("[E2E-007] The public suite leaves the signed-in files out", async () => {
    const publicSettings = await testSettings("vitest.e2e.config.ts");
    const signedIn = await testSettings("vitest.e2e-signed-in.config.ts");
    expect(signedIn.include).toEqual(["tests/e2e/signed-in/*.e2e.ts"]);
    expect(signedIn.globalSetup).toEqual(["tests/e2e/signed-in/global-setup.ts"]);
    expect(packageScripts()["test:e2e:signed-in"]).toBe("vitest run --config vitest.e2e-signed-in.config.ts");
    const patterns = (publicSettings.include ?? []).map(globToRegExp);
    for (const sample of ["tests/e2e/signed-in/demo.e2e.ts", ...filesUnder("tests/e2e/signed-in")]) {
      expect(
        patterns.some((pattern) => pattern.test(sample)),
        sample,
      ).toBe(false);
    }
    expect(patterns.some((pattern) => pattern.test("tests/e2e/market.e2e.ts"))).toBe(true);
  });
});

describe("E2E environment", () => {
  test("[E2E-016] The suites test the environment they were built for", async () => {
    expect(e2eEnvironment({})).toBe("staging");
    expect(e2eEnvironment({ DERIV_CLI_ENV: "staging" })).toBe("staging");
    expect(e2eEnvironment({ DERIV_CLI_ENV: "production" })).toBe("production");
    expect(() => e2eEnvironment({ DERIV_CLI_ENV: "qa" })).toThrow('DERIV_CLI_ENV must be "production" or "staging".');
    const dir = () => mkdtempSync(join(tmpdir(), "deriv-build-env-"));
    const written = (text: string) => {
      const folder = dir();
      writeFileSync(join(folder, "build-env.js"), text);
      return folder;
    };
    expect(await readBuildEnv(dir())).toBeUndefined();
    expect(await readBuildEnv(written('export const ENVIRONMENT = "production";\nexport const CLIENT_ID = undefined;\n'))).toEqual({
      environment: "production",
      clientId: undefined,
    });
    expect(await readBuildEnv(written('export const ENVIRONMENT = "staging";\nexport const CLIENT_ID = "planted-id";\n'))).toEqual({
      environment: "staging",
      clientId: "planted-id",
    });
    expect(await readBuildEnv(written('export const ENVIRONMENT = "staging";\nthrow new Error("planted");\n'))).toBeUndefined();
    expect(await readBuildEnv(written("export const ENVIRONMENT = ;\n"))).toBeUndefined();
    expect(readFileSync(join(REPO_ROOT, "tests/e2e/support/environment.ts"), "utf8")).not.toMatch(/JSON\.parse|RegExp/);
    const demo = readFileSync(join(REPO_ROOT, "tests/e2e/signed-in/demo.e2e.ts"), "utf8");
    expect(demo).toContain("record.environment === environment");
    const named = filesUnder("tests/e2e").filter(
      (file) =>
        file !== "tests/e2e/support/environment.ts" && /["'`]staging["'`]|E2E_STAGING|staging-/i.test(readFileSync(join(REPO_ROOT, file), "utf8")),
    );
    expect(named).toEqual([]);
  });
});

describe("E2E signed-in setup", () => {
  const ready = { CI: "true", E2E_EMAIL: "planted-email@example.com", E2E_PASSWORD: "planted-password-9b1c", E2E_USER_AGENT: "planted-agent/0.0" };
  const built = { environment: "staging", clientId: "planted-client-id" };

  test("[E2E-007] A developer's Mac", () => {
    const input = { platform: "darwin" as const, env: ready, distExists: true, build: built };
    expect(signedInPreconditions(input)).toEqual(["the platform is darwin, not linux"]);
    expect(() => assertSignedInPreconditions(input)).toThrow(/darwin/);
  });

  test("[E2E-007] Missing account variables", () => {
    const input = { platform: "linux" as const, env: { ...ready, E2E_PASSWORD: undefined }, distExists: true, build: built };
    let message = "";
    try {
      assertSignedInPreconditions(input);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain("E2E_STAGING_PASSWORD");
    expect(message).not.toContain(ready.E2E_EMAIL);
    expect(message).not.toContain(ready.E2E_PASSWORD);
    expect(signedInPreconditions({ platform: "linux", env: {}, distExists: false })).toEqual([
      "CI is not true",
      "E2E_STAGING_EMAIL is not set",
      "E2E_STAGING_PASSWORD is not set",
      "E2E_USER_AGENT is not set",
      "dist/cli.js does not exist",
    ]);
    expect(signedInPreconditions({ platform: "linux", env: ready, distExists: true, build: built })).toEqual([]);
  });

  test("[E2E-007] Missing user agent", () => {
    const input = { platform: "linux" as const, env: { ...ready, E2E_USER_AGENT: "" }, distExists: true, build: built };
    expect(signedInPreconditions(input)).toEqual(["E2E_USER_AGENT is not set"]);
    let message = "";
    try {
      assertSignedInPreconditions({ ...input, env: { ...ready, E2E_USER_AGENT: undefined } });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain("E2E_USER_AGENT is not set");
    expect(message).not.toContain(ready.E2E_USER_AGENT);
  });

  test("[E2E-007] A build that can't be read", () => {
    expect(signedInPreconditions({ platform: "linux", env: ready, distExists: true, build: undefined })).toEqual([
      "dist/cli.js is not built for staging",
    ]);
  });

  test("[E2E-007] Missing production account variables", () => {
    const env = { ...ready, DERIV_CLI_ENV: "production", E2E_EMAIL: "", E2E_PASSWORD: undefined };
    const build = { environment: "production", clientId: undefined };
    const missing = signedInPreconditions({ platform: "linux", env, distExists: true, build });
    expect(missing).toEqual(["E2E_PRODUCTION_EMAIL is not set", "E2E_PRODUCTION_PASSWORD is not set", "E2E_PRODUCTION_CLIENT_ID is not set"]);
    expect(missing.join(" ")).not.toContain(ready.E2E_PASSWORD);
    const production = { platform: "linux" as const, env: { ...ready, DERIV_CLI_ENV: "production" }, distExists: true };
    expect(signedInPreconditions({ ...production, build: { environment: "production", clientId: "planted-client-id" } })).toEqual([]);
    expect(signedInPreconditions({ ...production, build: built })).toEqual(["dist/cli.js is not built for production"]);
    expect(signedInPreconditions({ ...production, env: { ...ready, DERIV_CLI_ENV: "qa" }, build: built })).toEqual([
      "DERIV_CLI_ENV is not production or staging",
    ]);
  });
  test("[E2E-007] A staging build with no client ID", () => {
    const input = { platform: "linux" as const, env: ready, distExists: true, build: { environment: "staging", clientId: undefined } };
    const missing = signedInPreconditions(input);
    expect(missing).toEqual(["dist/cli.js has no client ID"]);
    expect(signedInPreconditions({ ...input, env: { ...ready, E2E_CLI: "/usr/bin/deriv" } })).toEqual(["the installed deriv has no client ID"]);
  });
});

describe("E2E signed-in setup run", () => {
  test("[E2E-007] Missing account variables: the setup's message reaches the log", async () => {
    const env = Object.fromEntries(
      Object.entries(process.env).filter(
        ([key]) => !key.startsWith("VITEST") && !["CI", "E2E_EMAIL", "E2E_PASSWORD", "E2E_USER_AGENT"].includes(key),
      ),
    );
    const run = await new Promise<{ output: string; status: number | null }>((resolve, reject) => {
      const child = spawn(process.execPath, ["node_modules/vitest/vitest.mjs", "run", "--config", "vitest.e2e-signed-in.config.ts"], {
        cwd: REPO_ROOT,
        env: { ...env, DERIV_CLI_ENV: "staging" },
        timeout: 60_000,
      });
      let output = "";
      child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString("utf8")));
      child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString("utf8")));
      child.on("error", reject);
      child.on("close", (status) => resolve({ output, status }));
    });
    expect(run.output).toContain("The signed-in E2E suite runs only on a Linux CI runner with the test account:");
    expect(run.output).toContain("CI is not true");
    expect(run.output).toContain("E2E_STAGING_EMAIL is not set");
    expect(run.output).toContain("E2E_STAGING_PASSWORD is not set");
    expect(run.output).toContain("E2E_USER_AGENT is not set");
    expect(run.output).not.toContain("charCodeAt");
    expect(run.status).toBe(1);
  }, 60_000);
});

describe("E2E sellable wait", () => {
  test("[E2E-005] A contract ID is left out: the sellable wait", async () => {
    vi.useFakeTimers();
    try {
      const never = vi.fn(async () => 0);
      let settled: Error | "resolved" | undefined;
      void waitUntilSellable("/tmp/folder", "250331908408", { timeoutMs: 30_000, intervalMs: 2_000 }, never).then(
        () => (settled = "resolved"),
        (error: Error) => (settled = error),
      );
      await vi.advanceTimersByTimeAsync(29_999);
      expect(settled).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      expect(settled).toBeInstanceOf(E2ECheckError);
      expect((settled as Error).message).toBe("deriv trade sell: contract became sellable within 30 seconds");
      expect(never).toHaveBeenCalledWith("/tmp/folder", "250331908408");

      const sellable = vi.fn(async () => 1);
      let done = false;
      void waitUntilSellable("/tmp/folder", "250331908408", { timeoutMs: 30_000, intervalMs: 2_000 }, sellable).then(() => (done = true));
      await vi.advanceTimersByTimeAsync(0);
      expect(done).toBe(true);
      expect(sellable).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

const BUDGET = { budgetMs: 375_000, wait: async () => undefined };

const SIGNED_IN_WORDS = ["--account", "--yes", "real_trading", "allow_real_with_yes", "config set", "accounts use"];
const REAL_FILE = "tests/e2e/signed-in/real.e2e.ts";
const YES_TESTS = ["[E2E-025] --yes refused on the real account", "[E2E-025] --yes allowed for the real account"];
const ACCOUNT_LINE = '  const onReal = (args: string[]) => [...args, "--account", account ?? ""];';
const SETTINGS_LINE = "    const settings = { real_trading: realTrading ? [account] : false, allow_real_with_yes: allowYes ? [account] : false };";

/** The first and last line index of the test named `title` in `lines`, or `undefined` when it isn't there. */
function testLines(lines: string[], title: string): [number, number] | undefined {
  const start = lines.findIndex(
    (line, index) =>
      line.startsWith(`  test(${JSON.stringify(title)},`) || (line === "  test(" && lines[index + 1] === `    ${JSON.stringify(title)},`),
  );
  if (start === -1) return undefined;
  const end = lines.findIndex((line, index) => index > start && /^ {2}(?:\}(?:, .+)?)?\);$/.test(line));
  return [start, end === -1 ? lines.length - 1 : end];
}

/**
 * One problem per word that would name an account, skip a question or change a setting: none in a signed-in file but the
 * real-account file, where `--account` names only the account it found, `--yes` is only in the two `--yes` tests, and the settings
 * are written only by `writeSettings`, on for that account only in the `--yes` test that allows it, and off after the tests.
 */
function signedInWordProblems(file: string, source: string): string[] {
  if (file !== REAL_FILE) return SIGNED_IN_WORDS.filter((word) => source.includes(word)).map((word) => `${file}: holds ${word}`);
  const problems = ["config set", "accounts use"].filter((word) => source.includes(word)).map((word) => `${file}: holds ${word}`);
  const lines = source.split("\n");
  const yesTests = YES_TESTS.map((title) => testLines(lines, title));
  const allowed = yesTests[1];
  if (yesTests.some((range) => range === undefined)) problems.push(`${file}: lacks a --yes test`);
  const within = (index: number, range: [number, number] | undefined) => range !== undefined && index >= range[0] && index <= range[1];
  lines.forEach((line, index) => {
    if (/^\s*(?:\/\/|\/\*\*|\*)/.test(line)) return;
    const where = `${file}:${index + 1}`;
    const inYesTest = yesTests.some((range) => within(index, range));
    if (line.includes("--account") && line !== ACCOUNT_LINE) problems.push(`${where}: holds --account`);
    if (line.includes("--yes") && !inYesTest) problems.push(`${where}: holds --yes outside the --yes tests`);
    if (/real_trading|allow_real_with_yes/.test(line) && line !== SETTINGS_LINE && !inYesTest)
      problems.push(`${where}: holds a setting outside writeSettings`);
    if (line.includes("allowYes: true") && !within(index, allowed)) problems.push(`${where}: turns --yes on outside the --yes test that allows it`);
  });
  const cleanup = source.slice(source.indexOf("afterAll("), source.indexOf("  test("));
  if (!cleanup.includes("await writeSettings({ realTrading: false, allowYes: false });"))
    problems.push(`${file}: the cleanup doesn't turn the settings off`);
  return problems;
}

/** The titles of the tests in `source` that make two or more CLI calls, or wait for a sellable contract, and lack a `timeoutFor` that covers them. */
function timeLimitProblems(source: string): string[] {
  const problems: string[] = [];
  for (const block of source.split(/^ {2}test\(/m).slice(1)) {
    const title = /^\s*"([^"]+)"/.exec(block)?.[1] ?? "?";
    const closes = [/^ {4}\},\n {4}(.+),\n {2}\);$/m.exec(block), /^ {2}\}(?:, (.+))?\);$/m.exec(block)].filter(
      (match): match is RegExpExecArray => match !== null,
    );
    const end = closes.sort((a, b) => a.index - b.index)[0];
    const body = block.slice(0, end?.index ?? block.length);
    const calls = (
      body.match(/\bawait (?:run|runs|runCount|openIds|openContracts|streamCli|card|contractField|readContractField|buyMultipliers)\(/g) ?? []
    ).length;
    const waits = body.includes("waitUntilSellable(");
    if (calls < 2 && !waits) continue;
    const limit = /^timeoutFor\((\d+)(?:, (\w+(?: \+ \w+)*))?\)$/.exec(end?.[1] ?? "");
    if (!limit || Number(limit[1]) < calls || (waits && limit[2] !== "SELLABLE_WAIT_MS")) problems.push(title);
  }
  return problems;
}

describe("E2E signed-in guards", () => {
  test("[E2E-010] The current signed-in files pass", () => {
    const files = filesUnder("tests/e2e/signed-in");
    expect(files).toContain("tests/e2e/signed-in/demo.e2e.ts");
    expect(files).toContain(REAL_FILE);
    expect(files.flatMap((file) => signedInWordProblems(file, readFileSync(join(REPO_ROOT, file), "utf8")))).toEqual([]);
    const real = readFileSync(join(REPO_ROOT, REAL_FILE), "utf8");
    expect(real).toContain(ACCOUNT_LINE);
    expect(real).toContain(SETTINGS_LINE);
    expect(real).toContain('check(pathLabel, "the config file is in the run\'s config folder", path.stdout.startsWith(configHome));');
  });

  test("[E2E-010] A planted --account fails", () => {
    const source = 'await run(["balance", "--account", "DOT90000001", "--output", "json"]);\n';
    expect(signedInWordProblems("tests/e2e/signed-in/planted.e2e.ts", source)).toEqual(["tests/e2e/signed-in/planted.e2e.ts: holds --account"]);
    expect(
      signedInWordProblems(
        "x.ts",
        'run(["trade", "buy", "--yes"]); run(["config set real_trading true"]); run(["accounts use"]); allow_real_with_yes',
      ),
    ).toEqual([
      "x.ts: holds --yes",
      "x.ts: holds real_trading",
      "x.ts: holds allow_real_with_yes",
      "x.ts: holds config set",
      "x.ts: holds accounts use",
    ]);
    const real = readFileSync(join(REPO_ROOT, REAL_FILE), "utf8");
    const planted = real.replace(ACCOUNT_LINE, `${ACCOUNT_LINE}\n  const other = ["balance", "--account", "ROT90000009"];`);
    expect(signedInWordProblems(REAL_FILE, planted)).toEqual([
      `${REAL_FILE}:${planted.split("\n").indexOf('  const other = ["balance", "--account", "ROT90000009"];') + 1}: holds --account`,
    ]);
  });

  test("[E2E-010] A planted --yes outside the --yes tests fails", () => {
    const real = readFileSync(join(REPO_ROOT, REAL_FILE), "utf8");
    const lines = (text: string, needle: string) => text.split("\n").flatMap((line, index) => (line.includes(needle) ? [index + 1] : []));
    const declined = real.replace(
      'const result = await card(args, "no", QUESTIONS.buy);',
      'const result = await card([...args, "--yes"], "no", QUESTIONS.buy);',
    );
    expect(signedInWordProblems(REAL_FILE, declined)).toEqual(
      lines(declined, '[...args, "--yes"]').map((line) => `${REAL_FILE}:${line}: holds --yes outside the --yes tests`),
    );
    const settings = real.replace(
      '    checkAccount("deriv auto start");',
      '    checkAccount("deriv auto start");\n    await writeSettings({ realTrading: true, allowYes: true });',
    );
    expect(signedInWordProblems(REAL_FILE, settings)).toEqual(
      lines(settings, "await writeSettings({ realTrading: true, allowYes: true });")
        .slice(0, 1)
        .map((line) => `${REAL_FILE}:${line}: turns --yes on outside the --yes test that allows it`),
    );
    const written = real.replace(SETTINGS_LINE, `${SETTINGS_LINE}\n    const all = { real_trading: true };`);
    expect(signedInWordProblems(REAL_FILE, written)).toEqual(
      lines(written, "const all = { real_trading: true };").map((line) => `${REAL_FILE}:${line}: holds a setting outside writeSettings`),
    );
    const kept = real.replace("await writeSettings({ realTrading: false, allowYes: false });", "undefined;");
    expect(signedInWordProblems(REAL_FILE, kept)).toEqual([`${REAL_FILE}: the cleanup doesn't turn the settings off`]);
  });

  test("[E2E-018] The time limits in the signed-in file", () => {
    const demo = readFileSync(join(REPO_ROOT, "tests/e2e/signed-in/demo.e2e.ts"), "utf8");
    const preconditions = readFileSync(join(REPO_ROOT, "tests/e2e/signed-in/preconditions.ts"), "utf8");
    expect(preconditions).toContain("export const timeoutFor = (calls: number, extraMs = 0) => calls * CLI_TIMEOUT_MS + extraMs + 15_000;");
    expect(preconditions).toContain("export const SELLABLE_WAIT_MS = SELLABLE_WAIT.timeoutMs + CLI_TIMEOUT_MS;");
    const problems = signedInFiles().flatMap((file) => timeLimitProblems(readFileSync(join(REPO_ROOT, file), "utf8")));
    expect(problems).toEqual([]);
    expect(demo).toMatch(/"\[TRD-004\] Dry run on demo"[\s\S]*?\n {4}\},\n {4}timeoutFor\(3\),\n {2}\);/);
    expect(CONSENT_TIMEOUT_MS).toBe(75_000);
    expect(BROWSER_LAUNCH_TIMEOUT_MS).toBe(60_000);
    expect(BROWSER_PAGE_TIMEOUT_MS).toBe(30_000);
    expect(SIGN_IN_STEP_LIMITS_MS).toEqual({
      "sign-in URL": 30_000,
      "launch browser": BROWSER_LAUNCH_TIMEOUT_MS,
      "open browser page": BROWSER_PAGE_TIMEOUT_MS,
      "open sign-in page": 30_000,
      "fill email": 30_000,
      "submit email": 30_000,
      "fill password": 30_000,
      "submit password": 30_000,
      consent: CONSENT_TIMEOUT_MS,
    });
    const steps = Object.values(SIGN_IN_STEP_LIMITS_MS).reduce((sum, limit) => sum + limit, 0);
    expect(LOGIN_TIMEOUT_MS).toBeGreaterThanOrEqual(steps + 30_000);
    expect(demo).toMatch(/"\[AUTH-002\] Successful browser sign-in"[\s\S]*?\n {4}\},\n {4}LOGIN_TIMEOUT_MS,\n {2}\);/);
    const setup = readFileSync(join(REPO_ROOT, "tests/e2e/signed-in/global-setup.ts"), "utf8");
    expect(setup).toContain("{ timeoutMs: Math.min(CONSENT_TIMEOUT_MS, deadline - Date.now()), intervalMs: 500 }");
    expect(setup).toContain("timeoutMs: LOGIN_TIMEOUT_MS,");
    expect(setup).toContain("waitForFile(urlFile, SIGN_IN_URL_TIMEOUT_MS)");
    expect(setup).toContain("chromium.launch({ headless: true, timeout: BROWSER_LAUNCH_TIMEOUT_MS })");
    expect(setup).toMatch(
      /runStep\(\s*"open browser page",\s*\(\) =>\s*withinLimit\(async \(\) => \{[\s\S]*?context\.newPage\(\);\s*\}, BROWSER_PAGE_TIMEOUT_MS\)/,
    );
    expect(setup).toContain("page.setDefaultTimeout(PAGE_TIMEOUT_MS);");
    expect(setup).toContain('waitFor({ state: "visible", timeout: FIELD_TIMEOUT_MS })');
    expect(setup).not.toMatch(/const \w+_TIMEOUT_MS = /);
    expect(setup).not.toContain("30_000");
  });

  test("[E2E-018] The time limits in the signed-in file: a test with no limit doesn't borrow a later call's limit", () => {
    const planted = [
      '  test("[X-001] Two calls and no limit", async () => {',
      '    await run(["balance"]);',
      '    await run(["portfolio"]);',
      "  });",
      "  later(",
      "    async () => {",
      "    },",
      "    timeoutFor(3),",
      "  );",
      "",
    ].join("\n");
    expect(timeLimitProblems(planted)).toEqual(["[X-001] Two calls and no limit"]);
    expect(timeLimitProblems(planted.replace("  });\n", "  }, timeoutFor(2));\n"))).toEqual([]);
  });

  test("[E2E-010] A guard that looks up a test by title finds either quote style and throws on a missing title", () => {
    const source = ['  test("[X-001] Double", () => {});', "  test(", "    '[X-002] Single',", "    () => {},", "  );"].join("\n");
    expect(testStart(source, "[X-001] Double")).toBe(source.indexOf('test("[X-001]'));
    expect(testStart(source, "[X-002] Single")).toBe(source.indexOf("test(\n"));
    const shadowed = `PATTERN.test("[X-001] Double");\nxtest("[X-001] Double", () => {});\n${source}`;
    expect(testStart(shadowed, "[X-001] Double")).toBe(shadowed.indexOf('  test("[X-001]') + 2);
    expect(() => testStart(source, "[X-003] Missing")).toThrow("no test titled [X-003] Missing");
  });

  test("[E2E-018] The time limits in the signed-in file: the CLI's callback deadline caps the browser flow", async () => {
    expect(readFileSync(join(REPO_ROOT, "src/context.ts"), "utf8")).toContain(
      `loginTimeoutMs: ${CLI_CALLBACK_DEADLINE_MS.toLocaleString("en").replaceAll(",", "_")},`,
    );
    expect(CLI_CALLBACK_DEADLINE_MS).toBeLessThan(LOGIN_TIMEOUT_MS);
    expect(
      SIGN_IN_STEP_LIMITS_MS["sign-in URL"] + SIGN_IN_STEP_LIMITS_MS["launch browser"] + SIGN_IN_STEP_LIMITS_MS["open browser page"],
    ).toBeLessThan(CLI_CALLBACK_DEADLINE_MS);
    const start = vi.fn(async () => "started");
    await expect(beforeDeadline(Date.now() - 1, start)).rejects.toThrow(/^the sign-in deadline passed$/);
    expect(start).not.toHaveBeenCalled();
    await expect(beforeDeadline(Date.now() + 1_000, start)).resolves.toBe("started");
    await expect(beforeDeadline(Date.now() + 20, () => new Promise<never>(() => undefined))).rejects.toThrow();
    // A consent click that lands after the step's time is up doesn't count, even when the callback then shows.
    let reached = false;
    const late = acceptConsent(
      {
        url: () => "https://staging-home.deriv.com/oauth2/consent",
        consentVisible: async () => true,
        signInFieldVisible: async () => false,
        offerVisible: async () => false,
        clickNotNow: async () => undefined,
        acknowledge: async () => undefined,
        clickConsent: async () => {
          await new Promise((resolve) => setTimeout(resolve, 60));
          reached = true;
        },
        callbackReached: () => reached,
      },
      { timeoutMs: 30, intervalMs: 5, retryAfterMs: 1_000 },
    );
    await expect(late).rejects.toThrow(/^the consent click failed$/);
    const setup = readFileSync(join(REPO_ROOT, "tests/e2e/signed-in/global-setup.ts"), "utf8");
    expect(setup).toContain("const deadline = Date.now() + CLI_CALLBACK_DEADLINE_MS;");
    expect(setup.indexOf("const deadline = Date.now() + CLI_CALLBACK_DEADLINE_MS;")).toBeLessThan(setup.indexOf('startCli(["auth", "login"'));
    expect(setup).toContain("callbackReached: () => loginSucceeded() || isCallbackPage(page.url()),");
    expect(setup).toContain("await signIn(page, url, email, password, deadline, () => loginCode === 0);");
    expect(setup).not.toContain("loginCode !== undefined");
    for (const step of ["sign-in URL", "open sign-in page", "fill email", "submit email", "fill password", "submit password", "consent"]) {
      expect(setup, step).toMatch(new RegExp(`runStep\\(\\s*"${step}",\\s*\\(\\) =>\\s*(?:inTime|beforeDeadline)\\(`));
    }
  });

  test("[E2E-018] The time limits in the signed-in file: a step past its limit fails", async () => {
    vi.useFakeTimers();
    try {
      const stalled = withinLimit(() => new Promise<never>(() => undefined), BROWSER_PAGE_TIMEOUT_MS);
      const settled = stalled.then(
        () => "resolved",
        () => "rejected",
      );
      await vi.advanceTimersByTimeAsync(BROWSER_PAGE_TIMEOUT_MS - 1);
      expect(await Promise.race([settled, Promise.resolve("pending")])).toBe("pending");
      await vi.advanceTimersByTimeAsync(1);
      expect(await settled).toBe("rejected");
      await expect(withinLimit(async () => "page", BROWSER_PAGE_TIMEOUT_MS)).resolves.toBe("page");
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  test("[E2E-017] Three contracts left open", async () => {
    const open = new Set(["250331908401", "250331908402", "250331908403"]);
    const calls: string[] = [];
    const contracts = {
      runningRuns: async () => [],
      stopRun: async () => "stopped",
      runStatus: async () => "stopped",
      list: vi.fn(async () => [...open]),
      contractState: async (id: string): Promise<ContractState> => (id === "250331908402" ? "cancellable" : "not-cancellable"),
      cancel: async (id: string) => {
        calls.push(`cancel ${id}`);
        if (id !== "250331908402") return false;
        open.delete(id);
        return true;
      },
      waitUntilSellable: async (id: string) => {
        calls.push(`wait ${id}`);
        if (id === "250331908403") throw new E2ECheckError("deriv trade sell: contract became sellable within 30 seconds");
      },
      sell: async (id: string) => {
        calls.push(`sell ${id}`);
        open.delete(id);
        return true;
      },
    };
    await expect(closeLeftovers(contracts, BUDGET)).resolves.toBe(1);
    expect(calls).toEqual([
      "wait 250331908401",
      "sell 250331908401",
      "cancel 250331908402",
      "wait 250331908403",
      "cancel 250331908403",
      "wait 250331908403",
      "cancel 250331908403",
    ]);
    let message = "";
    try {
      checkLeftovers(1);
    } catch (error) {
      expect(error).toBeInstanceOf(E2ECheckError);
      message = (error as Error).message;
    }
    expect(message).toBe("deriv portfolio: the contracts earlier runs left open were closed (1 stayed open)");
    expect(message).not.toMatch(/2503319084/);
    expect(() => checkLeftovers(0)).not.toThrow();
    const none = { ...contracts, list: vi.fn(async () => []) };
    await expect(closeLeftovers(none, BUDGET)).resolves.toBe(0);
    expect(none.list).toHaveBeenCalledTimes(2);
    const demo = readFileSync(join(REPO_ROOT, "tests/e2e/signed-in/demo.e2e.ts"), "utf8");
    const suite = demo.slice(demo.indexOf('describe.skipIf(signInFailure !== null)("signed-in demo account"'));
    expect(suite.indexOf("beforeAll(")).toBeGreaterThan(-1);
    expect(suite.indexOf("closeLeftovers(")).toBeLessThan(suite.indexOf("  test("));
    expect(suite).toContain("closeLeftovers(demoLeftovers(), { budgetMs: LEFTOVERS_BUDGET_MS })");
    expect(demo).toContain(
      'leftoversOn(configHome, [], { statuses: ["running", "paused"], close: (action, id) => run(["trade", action, id, "--output", "json"]), fallback });',
    );
    const preconditions = readFileSync(join(REPO_ROOT, "tests/e2e/signed-in/preconditions.ts"), "utf8");
    expect(preconditions).toContain("const record = tryJsonRecord(result.stdout);");
    expect(preconditions).toContain('if (record.is_sold === 1 || (typeof record.status === "string" && record.status !== "open")) return "closed";');
    expect(preconditions).toContain('return record.is_valid_to_cancel === 1 ? "cancellable" : "not-cancellable";');
  });

  test("[E2E-017] Three contracts left open: both suites share the listing and contract helpers", () => {
    for (const file of ["tests/e2e/signed-in/demo.e2e.ts", REAL_FILE]) {
      const source = readFileSync(join(REPO_ROOT, file), "utf8");
      for (const copied of [
        /function (?:runs|openContracts|contractField)\(/,
        /const (?:runCount|openIds) = /,
        /multiplier_range/,
        /CLI_TIMEOUT_MS/,
        /"proposal_open_contract"/,
      ]) {
        expect(source, `${file} ${copied}`).not.toMatch(copied);
      }
    }
    const stdout = JSON.stringify([{ contract_type: "CALL" }, { contract_type: "MULTUP", multiplier_range: [100, 40, 200] }]);
    expect(smallestMultiplier("deriv market contracts", stdout)).toBe("40");
    expect(() => smallestMultiplier("deriv market contracts", JSON.stringify([{ contract_type: "MULTUP" }]))).toThrow(
      new E2ECheckError("deriv market contracts: the MULTUP row has a multiplier_range"),
    );
  });

  test("[E2E-035] newIds returns only contract IDs added since before", () => {
    expect(newIds(new Set(["1", "2"]), new Set(["1", "2"]))).toEqual([]);
    expect(newIds(new Set(["1", "2"]), new Set(["1"]))).toEqual([]);
    expect(newIds(new Set(["1", "2"]), new Set(["2", "3"]))).toEqual(["3"]);
    expect(newIds(new Set(), new Set())).toEqual([]);
    expect(newIds(new Set(), new Set(["1"]))).toEqual(["1"]);
    expect(newIds(new Set(["1"]), new Set())).toEqual([]);
  });

  test("[E2E-021] A run left running", async () => {
    const calls: string[] = [];
    const leftovers = {
      runningRuns: async () => {
        calls.push("list runs");
        return ["run-planted-1", "run-planted-2", "run-planted-3"];
      },
      stopRun: async (id: string) => {
        calls.push(`stop ${id}`);
        if (id === "run-planted-3") throw new Error("planted");
        return id === "run-planted-1" ? "stopped" : "running";
      },
      runStatus: async (id: string) => {
        calls.push(`get ${id}`);
        return "running";
      },
      list: async () => {
        calls.push("list contracts");
        return [];
      },
      contractState: async (): Promise<ContractState> => "not-cancellable",
      cancel: async () => false,
      waitUntilSellable: async () => undefined,
      sell: async () => false,
    };
    await expect(closeLeftovers(leftovers, BUDGET)).resolves.toBe(2);
    expect(calls).toEqual([
      "list runs",
      "stop run-planted-1",
      "stop run-planted-2",
      "get run-planted-2",
      "stop run-planted-3",
      "get run-planted-3",
      "list contracts",
      "list contracts",
    ]);
    const demo = readFileSync(join(REPO_ROOT, "tests/e2e/signed-in/demo.e2e.ts"), "utf8");
    expect(demo).toContain('statuses: ["running", "paused"]');
    const preconditions = readFileSync(join(REPO_ROOT, "tests/e2e/signed-in/preconditions.ts"), "utf8");
    expect(preconditions).toContain("statuses.includes(String(record.status))");
    expect(preconditions).toContain(
      'stopRun: async (id) => runStatusIn(await runCli(["auto", "stop", id, "--output", "json", ...extraArgs], { configHome })),',
    );
    expect(preconditions).toContain(
      'runStatus: async (id) => runStatusIn(await runCli(["auto", "get", id, "--output", "json", ...extraArgs], { configHome })),',
    );
  });

  test("[E2E-021] A run left running: a stop that exits 0 without stopping", async () => {
    expect(runStatusIn({ code: 0, stdout: '{"run_id":"run-planted-1","status":"running"}\n' })).toBe("running");
    expect(runStatusIn({ code: 0, stdout: '{"run_id":"run-planted-1"}\n' })).toBeUndefined();
    expect(runStatusIn({ code: 0, stdout: "not json" })).toBeUndefined();
    expect(runStatusIn({ code: 1, stdout: '{"status":"stopped"}' })).toBeUndefined();
    expect(runStatusIn({ code: 0, stdout: '{"status":"stopped"}' })).toBe("stopped");
    const leftovers = (stop: string, read: () => Promise<unknown>) => ({
      runningRuns: async () => ["run-planted-1"],
      stopRun: async () => runStatusIn({ code: 0, stdout: stop }),
      runStatus: read,
      list: async () => [],
      contractState: async (): Promise<ContractState> => "not-cancellable",
      cancel: async () => false,
      waitUntilSellable: async () => undefined,
      sell: async () => false,
    });
    await expect(
      closeLeftovers(
        leftovers('{"status":"running"}', async () => "running"),
        BUDGET,
      ),
    ).resolves.toBe(1);
    await expect(
      closeLeftovers(
        leftovers("{}", async () => Promise.reject(new Error("planted"))),
        BUDGET,
      ),
    ).resolves.toBe(1);
    await expect(
      closeLeftovers(
        leftovers('{"status":"running"}', async () => "stopped"),
        BUDGET,
      ),
    ).resolves.toBe(0);
    const unread = vi.fn(async () => "stopped");
    await expect(closeLeftovers(leftovers('{"status":"stopped"}', unread), BUDGET)).resolves.toBe(0);
    expect(unread).not.toHaveBeenCalled();
  });

  test("[E2E-021] A run left running: a run that already ended counts as stopped", async () => {
    const unknownCode = {
      code: 1,
      stdout: "",
      stderr: '{"error":{"code":"api_error","message":"planted","exitCode":1,"apiCode":"PlantedUnknownCode"}}\n',
    };
    const leftovers = (read: { code: number | null; stdout: string }) => ({
      runningRuns: async () => ["run-planted-1"],
      stopRun: async () => runStatusIn(unknownCode),
      runStatus: async () => runStatusIn(read),
      list: async () => [],
      contractState: async (): Promise<ContractState> => "not-cancellable",
      cancel: async () => false,
      waitUntilSellable: async () => undefined,
      sell: async () => false,
    });
    await expect(closeLeftovers(leftovers({ code: 0, stdout: '{"run_id":"run-planted-1","status":"stopped"}\n' }), BUDGET)).resolves.toBe(0);
    await expect(closeLeftovers(leftovers({ code: 0, stdout: '{"run_id":"run-planted-1","status":"running"}\n' }), BUDGET)).resolves.toBe(1);
    await expect(closeLeftovers(leftovers({ code: 0, stdout: '{"run_id":"run-planted-1","status":"paused"}\n' }), BUDGET)).resolves.toBe(1);
    await expect(closeLeftovers(leftovers({ code: 1, stdout: "" }), BUDGET)).resolves.toBe(1);
    await expect(
      closeLeftovers(
        { ...leftovers({ code: 0, stdout: '{"status":"stopped"}' }), runningRuns: async () => Promise.reject(new Error("planted")) },
        { ...BUDGET, fallbackRuns: () => ["run-planted-1"] },
      ),
    ).resolves.toBeNull();
    const preconditions = readFileSync(join(REPO_ROOT, "tests/e2e/signed-in/preconditions.ts"), "utf8");
    expect(preconditions).toContain(
      'runStatus: async (id) => runStatusIn(await runCli(["auto", "get", id, "--output", "json", ...extraArgs], { configHome })),',
    );
  });

  test("[E2E-022] Not enough time for every contract", async () => {
    vi.useFakeTimers();
    try {
      const open = new Set(["250331908401", "250331908402", "250331908403", "250331908404", "250331908405"]);
      const tried: string[] = [];
      const leftovers = {
        runningRuns: async () => [],
        stopRun: async () => "stopped",
        runStatus: async () => "stopped",
        list: async () => [...open],
        contractState: async (): Promise<ContractState> => "not-cancellable",
        cancel: async () => false,
        waitUntilSellable: async (id: string) => {
          tried.push(id);
          vi.advanceTimersByTime(165_000);
        },
        sell: async (id: string) => {
          open.delete(id);
          return true;
        },
      };
      await expect(closeLeftovers(leftovers, { budgetMs: 375_000 })).resolves.toBe(2);
      expect(tried).toEqual(["250331908401", "250331908402", "250331908403"]);
      expect(open.size).toBe(2);
    } finally {
      vi.useRealTimers();
    }
    const demo = readFileSync(join(REPO_ROOT, "tests/e2e/signed-in/demo.e2e.ts"), "utf8");
    expect(demo).toContain("const LEFTOVERS_BUDGET_MS = leftoversBudget(LEFTOVERS_HOOK_MS);");
    expect(LEFTOVERS_HOOK_MS).toBe(600_000);
    const preconditions = readFileSync(join(REPO_ROOT, "tests/e2e/signed-in/preconditions.ts"), "utf8");
    expect(preconditions).toContain("export const leftoversBudget = (limitMs: number) => limitMs - CONTRACT_CLOSE_MS - CLI_TIMEOUT_MS - 15_000;");
    expect(demo).toContain("{ budgetMs: LEFTOVERS_BUDGET_MS }");
    expect(demo).toContain("}, LEFTOVERS_HOOK_MS);");

    // A full close pass started just before the deadline plus the final listing fits in LEFTOVERS_HOOK_MS.
    vi.useFakeTimers();
    try {
      const budget = leftoversBudget(LEFTOVERS_HOOK_MS);
      const startedAt = Date.now();
      let listCalls = 0;
      const leftovers = {
        runningRuns: async () => {
          vi.advanceTimersByTime(budget - 1);
          return [];
        },
        stopRun: async () => "stopped",
        runStatus: async () => "stopped",
        list: async () => {
          listCalls += 1;
          if (listCalls === 2) vi.advanceTimersByTime(CLI_TIMEOUT_MS);
          return ["250331908401"];
        },
        contractState: async (): Promise<ContractState> => {
          vi.advanceTimersByTime(CLI_TIMEOUT_MS);
          return "cancellable";
        },
        cancel: async () => {
          vi.advanceTimersByTime(CLI_TIMEOUT_MS);
          return false;
        },
        waitUntilSellable: async () => {
          vi.advanceTimersByTime(CONTRACT_CLOSE_MS - 3 * CLI_TIMEOUT_MS);
        },
        sell: async () => {
          vi.advanceTimersByTime(CLI_TIMEOUT_MS);
          return false;
        },
      };
      await expect(closeLeftovers(leftovers, { budgetMs: budget, wait: async () => undefined })).resolves.toBe(1);
      expect(Date.now() - startedAt).toBeLessThan(LEFTOVERS_HOOK_MS);
    } finally {
      vi.useRealTimers();
    }
  });

  test("[E2E-023] The cleanup fails", async () => {
    const failing = {
      runningRuns: async () => {
        throw new E2ECheckError("deriv auto list: exits 0");
      },
      stopRun: async () => "stopped",
      runStatus: async () => "stopped",
      list: async () => [],
      contractState: async (): Promise<ContractState> => "not-cancellable",
      cancel: async () => false,
      waitUntilSellable: async () => undefined,
      sell: async () => false,
    };
    await expect(closeLeftovers(failing, BUDGET)).resolves.toBeNull();
    await expect(
      closeLeftovers({ ...failing, runningRuns: async () => [], list: async () => Promise.reject(new Error("planted")) }, BUDGET),
    ).rejects.toThrow();
    // A failed run listing still closes the contracts, then reports the cleanup as failed.
    const open = new Set(["250331908401", "250331908402"]);
    const calls: string[] = [];
    const contracts = {
      ...failing,
      list: async () => [...open],
      contractState: async (id: string): Promise<ContractState> => (id === "250331908401" ? "cancellable" : "not-cancellable"),
      cancel: async (id: string) => {
        calls.push(`cancel ${id}`);
        open.delete(id);
        return true;
      },
      sell: async (id: string) => {
        calls.push(`sell ${id}`);
        open.delete(id);
        return true;
      },
    };
    await expect(closeLeftovers(contracts, BUDGET)).resolves.toBeNull();
    expect(calls).toEqual(["cancel 250331908401", "sell 250331908402"]);
    expect(open.size).toBe(0);
    let message = "";
    try {
      checkLeftovers(null);
    } catch (error) {
      expect(error).toBeInstanceOf(E2ECheckError);
      message = (error as Error).message;
    }
    expect(message).toBe("deriv portfolio: the contracts earlier runs left open were checked");
    const demo = readFileSync(join(REPO_ROOT, "tests/e2e/signed-in/demo.e2e.ts"), "utf8");
    expect(demo).toContain(").catch(() => null);");
    expect(demo).not.toContain(".catch(() => 0)");
    const body = demo.slice(testStart(demo, "[ADAT-003] No open contracts"));
    expect(body.indexOf("checkLeftovers(leftovers)")).toBeGreaterThan(body.indexOf('"stdout is []"'));
  });

  test("[E2E-033] The cleanup retries transient run and contract listing failures within CLEANUP_LISTING_CAP_MS", async () => {
    expect(CLEANUP_LISTING_CAP_MS).toBe(90_000);
    const base = {
      stopRun: async () => "stopped",
      runStatus: async () => "stopped",
      contractState: async (): Promise<ContractState> => "not-cancellable",
      cancel: async () => false,
      waitUntilSellable: async () => undefined,
      sell: async () => false,
    };

    // Runs listing rejects once with exit 1 then succeeds.
    const runsWait = vi.fn(async () => undefined);
    const runningRuns = vi.fn<() => Promise<string[]>>().mockRejectedValueOnce(new CliExitError(ExitCode.Unexpected)).mockResolvedValueOnce([]);
    await expect(closeLeftovers({ ...base, runningRuns, list: async () => [] }, { budgetMs: 375_000, wait: runsWait })).resolves.toBe(0);
    expect(runningRuns).toHaveBeenCalledTimes(2);
    expect(runsWait).toHaveBeenCalledTimes(1);
    expect(runsWait).toHaveBeenCalledWith(ACCOUNT_LIST_RETRY_MS);

    // Runs listing rejects twice with exit 1 then succeeds -> still a count, waits [ACCOUNT_LIST_RETRY_MS, 15_000].
    const runsTwiceWait = vi.fn<(ms: number) => Promise<void>>(async () => undefined);
    const runningRunsTwice = vi
      .fn<() => Promise<string[]>>()
      .mockRejectedValueOnce(new CliExitError(ExitCode.Unexpected))
      .mockRejectedValueOnce(new CliExitError(ExitCode.Unexpected))
      .mockResolvedValueOnce([]);
    await expect(
      closeLeftovers({ ...base, runningRuns: runningRunsTwice, list: async () => [] }, { budgetMs: 375_000, wait: runsTwiceWait }),
    ).resolves.toBe(0);
    expect(runningRunsTwice).toHaveBeenCalledTimes(3);
    expect(runsTwiceWait.mock.calls.map(([ms]) => ms)).toEqual([ACCOUNT_LIST_RETRY_MS, 15_000]);

    // Runs listing keeps rejecting with exit 1 -> stops within CLEANUP_LISTING_CAP_MS and contracts are still tried.
    vi.useFakeTimers();
    try {
      const startedAt = Date.now();
      const runsFailWaits: number[] = [];
      let runsEndedAt = startedAt;
      const failingRuns = vi.fn<() => Promise<string[]>>().mockImplementation(async () => {
        vi.advanceTimersByTime(15_000);
        runsEndedAt = Date.now();
        throw new CliExitError(ExitCode.Unexpected);
      });
      const open = new Set(["250331908401"]);
      const sold: string[] = [];
      await expect(
        closeLeftovers(
          {
            ...base,
            runningRuns: failingRuns,
            list: async () => [...open],
            sell: async (id) => {
              sold.push(id);
              open.delete(id);
              return true;
            },
          },
          {
            budgetMs: leftoversBudget(LEFTOVERS_HOOK_MS),
            wait: async (ms) => {
              runsFailWaits.push(ms);
              vi.advanceTimersByTime(ms);
            },
          },
        ),
      ).resolves.toBeNull();
      expect(failingRuns).toHaveBeenCalledTimes(2);
      expect(runsEndedAt - startedAt).toBeLessThanOrEqual(CLEANUP_LISTING_CAP_MS);
      expect(runsFailWaits).toEqual([ACCOUNT_LIST_RETRY_MS, SETTLE_MS]);
      expect(sold).toEqual(["250331908401"]);

      // First contract listing keeps rejecting with exit 1 -> stops within CLEANUP_LISTING_CAP_MS and uses fallback.
      const listStart = Date.now();
      const listCapWaits: number[] = [];
      let listCalls = 0;
      const triedFallback: string[] = [];
      await expect(
        closeLeftovers(
          {
            ...base,
            runningRuns: async () => [],
            fallback: () => ["250331908402"],
            list: async () => {
              listCalls += 1;
              if (listCalls <= 3) throw new CliExitError(ExitCode.Unexpected);
              return [];
            },
            sell: async (id) => {
              triedFallback.push(id);
              return true;
            },
          },
          {
            budgetMs: leftoversBudget(LEFTOVERS_HOOK_MS),
            wait: async (ms) => {
              listCapWaits.push(ms);
              vi.advanceTimersByTime(ms);
            },
          },
        ),
      ).resolves.toBe(0);
      expect(listCalls).toBe(4);
      expect(listCapWaits).toEqual([ACCOUNT_LIST_RETRY_MS, 15_000, SETTLE_MS]);
      expect(Date.now() - listStart).toBeLessThanOrEqual(CLEANUP_LISTING_CAP_MS);
      expect(triedFallback).toEqual(["250331908402"]);

      // Final listing keeps the full retry schedule within remaining().
      const finalWaits: number[] = [];
      let finalListCalls = 0;
      await expect(
        closeLeftovers(
          {
            ...base,
            runningRuns: async () => [],
            list: async () => {
              finalListCalls += 1;
              if (finalListCalls === 1) return [];
              throw new CliExitError(ExitCode.Unexpected);
            },
          },
          {
            budgetMs: 375_000,
            wait: async (ms) => {
              finalWaits.push(ms);
              vi.advanceTimersByTime(ms);
            },
          },
        ),
      ).resolves.toBe(1);
      expect(finalListCalls).toBe(6);
      expect(finalWaits).toEqual([ACCOUNT_LIST_RETRY_MS, ...RATE_LIMIT_BACKOFF_MS]);
    } finally {
      vi.useRealTimers();
    }

    // Non-exit-1 listing failures (exit 3 and exit 4) are not retried (no waits).
    for (const code of [ExitCode.Unauthorized, ExitCode.Forbidden]) {
      const noRetryWait = vi.fn<(ms: number) => Promise<void>>(async () => undefined);
      const authRuns = vi.fn<() => Promise<string[]>>().mockRejectedValue(new CliExitError(code));
      await expect(
        closeLeftovers({ ...base, runningRuns: authRuns, list: async () => [] }, { budgetMs: 375_000, wait: noRetryWait }),
      ).resolves.toBeNull();
      expect(authRuns).toHaveBeenCalledTimes(1);
      expect(noRetryWait).not.toHaveBeenCalled();

      const authList = vi.fn<() => Promise<string[]>>().mockRejectedValue(new CliExitError(code));
      await expect(
        closeLeftovers({ ...base, runningRuns: async () => [], list: authList }, { budgetMs: 375_000, wait: noRetryWait }),
      ).rejects.toThrow(CliExitError);
      expect(authList).toHaveBeenCalledTimes(1);
      expect(noRetryWait).not.toHaveBeenCalled();
    }

    // Contracts listing rejects once with exit 1 then succeeds -> contracts are closed.
    const open = new Set(["250331908401"]);
    const listWait = vi.fn<(ms: number) => Promise<void>>(async () => undefined);
    const list = vi
      .fn<() => Promise<string[]>>()
      .mockRejectedValueOnce(new CliExitError(ExitCode.Unexpected))
      .mockImplementation(async () => [...open]);
    const sold: string[] = [];
    await expect(
      closeLeftovers(
        {
          ...base,
          runningRuns: async () => [],
          list,
          sell: async (id) => {
            sold.push(id);
            open.delete(id);
            return true;
          },
        },
        { budgetMs: 375_000, wait: listWait },
      ),
    ).resolves.toBe(0);
    expect(sold).toEqual(["250331908401"]);
    expect(listWait.mock.calls.map(([ms]) => ms)).toEqual([ACCOUNT_LIST_RETRY_MS, SETTLE_MS]);

    // Final re-read rejects once with exit 1 then succeeds.
    const rereadWait = vi.fn(async () => undefined);
    const rereadList = vi
      .fn<() => Promise<string[]>>()
      .mockResolvedValueOnce([])
      .mockRejectedValueOnce(new CliExitError(ExitCode.Unexpected))
      .mockResolvedValueOnce([]);
    await expect(closeLeftovers({ ...base, runningRuns: async () => [], list: rereadList }, { budgetMs: 375_000, wait: rereadWait })).resolves.toBe(
      0,
    );
    expect(rereadList).toHaveBeenCalledTimes(3);
    expect(rereadWait).toHaveBeenCalledWith(ACCOUNT_LIST_RETRY_MS);

    // No retry once the budget is spent.
    const spentWait = vi.fn(async () => undefined);
    const spentRuns = vi.fn<() => Promise<string[]>>().mockRejectedValueOnce(new CliExitError(ExitCode.Unexpected));
    await expect(closeLeftovers({ ...base, runningRuns: spentRuns, list: async () => [] }, { budgetMs: 0, wait: spentWait })).resolves.toBeNull();
    expect(spentRuns).toHaveBeenCalledTimes(1);
    expect(spentWait).not.toHaveBeenCalled();
  });

  test("[E2E-034] A contractState read that always exits 1 is tried at most twice and keeps the close reserve", async () => {
    vi.useFakeTimers();
    try {
      const open = new Set(["250331908401"]);
      const waits: number[] = [];
      const contractState = vi.fn<() => Promise<ContractState | undefined>>().mockRejectedValue(new CliExitError(ExitCode.Unexpected));
      await expect(
        closeLeftovers(
          {
            runningRuns: async () => [],
            stopRun: async () => "stopped",
            runStatus: async () => "stopped",
            list: async () => [...open],
            contractState,
            cancel: async (id) => {
              open.delete(id);
              return true;
            },
            waitUntilSellable: async () => undefined,
            sell: async () => false,
          },
          {
            budgetMs: ACCOUNT_LIST_RETRY_MS + CONTRACT_CLOSE_MS,
            wait: async (ms) => {
              waits.push(ms);
              vi.advanceTimersByTime(ms);
            },
          },
        ),
      ).resolves.toBe(0);
      expect(contractState).toHaveBeenCalledTimes(2);
      expect(waits).toEqual([ACCOUNT_LIST_RETRY_MS, SETTLE_MS]);

      // Below ACCOUNT_LIST_RETRY_MS + CONTRACT_CLOSE_MS -> no retry, tried once.
      const tightOpen = new Set(["250331908402"]);
      const tightWaits: number[] = [];
      const tightState = vi.fn<() => Promise<ContractState | undefined>>().mockRejectedValue(new CliExitError(ExitCode.Unexpected));
      await expect(
        closeLeftovers(
          {
            runningRuns: async () => [],
            stopRun: async () => "stopped",
            runStatus: async () => "stopped",
            list: async () => [...tightOpen],
            contractState: tightState,
            cancel: async (id) => {
              tightOpen.delete(id);
              return true;
            },
            waitUntilSellable: async () => undefined,
            sell: async () => false,
          },
          {
            budgetMs: ACCOUNT_LIST_RETRY_MS + CONTRACT_CLOSE_MS - 1,
            wait: async (ms) => {
              tightWaits.push(ms);
              vi.advanceTimersByTime(ms);
            },
          },
        ),
      ).resolves.toBe(0);
      expect(tightState).toHaveBeenCalledTimes(1);
      expect(tightWaits).toEqual([SETTLE_MS]);
    } finally {
      vi.useRealTimers();
    }
  });

  test("[E2E-034] Pass 1 tries every contract before pass 2 retries only the failed ones", async () => {
    const open = new Set(["250331908401", "250331908402", "250331908403"]);
    const events: string[] = [];
    const leftovers = {
      runningRuns: async () => [],
      stopRun: async () => "stopped",
      runStatus: async () => "stopped",
      list: async () => [...open],
      contractState: async (id: string): Promise<ContractState> => {
        events.push(`state ${id}`);
        return id === "250331908402" ? "cancellable" : "not-cancellable";
      },
      cancel: async (id: string) => {
        events.push(`cancel ${id}`);
        if (id !== "250331908402") return false;
        open.delete(id);
        return true;
      },
      waitUntilSellable: async (id: string) => {
        events.push(`wait ${id}`);
      },
      sell: async (id: string) => {
        events.push(`sell ${id}`);
        if (id === "250331908401") return false;
        open.delete(id);
        return true;
      },
    };
    await expect(
      closeLeftovers(leftovers, {
        budgetMs: leftoversBudget(LEFTOVERS_HOOK_MS),
        wait: async (ms) => {
          events.push(`sleep ${ms}`);
        },
      }),
    ).resolves.toBe(1);
    expect(events).toEqual([
      "state 250331908401",
      "wait 250331908401",
      "sell 250331908401",
      "cancel 250331908401",
      "state 250331908402",
      "cancel 250331908402",
      "state 250331908403",
      "wait 250331908403",
      "sell 250331908403",
      `sleep ${RATE_LIMIT_BACKOFF_MS[0]}`,
      "state 250331908401",
      "wait 250331908401",
      "sell 250331908401",
      "cancel 250331908401",
      `sleep ${SETTLE_MS}`,
    ]);

    // Pass 2 stops once remaining() < CONTRACT_CLOSE_MS; a failed ID not retried stays failed, not untried.
    vi.useFakeTimers();
    try {
      const retryWait = RATE_LIMIT_BACKOFF_MS[0] ?? 0;
      const pass2Events: string[] = [];
      let listCalls = 0;
      let firstContractCalls = 0;
      const bounded = {
        runningRuns: async () => [],
        stopRun: async () => "stopped",
        runStatus: async () => "stopped",
        list: async () => {
          listCalls += 1;
          return listCalls === 1 ? ["250331908401", "250331908402"] : [];
        },
        contractState: async (id: string): Promise<ContractState> => {
          pass2Events.push(`state ${id}`);
          if (id === "250331908401") {
            firstContractCalls += 1;
            if (firstContractCalls === 2) vi.advanceTimersByTime(1);
          }
          return "cancellable";
        },
        cancel: async () => false,
        waitUntilSellable: async () => undefined,
        sell: async () => false,
      };
      await expect(
        closeLeftovers(bounded, {
          budgetMs: retryWait + CONTRACT_CLOSE_MS,
          wait: async (ms) => {
            pass2Events.push(`sleep ${ms}`);
            vi.advanceTimersByTime(ms);
          },
        }),
      ).resolves.toBe(0);
      expect(pass2Events).toEqual(["state 250331908401", "state 250331908402", `sleep ${retryWait}`, "state 250331908401"]);
    } finally {
      vi.useRealTimers();
    }
  });

  test("[E2E-034] Stale final portfolio listing with a confirmed-closed contract re-reads once after SETTLE_MS", async () => {
    vi.useFakeTimers();
    try {
      const base = {
        runningRuns: async () => [],
        stopRun: async () => "stopped" as const,
        runStatus: async () => "stopped",
        cancel: async () => false,
        waitUntilSellable: async () => undefined,
        sell: async () => false,
      };

      // (a) Contract reads "closed", first final listing still lists it, re-read doesn't -> result 0, one SETTLE_MS wait.
      let aListCalls = 0;
      const aWaits: number[] = [];
      await expect(
        closeLeftovers(
          {
            ...base,
            list: async () => {
              aListCalls += 1;
              return aListCalls <= 2 ? ["250331908401"] : [];
            },
            contractState: async () => "closed",
          },
          {
            budgetMs: SETTLE_MS + CLI_TIMEOUT_MS,
            wait: async (ms) => {
              aWaits.push(ms);
              vi.advanceTimersByTime(ms);
            },
          },
        ),
      ).resolves.toBe(0);
      expect(aListCalls).toBe(3);
      expect(aWaits).toEqual([SETTLE_MS]);

      // (b) Re-read still lists the confirmed-closed contract -> counted open (re-read at most once).
      let bListCalls = 0;
      const bWaits: number[] = [];
      await expect(
        closeLeftovers(
          {
            ...base,
            list: async () => {
              bListCalls += 1;
              return ["250331908401"];
            },
            contractState: async () => "closed",
          },
          {
            budgetMs: 2 * (SETTLE_MS + CLI_TIMEOUT_MS),
            wait: async (ms) => {
              bWaits.push(ms);
              vi.advanceTimersByTime(ms);
            },
          },
        ),
      ).resolves.toBe(1);
      expect(bListCalls).toBe(3);
      expect(bWaits).toEqual([SETTLE_MS]);

      // (c) No confirmed-closed ID in the final listing -> no re-read.
      let cListCalls = 0;
      const cWaits: number[] = [];
      await expect(
        closeLeftovers(
          {
            ...base,
            list: async () => {
              cListCalls += 1;
              return cListCalls === 1 ? ["250331908401"] : ["250331908499"];
            },
            contractState: async () => "closed",
          },
          {
            budgetMs: SETTLE_MS + CLI_TIMEOUT_MS,
            wait: async (ms) => {
              cWaits.push(ms);
              vi.advanceTimersByTime(ms);
            },
          },
        ),
      ).resolves.toBe(1);
      expect(cListCalls).toBe(2);
      expect(cWaits).toEqual([]);

      // (d) No time left for the re-read -> no re-read.
      let dListCalls = 0;
      const dWaits: number[] = [];
      await expect(
        closeLeftovers(
          {
            ...base,
            list: async () => {
              dListCalls += 1;
              return ["250331908401"];
            },
            contractState: async () => "closed",
          },
          {
            budgetMs: SETTLE_MS + CLI_TIMEOUT_MS - 1,
            wait: async (ms) => {
              dWaits.push(ms);
              vi.advanceTimersByTime(ms);
            },
          },
        ),
      ).resolves.toBe(1);
      expect(dListCalls).toBe(2);
      expect(dWaits).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  test("[E2E-017] The leftover count is reported last", () => {
    const demo = readFileSync(join(REPO_ROOT, "tests/e2e/signed-in/demo.e2e.ts"), "utf8");
    const start = testStart(demo, "[ADAT-003] No open contracts");
    expect(start).toBeGreaterThan(-1);
    const end = demo.slice(start).search(/\n {2}\}?\);/) + start;
    expect(end).toBeGreaterThan(start);
    const body = demo.slice(start, end);
    const leftovers = body.indexOf("checkLeftovers(");
    expect(leftovers).toBeGreaterThan(-1);
    expect(body.indexOf('"every contract the tests opened was closed"')).toBeGreaterThan(-1);
    expect(body.indexOf('"every contract the tests opened was closed"')).toBeLessThan(leftovers);
    expect(body.indexOf('run(["portfolio"')).toBeGreaterThan(-1);
    expect(body.indexOf('run(["portfolio"')).toBeLessThan(leftovers);
    expect(body.indexOf('"stdout is []"')).toBeGreaterThan(-1);
    expect(body.indexOf('"stdout is []"')).toBeLessThan(leftovers);
  });
});

describe("E2E suites", () => {
  test("[E2E-020] The smoke tests", () => {
    const smoke = SMOKE_SIGNED_IN_TESTS as readonly string[];
    const titles = titlesIn(signedInFiles());
    const smokeOrder = titles.filter((title) => smoke.includes(title));
    expect(smokeOrder).toEqual([...SMOKE_SIGNED_IN_TESTS]);
    const expected = [
      "[AUTH-002] Successful browser sign-in",
      "[AUTH-009] Signed in through the browser",
      "[ACCT-003] Demo account in use when nothing is saved",
      "[ADAT-001] Default demo account",
      "[TRD-002] Demo buy",
      "[TRD-005] Sell at market price",
      "[ADAT-003] No open contracts",
      "[E2E-025] The real Options account",
      "[E2E-025] A declined buy card",
      "[E2E-025] A confirmed buy and sell",
      "[AUTH-011] Logout then status",
    ];
    expect([...SMOKE_SIGNED_IN_TESTS]).toEqual(expected);
    expect(smokeOrder).toEqual(expected);
    const pattern = suiteNamePattern("smoke");
    expect(pattern).toBeInstanceOf(RegExp);
    for (const separator of [" > ", " ", "\t"]) {
      const kept = titles.filter((title) => pattern?.test(`signed-in demo account${separator}${title}`));
      expect(kept).toEqual(smokeOrder);
      expect([...kept].sort()).toEqual([...SMOKE_SIGNED_IN_TESTS].sort());
      expect(pattern?.test(`signed-in demo account${separator}[TRD-005] Sell at market price: the Multipliers contract`)).toBe(false);
    }
    expect(pattern?.test("[TRD-005] Sell at market price")).toBe(true);
    expect(pattern?.test("x[TRD-005] Sell at market price")).toBe(false);
  });

  test("[E2E-020] The smoke tests: no other test name ends with a smoke test's name", () => {
    const smoke = SMOKE_SIGNED_IN_TESTS as readonly string[];
    /** The names, other than the smoke tests, that end with a smoke test's name after whitespace, which the smoke pattern would keep. */
    const clashes = (titles: string[]) =>
      titles.filter((title) => !smoke.includes(title) && smoke.some((name) => title.endsWith(name) && /\s$/.test(title.slice(0, -name.length))));
    const titles = titlesIn(e2eFiles("tests/e2e"));
    expect(titles.length).toBeGreaterThan(smoke.length);
    expect(clashes(titles)).toEqual([]);
    expect(clashes([...titles, "Retry [TRD-005] Sell at market price"])).toEqual(["Retry [TRD-005] Sell at market price"]);
    expect(clashes(["Retry\t[AUTH-011] Logout then status"])).toEqual(["Retry\t[AUTH-011] Logout then status"]);
  });

  test("[E2E-020] The smoke tests: a title that isn't a string literal makes the guard throw", () => {
    const dir = mkdtempSync(join(tmpdir(), "deriv-e2e-titles-"));
    try {
      const planted = join(dir, "planted.e2e.ts");
      writeFileSync(planted, 'test("[AUTH-001] A literal", () => {});\ntest.each([1])("[AUTH-001] Each %s", () => {});\n');
      expect(() => titlesIn([planted])).toThrow(`${planted} has a test title that isn't a plain string literal`);
      writeFileSync(planted, "const name = 1;\ntest(`[AUTH-001] Template ${name}`, () => {});\n");
      expect(() => titlesIn([planted])).toThrow(planted);
      writeFileSync(planted, 'test("[AUTH-001] A literal", () => {});\n');
      expect(titlesIn([planted])).toEqual(["[AUTH-001] A literal"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("[E2E-020] Smoke and regression", async () => {
    expect(e2eSuite({})).toBe("regression");
    expect(e2eSuite({ E2E_SUITE: "" })).toBe("regression");
    expect(e2eSuite({ E2E_SUITE: "smoke" })).toBe("smoke");
    expect(e2eSuite({ E2E_SUITE: "regression" })).toBe("regression");
    expect(() => e2eSuite({ E2E_SUITE: "nightly" })).toThrow('E2E_SUITE must be "smoke" or "regression".');
    expect(suiteNamePattern("regression")).toBeUndefined();
    const config = readFileSync(join(REPO_ROOT, "vitest.e2e-signed-in.config.ts"), "utf8");
    expect(config).toContain("const pattern = suiteNamePattern(e2eSuite(process.env));");
    expect(config).toContain("...(pattern && { testNamePattern: pattern }),");
    expect(config).not.toContain("definedSettings");
    if (!process.env.E2E_SUITE) expect("testNamePattern" in (await testSettings("vitest.e2e-signed-in.config.ts"))).toBe(false);
    expect((await testSettings("vitest.e2e.config.ts")).testNamePattern).toBeUndefined();
  });
});

describe("E2E real-account tests", () => {
  const real = () => readFileSync(join(REPO_ROOT, REAL_FILE), "utf8");

  test("[E2E-025] The real-account tests", () => {
    const titles = titlesIn([REAL_FILE]);
    expect(titles).toEqual([
      "[E2E-025] The real Options account",
      "[E2E-025] A declined buy card",
      "[E2E-025] A declined sell card",
      "[E2E-025] A declined update card",
      "[E2E-025] A declined cancel card",
      "[E2E-025] A declined auto start card",
      "[E2E-025] A declined auto resume card",
      "[E2E-025] A confirmed buy and sell",
      "[E2E-025] --yes refused on the real account",
      "[E2E-025] --yes allowed for the real account",
    ]);
    expect(titles.filter((title) => (SMOKE_SIGNED_IN_TESTS as readonly string[]).includes(title))).toEqual([
      "[E2E-025] The real Options account",
      "[E2E-025] A declined buy card",
      "[E2E-025] A confirmed buy and sell",
    ]);
    expect(real()).toContain('describe.skipIf(signInFailure !== null)("signed-in real account"');
    expect(real()).not.toContain("e2eSuite");
  });

  test("[E2E-025] The real-account file runs after the demo tests", async () => {
    const files = filesUnder("tests/e2e/signed-in").filter((file) => file.endsWith(".e2e.ts"));
    expect([...files].sort()).toEqual([...signedInFiles()].sort());
    expect(signedInFiles()).toEqual(["tests/e2e/signed-in/demo.e2e.ts", REAL_FILE, "tests/e2e/signed-in/sign-out.e2e.ts"]);
    expect(signedInOrder("/repo/tests/e2e/signed-in/other.e2e.ts")).toBe(SIGNED_IN_FILES.length);
    const sequencer = new SignedInSequencer({} as never);
    const specs = ["sign-out.e2e.ts", "real.e2e.ts", "demo.e2e.ts"].map((name) => ({ moduleId: `/repo/tests/e2e/signed-in/${name}` }));
    const sorted = await sequencer.sort(specs as never);
    expect(sorted.map((spec) => spec.moduleId.split("/").at(-1))).toEqual(["demo.e2e.ts", "real.e2e.ts", "sign-out.e2e.ts"]);
    const config = readFileSync(join(REPO_ROOT, "vitest.e2e-signed-in.config.ts"), "utf8");
    expect(config).toContain("sequence: { sequencer: SignedInSequencer },");
  });

  test("[E2E-025] The real Options account: the missing account's message", () => {
    expect(real()).toContain("const id = realUsdAccount(parseJsonRecords(label, result.stdout));");
    expect(real()).toContain('check(label, "the test account has a real USD Options account", typeof id === "string");');
    expect(() => check(commandLabel(["accounts", "list", "--output", "json"]), "the test account has a real USD Options account", false)).toThrow(
      new E2ECheckError("deriv accounts list: the test account has a real USD Options account"),
    );
  });

  test("[E2E-025] The real Options account: a transient failure is retried once", async () => {
    const reply = (code: number | null, stderr = "") => ({ code, stdout: "", stderr });
    const rateLimitStderr = `${JSON.stringify({ error: { code: "api_error", message: "planted", exitCode: 1, apiCode: "RateLimit" } })}\n`;
    const otherApiStderr = `${JSON.stringify({ error: { code: "api_error", message: "planted", exitCode: 1, apiCode: "InvalidToken" } })}\n`;
    const attempt = async (replies: { code: number | null; stderr?: string }[]) => {
      const queue = [...replies];
      const run = vi.fn(async () => {
        const next = queue.shift();
        return reply(next?.code ?? null, next?.stderr ?? "");
      });
      const wait = vi.fn<(ms: number) => Promise<void>>(async () => undefined);
      const result = await runWithRetry(run, wait);
      return { result: result.code, stderr: result.stderr, runs: run.mock.calls.length, waits: wait.mock.calls.map(([ms]) => ms) };
    };
    expect(ACCOUNT_LIST_RETRY_MS).toBe(5_000);
    expect(RATE_LIMIT_BACKOFF_MS).toEqual([15_000, 30_000, 60_000]);
    expect(RATE_LIMIT_WAIT_MS).toBe(105_000);
    expect(rateLimited(rateLimitStderr)).toBe(true);
    expect(rateLimited(`Some note\n${rateLimitStderr}`)).toBe(true);
    expect(rateLimited(otherApiStderr)).toBe(false);
    expect(rateLimited(`${JSON.stringify({ error: { code: "network_error", apiCode: "RateLimit" } })}\n`)).toBe(false);
    expect(rateLimited("")).toBe(false);
    expect(rateLimited("Error: planted\n")).toBe(false);

    expect(await attempt([{ code: 1 }, { code: 0 }])).toEqual({ result: 0, stderr: "", runs: 2, waits: [ACCOUNT_LIST_RETRY_MS] });
    expect(await attempt([{ code: 1 }, { code: 1 }])).toEqual({ result: 1, stderr: "", runs: 2, waits: [ACCOUNT_LIST_RETRY_MS] });
    expect(await attempt([{ code: 1 }, { code: 3 }])).toEqual({ result: 3, stderr: "", runs: 2, waits: [ACCOUNT_LIST_RETRY_MS] });
    for (const code of [0, 2, 3, 4, null]) {
      expect(await attempt([{ code }, { code: 0 }]), String(code)).toEqual({ result: code, stderr: "", runs: 1, waits: [] });
      expect(await attempt([{ code, stderr: rateLimitStderr }, { code: 0 }]), `${code} rateLimited`).toEqual({
        result: code,
        stderr: rateLimitStderr,
        runs: 1,
        waits: [],
      });
    }
    expect(await attempt([{ code: 1, stderr: rateLimitStderr }, { code: 0 }])).toEqual({
      result: 0,
      stderr: "",
      runs: 2,
      waits: [15_000],
    });
    expect(
      await attempt([
        { code: 1, stderr: rateLimitStderr },
        { code: 1, stderr: rateLimitStderr },
        { code: 1, stderr: rateLimitStderr },
        { code: 1, stderr: rateLimitStderr },
      ]),
    ).toEqual({
      result: 1,
      stderr: rateLimitStderr,
      runs: 4,
      waits: [15_000, 30_000, 60_000],
    });
    expect(await attempt([{ code: 1, stderr: rateLimitStderr }, { code: 1, stderr: otherApiStderr }, { code: 0 }])).toEqual({
      result: 0,
      stderr: "",
      runs: 3,
      waits: [15_000, ACCOUNT_LIST_RETRY_MS],
    });
    expect(
      await attempt([{ code: 1, stderr: rateLimitStderr }, { code: 1, stderr: otherApiStderr }, { code: 1, stderr: otherApiStderr }, { code: 0 }]),
    ).toEqual({
      result: 1,
      stderr: otherApiStderr,
      runs: 3,
      waits: [15_000, ACCOUNT_LIST_RETRY_MS],
    });
    expect(await attempt([{ code: 1 }, { code: 1, stderr: rateLimitStderr }, { code: 0 }])).toEqual({
      result: 0,
      stderr: "",
      runs: 3,
      waits: [ACCOUNT_LIST_RETRY_MS, 15_000],
    });
    expect(
      await attempt([
        { code: 1 },
        { code: 1, stderr: rateLimitStderr },
        { code: 1, stderr: rateLimitStderr },
        { code: 1, stderr: rateLimitStderr },
        { code: 1, stderr: rateLimitStderr },
      ]),
    ).toEqual({
      result: 1,
      stderr: rateLimitStderr,
      runs: 5,
      waits: [ACCOUNT_LIST_RETRY_MS, 15_000, 30_000, 60_000],
    });
    expect(
      await attempt([{ code: 1, stderr: rateLimitStderr }, { code: 1, stderr: otherApiStderr }, { code: 1, stderr: rateLimitStderr }, { code: 0 }]),
    ).toEqual({
      result: 0,
      stderr: "",
      runs: 4,
      waits: [15_000, ACCOUNT_LIST_RETRY_MS, 30_000],
    });
    vi.useFakeTimers();
    try {
      const run = vi
        .fn<() => Promise<{ code: number | null; stdout: string; stderr: string }>>()
        .mockResolvedValueOnce(reply(1))
        .mockResolvedValueOnce(reply(0));
      const pending = runWithRetry(run);
      await vi.advanceTimersByTimeAsync(4_999);
      expect(run).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect((await pending).code).toBe(0);
      expect(run).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
    const source = real();
    const first = source.slice(testStart(source, "[E2E-025] The real Options account"), testStart(source, "[E2E-025] A declined buy card"));
    expect(first).toContain("const result = await runWithRetry(() => run(args));");
    expect(first).toContain("checkExit(label, result, 0);");
    expect(flat(first)).toContain(flat("}, timeoutFor(6, LEFTOVERS_HOOK_MS + RATE_LIMIT_WAIT_MS + ACCOUNT_LIST_RETRY_MS));"));
    const preconditions = readFileSync(join(REPO_ROOT, "tests/e2e/signed-in/preconditions.ts"), "utf8");
    expect(preconditions).toContain('import { ExitCode } from "../../../src/exit-codes.js";');
    expect(preconditions).toContain("result.code !== ExitCode.Unexpected");
    expect(preconditions).not.toMatch(/ExitCode\.(?:Unauthorized|Forbidden|Usage)/);
  });

  test("[E2E-025] The real Options account: only a USD one", () => {
    const demo = { account_id: "DOT90000001", account_type: "demo", currency: "USD" };
    const euro = { account_id: "ROT90000002", account_type: "real", currency: "EUR" };
    const usd = { account_id: "ROT90000003", account_type: "real", currency: "USD" };
    expect(realUsdAccount([demo, euro, usd])).toBe("ROT90000003");
    expect(realUsdAccount([demo, euro])).toBeUndefined();
    expect(realUsdAccount([demo, { account_id: "ROT90000004", account_type: "real" }])).toBeUndefined();
    expect(realUsdAccount([{ account_id: 7, account_type: "real", currency: "USD" }])).toBeUndefined();
  });

  test("[E2E-027] Leftovers on the real account", () => {
    const source = real();
    expect(source).toContain('const LIVE_RUNS = ["running", "paused"];');
    expect(flat(source)).toContain(
      flat(
        'leftoversOn(configHome, onReal([]), { statuses: LIVE_RUNS, close: (action, id) => card(["trade", action, id, "--output", "json"], "yes", QUESTIONS[action]), fallback });',
      ),
    );
    const first = source.slice(testStart(source, "[E2E-025] The real Options account"), testStart(source, "[E2E-025] A declined buy card"));
    expect(first.indexOf("await writeSettings({ realTrading: true, allowYes: false });")).toBeGreaterThan(-1);
    expect(first.indexOf("await writeSettings({ realTrading: true, allowYes: false });")).toBeLessThan(
      first.indexOf("closeLeftovers(realLeftovers(), { budgetMs: LEFTOVERS_BUDGET_MS }).catch(() => null)"),
    );
    expect(flat(first)).toContain(flat("}, timeoutFor(6, LEFTOVERS_HOOK_MS + RATE_LIMIT_WAIT_MS + ACCOUNT_LIST_RETRY_MS));"));
    expect(source).toContain("const LEFTOVERS_BUDGET_MS = leftoversBudget(LEFTOVERS_HOOK_MS);");
    const cleanup = first.indexOf("closeLeftovers(realLeftovers(), { budgetMs: LEFTOVERS_BUDGET_MS }).catch(() => null)");
    expect(first.indexOf("leftoversFailed = leftovers !== 0;")).toBeGreaterThan(cleanup);
    expect(first.indexOf("checkLeftovers(leftovers);")).toBeGreaterThan(first.indexOf("leftoversFailed = leftovers !== 0;"));
    const gate = "beforeEach(({ skip, task }) => skip(leftoversFailed && task.name !== FIRST_TEST));";
    expect(source).toContain(gate);
    expect(source.indexOf(gate)).toBeLessThan(testStart(source, "[E2E-025] The real Options account"));
    expect(source).toContain('const FIRST_TEST = "[E2E-025] The real Options account";');
    expect(source).toContain("let leftoversFailed = true;");
    expect(source.match(/^ +leftoversFailed = /gm)).toHaveLength(1);
    expect(source.match(/checkLeftovers\(/g)).toHaveLength(1);
    expect(source).toContain("const open = new Set<string>();");
    expect(source).toContain("async function buyMultipliers(extra: string[]): Promise<string> {");
    for (const file of ["tests/fixtures/e2e-skip/skip.e2e.ts", "tests/fixtures/e2e-hang/hang.e2e.ts"]) {
      const fixture = readFileSync(join(REPO_ROOT, file), "utf8");
      expect(fixture, file).toContain("let leftoversFailed = true;");
      expect(fixture, file).toContain(gate.replace("FIRST_TEST", '"first"'));
      expect(fixture, file).toContain("leftoversFailed = leftovers !== 0;");
    }
  });

  test("[E2E-027] Leftovers on the real account: a failed cleanup skips the later tests", async () => {
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("VITEST")));
    const stdout = await new Promise<string>((resolve, reject) => {
      const child = spawn(process.execPath, ["node_modules/vitest/vitest.mjs", "run", "--config", "tests/fixtures/e2e-skip/vitest.config.ts"], {
        cwd: REPO_ROOT,
        env,
        timeout: 60_000,
      });
      let output = "";
      child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString("utf8")));
      child.stderr.resume();
      child.on("error", reject);
      child.on("close", () => resolve(output));
    });
    expect(stdout.split("\n").filter((line) => /^(?:PASS|FAIL) /.test(line))).toEqual(["FAIL real > first"]);
    expect(stdout).toContain("deriv portfolio: the contracts earlier runs left open were closed");
    expect(stdout).toContain("0 passed, 1 failed, 1 skipped");
  }, 60_000);

  test("[E2E-027] Leftovers on the real account: a cleanup that never finishes skips the later tests", async () => {
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("VITEST")));
    const stdout = await new Promise<string>((resolve, reject) => {
      const child = spawn(process.execPath, ["node_modules/vitest/vitest.mjs", "run", "--config", "tests/fixtures/e2e-hang/vitest.config.ts"], {
        cwd: REPO_ROOT,
        env,
        timeout: 60_000,
      });
      let output = "";
      child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString("utf8")));
      child.stderr.resume();
      child.on("error", reject);
      child.on("close", () => resolve(output));
    });
    expect(stdout.split("\n").filter((line) => /^(?:PASS|FAIL|SKIP) /.test(line))).toEqual(["FAIL real > first", "SKIP real > later"]);
    expect(stdout).toContain("  timed out");
    expect(stdout).toContain("0 passed, 1 failed, 1 skipped");
  }, 60_000);

  test("[E2E-027] The cleanup after the real-account tests", () => {
    const source = real();
    const cleanup = source.slice(source.indexOf("afterAll("), source.indexOf("  test("));
    expect(flat(cleanup)).toContain(
      flat(
        "checkClosed(await cleanupAfter(firstCleanup, FIRST_CLEANUP_WAIT_MS, () => closeLeftovers(realLeftovers(() => [...open]), { budgetMs: CLEANUP_BUDGET_MS, fallbackRuns: () => [...startedRuns] }).catch(() => null)));",
      ),
    );
    expect(source).toContain("const startedRuns = new Set<string>();");
    const resume = source.slice(testStart(source, "[E2E-025] A declined auto resume card"), testStart(source, "[E2E-025] A confirmed buy and sell"));
    expect(resume.indexOf("if (runId !== undefined) startedRuns.add(runId);")).toBeGreaterThan(resume.indexOf("const runId = "));
    expect(resume.indexOf("if (runId !== undefined) startedRuns.add(runId);")).toBeLessThan(resume.indexOf("await stopRunAfter("));
    expect(source.match(/"auto",\s*"start"/g)?.length).toBe(2);
    expect(flat(cleanup)).toContain(flat("}, CLEANUP_HOOK_MS);"));
    expect(source).toContain("const FIRST_CLEANUP_WAIT_MS = 60_000;");
    expect(source).toContain("const CLEANUP_BUDGET_MS = leftoversBudget(CLEANUP_HOOK_MS - FIRST_CLEANUP_WAIT_MS);");
    expect(source).not.toContain('status === "running"');
    expect(leftoversBudget(600_000)).toBeGreaterThan(0);
    expect(leftoversBudget(600_000)).toBeLessThan(600_000);
    let message = "";
    try {
      checkClosed(2);
    } catch (error) {
      expect(error).toBeInstanceOf(E2ECheckError);
      message = (error as Error).message;
    }
    expect(message).toBe("deriv trade: the cleanup stops every run and closes every contract (2 not closed)");
    expect(() => checkClosed(null)).toThrow(new E2ECheckError("deriv trade: the cleanup listed the runs and contracts"));
    expect(() => checkClosed(0)).not.toThrow();
  });

  test("[E2E-027] The cleanup after the real-account tests: it waits for the first cleanup", async () => {
    const source = real();
    const first = source.slice(testStart(source, "[E2E-025] The real Options account"), testStart(source, "[E2E-025] A declined buy card"));
    expect(flat(first)).toContain(
      flat(
        "firstCleanup = closeLeftovers(realLeftovers(), { budgetMs: LEFTOVERS_BUDGET_MS }).catch(() => null);\n    const leftovers = await firstCleanup;",
      ),
    );
    expect(source).toContain("let firstCleanup: Promise<number | null> | undefined;");
    expect(leftoversBudget(600_000 - 60_000)).toBeGreaterThan(0);
    vi.useFakeTimers();
    try {
      const second = vi.fn(async () => 0);
      const hung = cleanupAfter(new Promise<number>(() => undefined), 60_000, second);
      await vi.advanceTimersByTimeAsync(60_000);
      await expect(hung).resolves.toBeNull();
      expect(second).not.toHaveBeenCalled();
      expect(() => checkClosed(null)).toThrow(new E2ECheckError("deriv trade: the cleanup listed the runs and contracts"));
      const order: string[] = [];
      let finish: (value: number) => void = () => undefined;
      const running = new Promise<number>((resolve) => (finish = resolve));
      const after = cleanupAfter(
        running.then((value) => (order.push("first"), value)),
        60_000,
        async () => (order.push("second"), 2),
      );
      await vi.advanceTimersByTimeAsync(30_000);
      expect(order).toEqual([]);
      finish(0);
      await expect(after).resolves.toBe(2);
      expect(order).toEqual(["first", "second"]);
      await expect(cleanupAfter(Promise.reject(new Error("planted")), 60_000, async () => 0)).resolves.toBe(0);
      await expect(cleanupAfter(undefined, 60_000, async () => 1)).resolves.toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  test("[E2E-027] Real runs' stop loss", () => {
    const source = real();
    const starts = source.match(/\[\s*"auto",\s*"start"[^\]]*\]/g) ?? [];
    expect(starts).toHaveLength(2);
    const resume = source.slice(testStart(source, "[E2E-025] A declined auto resume card"), testStart(source, "[E2E-025] A confirmed buy and sell"));
    for (const start of starts)
      expect(flat(start)).toContain(flat(resume.includes(start) ? '"--params", RESUME_RUN_PARAMS,' : '"--params", RUN_PARAMS,'));
    expect(source).toContain('const RUN_PARAMS = JSON.stringify({ take_profit: "5", stop_loss: STAKES.options, max_stake: STAKES.options });');
    expect(source).toContain(
      'const RESUME_RUN_PARAMS = JSON.stringify({ take_profit: "5", stop_loss: (2 * Number(STAKES.options)).toFixed(2), max_stake: STAKES.options });',
    );
  });

  test("[E2E-025] A declined update card", () => {
    const source = real();
    const body = source.slice(testStart(source, "[E2E-025] A declined update card"), testStart(source, "[E2E-025] A declined cancel card"));
    expect(body.match(/await readContractField\(configHome, contractId, "limit_order", onReal\(\[\]\)\)/g)).toHaveLength(2);
    expect(source).not.toMatch(/await contractField\(/);
    const preconditions = readFileSync(join(REPO_ROOT, "tests/e2e/signed-in/preconditions.ts"), "utf8");
    const strict = preconditions.slice(preconditions.indexOf("export async function readContractField"));
    expect(strict.slice(0, strict.indexOf("\n}"))).toMatch(
      /checkExit\(label, result, 0\);[\s\S]*check\(label, "the contract was read", value !== undefined\);/,
    );
  });

  test("[E2E-025] A declined auto resume card", () => {
    const source = real();
    const body = source.slice(testStart(source, "[E2E-025] A declined auto resume card"), testStart(source, "[E2E-025] A confirmed buy and sell"));
    expect(flat(body)).toContain(flat('"--params", RESUME_RUN_PARAMS,'));
    const ended = 'check(pauseLabel, "the run is still running when paused", !(paused.code === 1 && runEnded(paused.stderr)));';
    const exit = "checkExit(pauseLabel, paused, 0);";
    const status = 'check(pauseLabel, "the record\'s status is paused", parseJsonRecord(pauseLabel, paused.stdout).status === "paused");';
    expect(body.indexOf(ended)).toBeGreaterThan(-1);
    expect(body.indexOf(ended)).toBeLessThan(body.indexOf(exit));
    expect(body.indexOf(exit)).toBeLessThan(body.indexOf(status));
    expect(body.indexOf(status)).toBeLessThan(body.indexOf("QUESTIONS.resume"));
    expect(body.match(/"the run is still running when paused"/g)).toHaveLength(1);
    expect(source.match(/RESUME_RUN_PARAMS/g)).toHaveLength(2);
    const start = body.indexOf("const runId = ");
    expect(body.search(/await stopRunAfter\(\s*async \(\) => \{/)).toBeGreaterThan(start);
    expect(
      body
        .slice(start, body.indexOf("await stopRunAfter("))
        .trim()
        .split("\n")
        .slice(1)
        .map((line) => line.trim()),
    ).toEqual(["if (runId !== undefined) startedRuns.add(runId);"]);
    expect(body.indexOf("await stopRunAfter(")).toBeLessThan(body.indexOf("checkExit(startLabel, started, 0);"));
    expect(flat(body)).toContain(flat('}, async () => runId !== undefined && (await run(onReal(["auto", "stop", runId, "--output", "json"]))));'));
  });

  test("[E2E-025] A declined auto resume card: only an ended run's error reads as ended", async () => {
    const apiError = (apiCode?: string) =>
      `${JSON.stringify({ error: { code: "api_error", message: "planted", exitCode: 1, ...(apiCode && { apiCode }) } })}\n`;
    for (const apiCode of ["RunNotRunning", "RunAlreadyStopped", "InvalidState"]) expect(runEnded(apiError(apiCode)), apiCode).toBe(true);
    expect(runEnded(`Some note\n${apiError("RunNotRunning")}`)).toBe(true);
    expect(runEnded(apiError("RateLimit"))).toBe(false);
    expect(runEnded(apiError())).toBe(false);
    expect(
      runEnded(
        `${JSON.stringify({ error: { code: "unexpected_error", message: "No reply from the Deriv API within 30 seconds.", exitCode: 1 } })}\n`,
      ),
    ).toBe(false);
    expect(runEnded(`${JSON.stringify({ error: { code: "network_error", apiCode: "RunNotRunning" } })}\n`)).toBe(false);
    expect(runEnded("")).toBe(false);
    expect(runEnded("null\n")).toBe(false);
    expect(runEnded("Error: planted\n")).toBe(false);
    expect(lastErrorRecord(`Some note\n${apiError("RunNotRunning")}\n`)).toEqual({
      code: "api_error",
      message: "planted",
      exitCode: 1,
      apiCode: "RunNotRunning",
    });
    for (const stderr of ["", "null\n", "Error: planted\n", '{"error":"planted"}\n', '[{"error":{}}]\n'])
      expect(lastErrorRecord(stderr), stderr).toBeUndefined();
    expect(SAME_START_RETRY_MS).toBe(2_000);
    expect(CONTRACT_CHANGE_GAP_MS).toBe(5_000);
    expect(CANCEL_GAP_MS).toBe(2_000);
    expect(TOO_FREQUENT_RETRY_MS).toBe(10_000);
    expect(sameStartSellTime(apiError("SameStartSellTime"))).toBe(true);
    expect(sameStartSellTime(`Some note\n${apiError("SameStartSellTime")}`)).toBe(true);
    expect(sameStartSellTime(apiError("DealCancellationNotBought"))).toBe(false);
    expect(sameStartSellTime(apiError())).toBe(false);
    expect(sameStartSellTime(`${JSON.stringify({ error: { code: "network_error", apiCode: "SameStartSellTime" } })}\n`)).toBe(false);
    expect(sameStartSellTime("")).toBe(false);
    expect(sameStartSellTime("null\n")).toBe(false);
    expect(sameStartSellTime("Error: planted\n")).toBe(false);
    expect(contractUpdateTooFrequent(apiError("ContractUpdateTooFrequent"))).toBe(true);
    expect(contractUpdateTooFrequent(`Some note\n${apiError("ContractUpdateTooFrequent")}`)).toBe(true);
    expect(contractUpdateTooFrequent(apiError("SameStartSellTime"))).toBe(false);
    expect(contractUpdateTooFrequent(apiError("DealCancellationNotBought"))).toBe(false);
    expect(contractUpdateTooFrequent(apiError())).toBe(false);
    expect(contractUpdateTooFrequent(`${JSON.stringify({ error: { code: "network_error", apiCode: "ContractUpdateTooFrequent" } })}\n`)).toBe(false);
    expect(contractUpdateTooFrequent("")).toBe(false);
    expect(contractUpdateTooFrequent("null\n")).toBe(false);
    expect(contractUpdateTooFrequent("Error: planted\n")).toBe(false);
    const waits: number[] = [];
    const wait = async (ms: number) => {
      waits.push(ms);
    };
    await waitSince(10_000, 5_000, wait, () => 12_000);
    await waitSince(10_000, 5_000, wait, () => 15_000);
    await waitSince(10_000, 5_000, wait, () => 20_000);
    await waitSince(undefined, 5_000, wait, () => 12_000);
    expect(waits).toEqual([3_000]);
    const files = ["tests/e2e/signed-in/preconditions.ts", REAL_FILE, "tests/e2e/signed-in/sign-out.e2e.ts"].map((file) =>
      readFileSync(join(REPO_ROOT, file), "utf8"),
    );
    for (const source of files) {
      expect(source).toContain("lastErrorRecord(");
      expect(source).not.toContain('.split("\\n").at(-1)');
    }
  });

  test("[E2E-030] Deal cancellation waits out CANCEL_GAP_MS and retries once on SameStartSellTime", () => {
    expect(CANCEL_GAP_MS).toBe(2_000);
    expect(SAME_START_RETRY_MS).toBe(2_000);
    expect(sameStartSellTime(`${JSON.stringify({ error: { code: "api_error", apiCode: "SameStartSellTime" } })}\n`)).toBe(true);
    const demo = readFileSync(join(REPO_ROOT, "tests/e2e/signed-in/demo.e2e.ts"), "utf8");
    expect(demo).toContain("await waitSince(boughtAt, CANCEL_GAP_MS);");
    expect(demo).toContain("sameStartSellTime(");
    expect(demo).toContain("SAME_START_RETRY_MS");
  });

  test("[E2E-031] Contract updates wait out CONTRACT_CHANGE_GAP_MS and retry once on ContractUpdateTooFrequent", async () => {
    expect(CONTRACT_CHANGE_GAP_MS).toBe(5_000);
    expect(TOO_FREQUENT_RETRY_MS).toBe(10_000);
    expect(contractUpdateTooFrequent(`${JSON.stringify({ error: { code: "api_error", apiCode: "ContractUpdateTooFrequent" } })}\n`)).toBe(true);
    const waits: number[] = [];
    await waitSince(
      10_000,
      CONTRACT_CHANGE_GAP_MS,
      async (ms) => void waits.push(ms),
      () => 12_000,
    );
    expect(waits).toEqual([3_000]);
    const demo = readFileSync(join(REPO_ROOT, "tests/e2e/signed-in/demo.e2e.ts"), "utf8");
    expect(demo).toContain("await waitSince(multipliersChangedAt, CONTRACT_CHANGE_GAP_MS);");
    expect(demo).toContain("contractUpdateTooFrequent(");
    expect(demo).toContain("TOO_FREQUENT_RETRY_MS");
  });

  test("[E2E-032] runWithRetry backs off on RateLimit and keeps one retry for other exit-1 errors", async () => {
    const rateLimit = `${JSON.stringify({ error: { code: "api_error", apiCode: "RateLimit" } })}\n`;
    const other = `${JSON.stringify({ error: { code: "api_error", apiCode: "InternalError" } })}\n`;
    const runSeq = async (results: { code: number | null; stdout: string; stderr: string }[]) => {
      const waits: number[] = [];
      let index = 0;
      const reply = await runWithRetry(
        async () => results[index++]!,
        async (ms) => void waits.push(ms),
      );
      return { reply, waits, runs: index };
    };
    const rateThenTransient = await runSeq([
      { code: 1, stdout: "", stderr: rateLimit },
      { code: 1, stdout: "", stderr: other },
      { code: 0, stdout: "[]", stderr: "" },
    ]);
    expect(rateThenTransient.reply.code).toBe(0);
    expect(rateThenTransient.waits).toEqual([RATE_LIMIT_BACKOFF_MS[0], ACCOUNT_LIST_RETRY_MS]);

    const transientThenRate = await runSeq([
      { code: 1, stdout: "", stderr: other },
      { code: 1, stdout: "", stderr: rateLimit },
      { code: 0, stdout: "[]", stderr: "" },
    ]);
    expect(transientThenRate.reply.code).toBe(0);
    expect(transientThenRate.waits).toEqual([ACCOUNT_LIST_RETRY_MS, RATE_LIMIT_BACKOFF_MS[0]]);

    const transientThenExhausted = await runSeq([
      { code: 1, stdout: "", stderr: other },
      { code: 1, stdout: "", stderr: rateLimit },
      { code: 1, stdout: "", stderr: rateLimit },
      { code: 1, stdout: "", stderr: rateLimit },
      { code: 1, stdout: "", stderr: rateLimit },
    ]);
    expect(transientThenExhausted.reply.code).toBe(1);
    expect(transientThenExhausted.reply.stderr).toBe(rateLimit);
    expect(transientThenExhausted.runs).toBe(5);
    expect(transientThenExhausted.waits).toEqual([ACCOUNT_LIST_RETRY_MS, ...RATE_LIMIT_BACKOFF_MS]);

    const resumed = await runSeq([
      { code: 1, stdout: "", stderr: rateLimit },
      { code: 1, stdout: "", stderr: other },
      { code: 1, stdout: "", stderr: rateLimit },
      { code: 0, stdout: "[]", stderr: "" },
    ]);
    expect(resumed.reply.code).toBe(0);
    expect(resumed.waits).toEqual([RATE_LIMIT_BACKOFF_MS[0], ACCOUNT_LIST_RETRY_MS, RATE_LIMIT_BACKOFF_MS[1]]);
  });

  test("[E2E-025] A declined auto resume card: the run is stopped when a check fails", async () => {
    const order: string[] = [];
    const failing = stopRunAfter(
      async () => {
        order.push("pause");
        check("deriv auto pause", "the run is still running when paused", false);
      },
      async () => order.push("stop"),
    );
    await expect(failing).rejects.toThrow(new E2ECheckError("deriv auto pause: the run is still running when paused"));
    expect(order).toEqual(["pause", "stop"]);
    const stopFails = stopRunAfter(
      async () => check("deriv auto resume", "the run is still paused", false),
      async () => {
        throw new Error("planted stop failure");
      },
    );
    await expect(stopFails).rejects.toThrow(new E2ECheckError("deriv auto resume: the run is still paused"));
    const stop = vi.fn(async () => true);
    await expect(stopRunAfter(async () => undefined, stop)).resolves.toBeUndefined();
    expect(stop).toHaveBeenCalledTimes(1);
  });

  test("[E2E-025] A card in a pseudo-terminal", () => {
    expect(shellWords(["/usr/bin/node", "dist/cli.js", "--params", `{"a":"it's"}`])).toBe(
      `'/usr/bin/node' 'dist/cli.js' '--params' '{"a":"it'\\''s"}'`,
    );
    expect(scriptArgs("cmd")).toEqual(["-q", "-e", "-c", "cmd", "/dev/null"]);
    const esc = String.fromCharCode(0x1b);
    const bel = String.fromCharCode(0x07);
    expect(
      stripControlCodes(
        `${esc}[1mREAL MONEY${esc}[22m · Account X\r\n${esc}]0;title${bel}${esc}7? Place this trade with real money? (y/N) ${esc}[2K`,
      ),
    ).toBe("REAL MONEY · Account X\n? Place this trade with real money? (y/N) ");
  });

  test.skipIf(process.platform === "win32")(
    "[E2E-025] A card in a pseudo-terminal: the answer is typed once the question shows",
    async () => {
      await withConfigHome(async (folder) => {
        const bin = join(folder, "bin");
        mkdirSync(bin);
        const fake = [
          `#!${process.execPath}`,
          "const [q, e, c, command, log] = process.argv.slice(2);",
          'if (q !== "-q" || e !== "-e" || c !== "-c" || log !== "/dev/null") process.exit(9);',
          "const file = /> '([^']+)'$/.exec(command)[1];",
          'const question = process.env.FAKE_QUESTION || "Place this trade with real money? (y/N) ";',
          'process.stdout.write("\\x1b[1mREAL MONEY\\x1b[22m · Account X\\r\\n" + question);',
          'let typed = "";',
          'process.stdin.setEncoding("utf8").on("data", (chunk) => {',
          "  typed += chunk;",
          '  if (!typed.includes("\\r")) return;',
          '  const answer = typed.slice(0, typed.indexOf("\\r"));',
          '  require("node:fs").writeFileSync(file, JSON.stringify({ answer, cli: command.includes("dist/cli.js") }));',
          '  process.exit(answer === "yes" ? 0 : 1);',
          "});",
        ].join("\n");
        writeFileSync(join(bin, "script"), fake, { mode: 0o755 });
        vi.stubEnv("PATH", `${bin}:${process.env.PATH ?? ""}`);
        try {
          const question = /Place this trade with real money\? \(y\/N\)/;
          const yes = await runCard(["trade", "buy"], { configHome: folder, answer: "yes", question });
          expect(yes).toMatchObject({ code: 0, asked: true, stdout: JSON.stringify({ answer: "yes", cli: true }) });
          expect(yes.card).toContain("REAL MONEY · Account X\nPlace this trade with real money? (y/N)");
          expect(existsSync(join(folder, "card-stdout.json"))).toBe(false);
          const no = await runCard(["trade", "buy"], { configHome: folder, answer: "no", question });
          expect(no).toMatchObject({ code: 1, asked: true, stdout: JSON.stringify({ answer: "no", cli: true }) });
          vi.stubEnv("FAKE_QUESTION", "Sell is available once your contract is worth more than your stake.");
          const never = await runCard(["trade", "sell"], {
            configHome: folder,
            answer: "no",
            question: /Sell this contract with real money\?/,
            timeoutMs: 2_000,
          });
          expect(never).toMatchObject({ code: null, asked: false, stdout: "" });
        } finally {
          vi.unstubAllEnvs();
        }
      });
    },
    20_000,
  );
});

describe("E2E stakes", () => {
  test("[E2E-026] Every trade uses the smallest stake", () => {
    expect(STAKES).toEqual({ options: "0.35", multipliers: "1" });
    const problems: string[] = [];
    let checked = 0;
    let amounts = 0;
    for (const file of signedInFiles()) {
      const source = readFileSync(join(REPO_ROOT, file), "utf8");
      amounts += source.match(/"--amount"/g)?.length ?? 0;
      for (const array of source.match(/\[[^[\]]*"--amount"[^[\]]*\]/g) ?? []) {
        checked += 1;
        const stake = /"--amount",\s*([\w.]+)/.exec(array)?.[1];
        const expected = /"MULT(?:UP|DOWN)"/.test(array) ? "STAKES.multipliers" : "STAKES.options";
        if (stake !== expected) problems.push(`${file}: ${array}`);
      }
    }
    expect(problems).toEqual([]);
    expect(checked).toBeGreaterThan(0);
    expect(checked).toBe(amounts);
    expect(titlesIn(signedInFiles()).length).toBeGreaterThan(0);
    const real = readFileSync(join(REPO_ROOT, REAL_FILE), "utf8");
    expect(real).toContain('const RUN_PARAMS = JSON.stringify({ take_profit: "5", stop_loss: STAKES.options, max_stake: STAKES.options });');
    expect(real).toContain(
      'const RESUME_RUN_PARAMS = JSON.stringify({ take_profit: "5", stop_loss: (2 * Number(STAKES.options)).toFixed(2), max_stake: STAKES.options });',
    );
    expect((2 * Number(STAKES.options)).toFixed(2)).toBe("0.70");
    const demo = readFileSync(join(REPO_ROOT, "tests/e2e/signed-in/demo.e2e.ts"), "utf8");
    expect(demo).toContain('const RUN_PARAMS = JSON.stringify({ take_profit: "5", stop_loss: "5", max_stake: STAKES.options });');
    // Every auto run, demo and real, is started with parameters that cap each buy at the smallest stake.
    for (const [file, source] of [
      ["demo.e2e.ts", demo],
      ["real.e2e.ts", real],
    ] as const) {
      const starts = source.match(/\[\s*"auto",\s*"start"[^\]]*\]/g) ?? [];
      expect(starts.length, file).toBeGreaterThan(0);
      for (const start of starts) expect(flat(start), file).toMatch(/"--params",(?:RESUME_)?RUN_PARAMS[,\]]/);
    }
  });

  test("[E2E-026] A minimum above the shared stake", () => {
    const reply =
      '{"error":{"code":"api_error","message":"Please enter a stake amount that\'s at least 0.50.","apiCode":"ContractBuyValidationError"}}';
    let message = "";
    try {
      checkStake("deriv trade buy", 1, reply);
    } catch (error) {
      expect(error).toBeInstanceOf(E2ECheckError);
      message = (error as Error).message;
    }
    expect(message).toBe("deriv trade buy: the minimum stake is accepted");
    expect(() => checkStake("deriv auto start", 1, "Minimum stake of 1.00 and maximum payout of 50000.00.")).toThrow(
      /^deriv auto start: the minimum stake is accepted$/,
    );
    expect(() => checkStake("deriv trade buy", 0, reply)).not.toThrow();
    expect(() => checkStake("deriv trade buy", 1, "Cancelled. Nothing was traded.")).not.toThrow();
    expect(() =>
      checkStake("deriv trade buy", 2, "The price 600.00 USD is above your stake limit of 500.00 USD, so nothing was traded."),
    ).not.toThrow();
  });
});

describe("E2E published package", () => {
  /** A folder laid out as an installed package: `<prefix>/lib/node_modules/@deriv-com/trading-cli/dist/cli.js`, linked from `<prefix>/bin/deriv`. */
  function installed(folder: string, version: string): { bin: string; cli: string } {
    const root = join(folder, "lib", "node_modules", "@deriv-com", "trading-cli");
    mkdirSync(join(root, "dist"), { recursive: true });
    mkdirSync(join(folder, "bin"));
    writeFileSync(join(root, "package.json"), JSON.stringify({ name: "@deriv-com/trading-cli", version }));
    writeFileSync(join(root, "dist", "cli.js"), "");
    writeFileSync(join(root, "dist", "build-env.js"), 'export const ENVIRONMENT = "production";\nexport const CLIENT_ID = "planted-client-id";\n');
    symlinkSync(join(root, "dist", "cli.js"), join(folder, "bin", "deriv"));
    return { bin: join(folder, "bin", "deriv"), cli: realpathSync(join(root, "dist", "cli.js")) };
  }

  test("[E2E-028] The suites run the installed CLI", async () => {
    await withConfigHome(async (folder) => {
      const { bin, cli } = installed(folder, "1.2.3");
      expect(cliPath({})).toBe(join(REPO_ROOT, "dist", "cli.js"));
      expect(cliPath({ E2E_CLI: "" })).toBe(join(REPO_ROOT, "dist", "cli.js"));
      expect(cliPath({ E2E_CLI: bin })).toBe(cli);
      expect(cliLabel({})).toBe("dist/cli.js");
      expect(cliLabel({ E2E_CLI: bin })).toBe("the installed deriv");
      expect(await readBuildEnv(dirname(cliPath({ E2E_CLI: bin })))).toEqual({ environment: "production", clientId: "planted-client-id" });
      const { assertBuiltFor, buildUnlessSkipped } = await import("./e2e/global-setup.js");
      const build = vi.fn();
      expect(buildUnlessSkipped({ E2E_CLI: bin }, "production", build)).toBe(false);
      expect(build).not.toHaveBeenCalled();
      expect(() => assertBuiltFor("production", true, { environment: "staging", clientId: "x" }, cliLabel({ E2E_CLI: bin }))).toThrow(
        /^the installed deriv is not built for production$/,
      );
      const env = {
        CI: "true",
        DERIV_CLI_ENV: "production",
        E2E_EMAIL: "planted-email@example.com",
        E2E_PASSWORD: "planted-password",
        E2E_USER_AGENT: "planted-agent",
        E2E_CLI: bin,
      };
      expect(
        signedInPreconditions({ platform: "linux", env, distExists: true, build: { environment: "production", clientId: "planted-client-id" } }),
      ).toEqual([]);
      expect(signedInPreconditions({ platform: "linux", env, distExists: true, build: { environment: "production", clientId: undefined } })).toEqual([
        "the installed deriv has no client ID",
      ]);
      expect(signedInPreconditions({ platform: "linux", env, distExists: true, build: { environment: "staging", clientId: "x" } })).toEqual([
        "the installed deriv is not built for production",
      ]);
      expect(signedInPreconditions({ platform: "linux", env, distExists: false })).toEqual(["the installed deriv does not exist"]);
      for (const message of signedInPreconditions({ platform: "linux", env, distExists: true, build: undefined }))
        expect(message).not.toContain(folder);
    });
    const cli = readFileSync(join(REPO_ROOT, "tests/e2e/support/cli.ts"), "utf8");
    expect(cli).toContain("export const CLI_PATH = cliPath(process.env);");
    expect(cli).toContain("export const CLI_COMMAND: readonly string[] = [process.execPath, CLI_PATH];");
    expect(cli).toContain("const [file = process.execPath, ...leading] = options.command ?? CLI_COMMAND;");
    expect(cli.match(/spawn\(file, argv, /g)).toHaveLength(2);
    expect(readFileSync(join(REPO_ROOT, "tests/e2e/support/terminal.ts"), "utf8")).toContain("shellWords([process.execPath, CLI_PATH, ...args])");
    for (const file of ["tests/e2e/global-setup.ts", "tests/e2e/signed-in/global-setup.ts"]) {
      const setup = readFileSync(join(REPO_ROOT, file), "utf8");
      expect(setup, file).toContain("readBuildEnv(CLI_DIST)");
      expect(setup, file).not.toContain('"dist"');
    }
    const signedIn = readFileSync(join(REPO_ROOT, "tests/e2e/signed-in/global-setup.ts"), "utf8");
    expect(signedIn.match(/checkInstalledPackage\(/g)).toHaveLength(1);
    expect(signedIn.indexOf("checkPackageCli(process.env);")).toBeGreaterThan(-1);
    expect(signedIn.indexOf("checkPackageCli(process.env);")).toBeLessThan(signedIn.indexOf("assertSignedInPreconditions({"));
    expect(signedIn.indexOf("assertSignedInPreconditions({")).toBeLessThan(signedIn.indexOf("await checkInstalledPackage(process.env);"));
    const publicSetup = readFileSync(join(REPO_ROOT, "tests/e2e/global-setup.ts"), "utf8");
    expect(publicSetup).not.toContain("checkInstalledPackage");
    expect(publicSetup.indexOf("checkPackageCli(process.env);")).toBeGreaterThan(-1);
    expect(publicSetup.indexOf("checkPackageCli(process.env);")).toBeLessThan(publicSetup.indexOf("buildUnlessSkipped(process.env"));
  });

  test("[E2E-028] A version mismatch", async () => {
    await withConfigHome(async (folder) => {
      const { cli } = installed(folder, "1.2.3");
      expect(await packageVersion(cli)).toBe("1.2.3");
      expect(await packageVersion(join(folder, "missing", "dist", "cli.js"))).toBeUndefined();
      const printed =
        (stdout: string, code: number | null = 0) =>
        async () => ({ code, stdout, stderr: "" });
      const good = printed("1.2.3\n");
      await expect(checkPackageVersion("1.2.3", cli, good, good)).resolves.toBeUndefined();
      const failure = async (run: Promise<void>) =>
        run.then(
          () => "passed",
          (error: Error) => (error instanceof E2ECheckError ? error.message : "unexpected error"),
        );
      expect(await failure(checkPackageVersion("1.2.4", cli, printed("1.2.4\n"), printed("1.2.4\n")))).toBe(
        "deriv --version: the installed package is package_version",
      );
      expect(await failure(checkPackageVersion("1.2.3", cli, printed("1.2.4\n"), good))).toBe(
        "deriv --version: the version printed is package_version",
      );
      expect(await failure(checkPackageVersion("1.2.3", cli, printed("", 1), good))).toBe("deriv --version: exits 0 (got 1)");
      expect(await failure(checkPackageVersion("1.2.3", cli, good, printed("", null)))).toBe("deriv --version: the installed deriv runs on its own");
      expect(await failure(checkPackageVersion("1.2.3", cli, good, printed("1.2.4\n")))).toBe(
        "deriv --version: the installed deriv prints package_version",
      );
    });
  });

  test.skipIf(process.platform === "win32")("[E2E-028] A version mismatch: the installed deriv runs on its own", async () => {
    await withConfigHome(async (folder) => {
      const bin = join(folder, "deriv");
      const plain = join(folder, "plain");
      const noShebang = join(folder, "no-shebang");
      writeFileSync(bin, '#!/bin/sh\necho "1.2.3 $*"\n', { mode: 0o755 });
      writeFileSync(plain, '#!/bin/sh\necho "1.2.3 $*"\n', { mode: 0o644 });
      writeFileSync(noShebang, 'console.log("1.2.3");\n', { mode: 0o755 });
      const result = await runBin(bin, ["--version"], folder);
      expect(result).toMatchObject({ code: 0, stdout: "1.2.3 --version\n" });
      expect((await runBin(plain, ["--version"], folder)).code).not.toBe(0);
      expect((await runBin(noShebang, ["--version"], folder)).code).not.toBe(0);
      const source = readFileSync(join(REPO_ROOT, "tests/e2e/support/package.ts"), "utf8");
      expect(source).toContain('() => runBin(bin, ["--version"], configHome),');
    });
  });

  test("[E2E-028] A version mismatch: package_version without E2E_CLI", async () => {
    const failure = async (run: Promise<void>) =>
      run.then(
        () => "passed",
        (error: Error) => (error instanceof E2ECheckError ? error.message : "unexpected error"),
      );
    for (const env of [{ E2E_PACKAGE_VERSION: "1.2.3" }, { E2E_PACKAGE_VERSION: "1.2.3", E2E_CLI: "" }]) {
      expect(await failure(checkInstalledPackage(env))).toBe("deriv --version: E2E_CLI is set for package_version");
    }
    expect(await failure(checkInstalledPackage({}))).toBe("passed");
    expect(await failure(checkInstalledPackage({ E2E_PACKAGE_VERSION: "", E2E_CLI: "" }))).toBe("passed");
    const { default: signedInSetup } = await import("./e2e/signed-in/global-setup.js");
    vi.stubEnv("E2E_PACKAGE_VERSION", "1.2.3");
    vi.stubEnv("E2E_CLI", "");
    try {
      const provide = vi.fn();
      expect(await failure(signedInSetup({ provide } as never).then(() => undefined))).toBe("deriv --version: E2E_CLI is set for package_version");
      expect(provide).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
