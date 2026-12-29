import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { ExitCode } from "../src/exit-codes.js";
import { CLI_TIMEOUT_MS, REPO_ROOT, withConfigHome } from "./e2e/support/cli.js";
import { testTitles } from "./e2e/support/scenarios.js";
import { signedInFiles } from "./support/e2e-files.js";
import { flat } from "./support/source.js";
import { E2ECheckError, parseJsonRecords } from "./e2e/support/check.js";
import {
  ACCOUNT_LIST_RETRY_MS,
  ACKNOWLEDGE_TIMEOUT_MS,
  acceptConsent,
  CONSENT_BUTTON,
  CONSENT_RETRY_MS,
  checkCredentialsFile,
  checkClosed,
  checkSignIn,
  CliExitError,
  closeLeftovers,
  CONTRACT_CLOSE_MS,
  isCallbackPage,
  leftoversBudget,
  leftoversOn,
  makeTeardown,
  PAGE_STATE_TIMEOUT_MS,
  PASSKEY_OFFER_HEADING,
  RATE_LIMIT_BACKOFF_MS,
  REAL_MONEY_ACKNOWLEDGEMENT,
  requireTokenInFolder,
  runStep,
  SELLABLE_WAIT_MS,
  SETTLE_MS,
  stepOnPage,
  SUBMIT_BUTTON,
  trySignIn,
  writeFakeXdgOpen,
  type ConsentPage,
  type ContractState,
  type Leftovers,
} from "./e2e/signed-in/preconditions.js";

describe("E2E signed-in browser sign-in", () => {
  it.skipIf(process.platform === "win32")("[E2E-008] The fake xdg-open hands over the URL", async () => {
    await withConfigHome(async (folder) => {
      const bin = join(folder, "bin");
      mkdirSync(bin);
      const urlFile = join(folder, "url");
      const script = await writeFakeXdgOpen(bin, urlFile);
      expect(script).toBe(join(bin, "xdg-open"));
      const url = "http://localhost:28743/authorize?state=x&redirect='y' \"z\" $HOME";
      // Run through PATH lookup, as the CLI does, with the fake first on PATH.
      const result = spawnSync("xdg-open", [url], {
        encoding: "utf8",
        env: { PATH: bin + ":/usr/bin:/bin" },
      });
      expect(result.status).toBe(0);
      expect(result.stdout).toBe("");
      expect(result.stderr).toBe("");
      expect(readFileSync(urlFile, "utf8")).toBe(url);
    });
  });

  it("[E2E-008] The fake xdg-open hands over the URL: the setup puts it first on PATH and uses headless Chromium", () => {
    const source = readFileSync(join(REPO_ROOT, "tests/e2e/signed-in/global-setup.ts"), "utf8");
    expect(source).toContain("writeFakeXdgOpen(bin, urlFile)");
    expect(source).toMatch(/\$\{bin\}\$\{delimiter\}\$\{process\.env\.PATH/);
    expect(source).toContain('["auth", "login"');
    expect(source).toContain("chromium.launch({ headless: true, timeout: BROWSER_LAUNCH_TIMEOUT_MS })");
  });

  it("[E2E-008] The test user agent", () => {
    const source = readFileSync(join(REPO_ROOT, "tests/e2e/signed-in/global-setup.ts"), "utf8");
    expect(source).toContain("const userAgent = process.env.E2E_USER_AGENT as string;");
    expect(source).toContain("newContext({ userAgent })");
    expect(source).not.toMatch(/export const E2E_USER_AGENT/);
    expect(source).toContain("context.newPage()");
    expect(source).not.toMatch(/browser\)?\.newPage\(/);
    expect(source.match(/context\?\.close\(\)|\(context as BrowserContext\)\.close\(\)/g)?.length).toBe(2);
    expect(source).not.toMatch(/environment\s*===?\s*"production"[^\n]*userAgent|userAgent[^\n]*environment/);
  });

  it.skipIf(!process.env.E2E_USER_AGENT)("[E2E-008] The test user agent: no file holds its value", () => {
    const value = process.env.E2E_USER_AGENT as string;
    const paths = spawnSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], { cwd: REPO_ROOT, encoding: "utf8" })
      .stdout.split("\0")
      .filter((path) => path !== "" && existsSync(join(REPO_ROOT, path)));
    expect(paths.length).toBeGreaterThan(0);
    const holding = paths.filter((path) => readFileSync(join(REPO_ROOT, path), "utf8").includes(value));
    if (holding.length > 0) throw new Error(`E2E_USER_AGENT's value is in ${holding.join(", ")}`);
  });

  it("[E2E-008] The user agent guard: an empty value fails", async () => {
    const config = pathToFileURL(join(REPO_ROOT, "vitest.user-agent.config.ts")).href;
    try {
      for (const empty of ["", undefined]) {
        vi.stubEnv("E2E_USER_AGENT", empty);
        vi.resetModules();
        await expect(import(config)).rejects.toThrow("E2E_USER_AGENT is empty, so the user agent guard can't run.");
      }
      vi.stubEnv("E2E_USER_AGENT", "planted-agent/0.0");
      vi.resetModules();
      const loaded = (await import(config)) as { default: { test?: { include?: string[] } } };
      expect(loaded.default.test?.include).toEqual(["tests/e2e-guards.test.ts"]);
    } finally {
      vi.unstubAllEnvs();
      vi.resetModules();
    }
  });

  it("[E2E-028] Who checks the installed version", () => {
    const publicSetup = readFileSync(join(REPO_ROOT, "tests/e2e/global-setup.ts"), "utf8");
    const signedInSetup = readFileSync(join(REPO_ROOT, "tests/e2e/signed-in/global-setup.ts"), "utf8");
    const calls = (source: string) => [...new Set(source.match(/\b(?:checkPackageCli|checkInstalledPackage)(?=\()/g) ?? [])].sort();
    expect(calls(publicSetup)).toEqual(["checkPackageCli"]);
    expect(calls(signedInSetup)).toEqual(["checkInstalledPackage", "checkPackageCli"]);
  });

  it("[E2E-008] Sign-in fails: the setup clears Error.prepareStackTrace before the browser steps and restores it in teardown", async () => {
    const source = readFileSync(join(REPO_ROOT, "tests/e2e/signed-in/global-setup.ts"), "utf8");
    const body = source.slice(source.indexOf("export default async function setup"));
    const cleared = body.indexOf("Error.prepareStackTrace = undefined;");
    expect(body.indexOf("const prepareStackTrace = Error.prepareStackTrace;")).toBeGreaterThan(-1);
    expect(body.indexOf("const prepareStackTrace = Error.prepareStackTrace;")).toBeLessThan(cleared);
    expect(cleared).toBeLessThan(body.indexOf("assertSignedInPreconditions("));
    expect(cleared).toBeLessThan(body.indexOf("chromium.launch("));
    expect(body).toMatch(
      /const teardown = async \(\) => \{\s*try \{\s*await logout\(\);\s*\} finally \{\s*Error\.prepareStackTrace = prepareStackTrace;\s*\}/,
    );
    expect(body).toContain("return teardown;");
    expect(body.indexOf("try {")).toBeLessThan(body.indexOf("assertSignedInPreconditions("));
    expect(body).toMatch(/\} catch \(setupError\) \{[\s\S]*Error\.prepareStackTrace = prepareStackTrace;\s*throw setupError;/);

    const { default: setup } = await import("./e2e/signed-in/global-setup.js");
    const saved = Error.prepareStackTrace;
    const planted = () => "planted";
    Error.prepareStackTrace = planted;
    vi.stubEnv("CI", "false");
    try {
      // A failed precondition restores the hook before the setup rejects.
      await expect(setup({ provide: vi.fn() } as never)).rejects.toThrow(/CI is not true/);
      expect(Error.prepareStackTrace).toBe(planted);
    } finally {
      Error.prepareStackTrace = saved;
      vi.unstubAllEnvs();
    }
  });

  it("[E2E-008] Each sign-in step has its own name", () => {
    const setup = readFileSync(join(REPO_ROOT, "tests/e2e/signed-in/global-setup.ts"), "utf8");
    const preconditions = readFileSync(join(REPO_ROOT, "tests/e2e/signed-in/preconditions.ts"), "utf8");
    const names = [...setup.matchAll(/runStep\(\s*"([^"]+)"/g), ...preconditions.matchAll(/new SignInStepError\("([^"]+)"/g)].map(
      (match) => match[1],
    );
    expect(names).toEqual([
      "open sign-in page",
      "fill email",
      "submit email",
      "fill password",
      "submit password",
      "consent",
      "fake xdg-open",
      "sign-in URL",
      "launch browser",
      "open browser page",
      "callback",
      "close browser",
      "token check",
      "passkey offer",
    ]);
    expect(new Set(names).size).toBe(names.length);
    expect(setup.match(/runStep\(/g)).toHaveLength(names.length - 2);
  });

  it("[E2E-015] The setup hands the sign-in result to the tests", () => {
    const setup = readFileSync(join(REPO_ROOT, "tests/e2e/signed-in/global-setup.ts"), "utf8");
    const body = setup.slice(setup.indexOf("export default async function setup"));
    const provided = body.indexOf('project.provide("signInFailure", signInFailure)');
    expect(provided).toBeGreaterThan(-1);
    expect(body.indexOf("const signInFailure = await trySignIn(")).toBeGreaterThan(-1);
    for (const name of ["configHome", "environment", "loginExit"]) {
      const at = body.indexOf('project.provide("' + name + '"');
      expect(at, name).toBeGreaterThan(-1);
      expect(at, name).toBeLessThan(body.indexOf("return teardown;"));
    }
    expect(provided).toBeLessThan(body.indexOf("return teardown;"));
    // The preconditions are the only check that still fails the setup.
    expect(body.indexOf("assertSignedInPreconditions(")).toBeLessThan(body.indexOf("trySignIn("));
    expect(body).not.toContain("throw error");
    const demo = readFileSync(join(REPO_ROOT, "tests/e2e/signed-in/demo.e2e.ts"), "utf8");
    const titles = signedInFiles().flatMap((file) => testTitles(readFileSync(join(REPO_ROOT, file), "utf8")));
    expect(testTitles(demo)[0]).toBe("[AUTH-002] Successful browser sign-in");
    expect(titles[0]).toBe("[AUTH-002] Successful browser sign-in");
    expect(titles.at(-1)).toBe("[AUTH-011] Logout then status");
    expect(demo).toContain('inject("loginExit")');
    expect(demo).toContain('inject("signInFailure")');
    expect(demo).toContain("checkSignIn(signInFailure)");
    expect(demo).toContain("checkCredentialsFile(configHome)");
  });

  it("[E2E-015] The setup hands the sign-in result to the tests: every other test is skipped when sign-in failed", () => {
    const blocks = signedInFiles().flatMap((file) =>
      readFileSync(join(REPO_ROOT, file), "utf8")
        .split(/^describe/m)
        .slice(1),
    );
    expect(blocks.length).toBeGreaterThan(3);
    const [first, ...rest] = blocks;
    expect(testTitles(first ?? "")).toEqual(["[AUTH-002] Successful browser sign-in"]);
    for (const block of rest) expect(block.startsWith(".skipIf(signInFailure !== null")).toBe(true);
    expect(rest.flatMap((block) => testTitles(block))).toContain("[AUTH-011] Logout then status");
  });

  it("[E2E-015] The setup hands the sign-in result to the tests: a failed step is reported by name", async () => {
    const leak = "https://auth.example/authorize?login_hint=planted-email@example.com planted-password-31c";
    const onFailure = vi.fn(async () => undefined);
    await expect(trySignIn(() => runStep("callback", () => Promise.reject(new Error(leak))), onFailure)).resolves.toBe("callback");
    expect(onFailure).toHaveBeenCalledTimes(1);
    // A failed token check is reported as its own step.
    await withConfigHome(async (folder) => {
      const failure = await trySignIn(
        () => requireTokenInFolder(folder, async () => 0),
        async () => undefined,
      );
      expect(failure).toBe("token check");
    });
    // Any other error is the sign-in as a whole, its message dropped.
    await expect(
      trySignIn(
        () => Promise.reject(new Error(leak)),
        async () => undefined,
      ),
    ).resolves.toBe("sign-in");
    // A failing clean-up still resolves the step's name.
    const failing = vi.fn(async () => {
      throw new Error(leak);
    });
    await expect(trySignIn(() => runStep("consent", () => Promise.reject(new Error(leak))), failing)).resolves.toBe("consent");
    // Success resolves null and runs no clean-up.
    const unused = vi.fn(async () => undefined);
    await expect(trySignIn(async () => undefined, unused)).resolves.toBeNull();
    expect(unused).not.toHaveBeenCalled();
  });

  it("[E2E-015] A failed sign-in is one named failure", () => {
    expect(() => checkSignIn(null)).not.toThrow();
    let caught: unknown;
    try {
      checkSignIn("callback");
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(E2ECheckError);
    expect((caught as Error).message).toBe("deriv auth login: the callback step passes");
  });

  it("[E2E-008] [E2E-015] The callback page is http://127.0.0.1:<port>/deriv-trading-cli/callback only", () => {
    expect(isCallbackPage("http://127.0.0.1:54321/deriv-trading-cli/callback?code=planted&state=planted")).toBe(true);
    expect(isCallbackPage("http://127.0.0.1:1/deriv-trading-cli/callback")).toBe(true);
    for (const url of [
      "http://localhost:28743/deriv-trading-cli/callback",
      "http://127.0.0.1/callback",
      "http://127.0.0.1:54321/callback",
      "http://127.0.0.1/deriv-trading-cli/callback",
      "http://127.0.0.1:54321/other",
      "https://127.0.0.1:54321/deriv-trading-cli/callback",
      "http://[::1]:54321/deriv-trading-cli/callback",
      "not a url",
    ]) {
      expect(isCallbackPage(url), url).toBe(false);
    }
  });

  it("[E2E-015] A failed browser step names the page", async () => {
    const login = "https://staging-home.deriv.com/dashboard/login";
    expect(stepOnPage("fill email", { url: login, title: "Log in | Deriv" })).toBe("fill email on sign-in page");
    expect(
      stepOnPage("open sign-in page", { url: "https://staging-auth.deriv.com/oauth2/auth?client_id=planted", title: "Access Denied | WAF Block" }),
    ).toBe("open sign-in page on bot-protection block");
    expect(stepOnPage("submit password", { url: "https://staging-partners.deriv.com/signin/password", title: "Log in | Deriv" })).toBe(
      "submit password on password page",
    );
    expect(stepOnPage("consent", { url: "https://staging-home.deriv.com/oauth2/consent?consent_challenge=planted", title: "Deriv" })).toBe(
      "consent on consent page",
    );
    expect(stepOnPage("consent", { url: "http://127.0.0.1:54321/deriv-trading-cli/callback?code=planted&state=planted", title: "Deriv CLI" })).toBe(
      "consent on callback page",
    );
    expect(stepOnPage("consent", { url: "http://localhost:28743/callback?code=planted&state=planted", title: "Deriv CLI" })).toBe("consent");
    // Any other page is reported by the step's name alone, never its path, title or a number on it.
    expect(stepOnPage("consent", { url: "https://staging-home.deriv.com/dashboard/42/7", title: "Balance 10,000.00 USD | CR42" })).toBe("consent");
    expect(
      stepOnPage("fill email", { url: "https://staging-home.deriv.com/u/planted%40example.com", title: "Welcome planted-email@example.com" }),
    ).toBe("fill email");
    for (const page of [
      { url: `${login}/42?state=planted-state&code=planted-code#access_token=planted-fragment`, title: "Log in | Deriv 9,876.54 USD" },
      { url: "https://staging-home.deriv.com/accounts/90012345/consent", title: "Account CR1234567 balance 12.30" },
    ]) {
      const named = stepOnPage("consent", page);
      for (const secret of ["?", "#", "planted", "42", "9,876.54", "90012345", "CR1234567", "12.30", "staging-home", "Deriv"])
        expect(named, page.url).not.toContain(secret);
    }
    // No page, or one that isn't a web page, leaves the step's name alone.
    expect(stepOnPage("fill email")).toBe("fill email");
    expect(stepOnPage("fill email", { url: "about:blank", title: "" })).toBe("fill email");

    const leak = "planted-email@example.com planted-password-31c";
    const page = async () => ({ url: `${login}?login_hint=planted-email@example.com`, title: "Log in | Deriv" });
    const failure = await trySignIn(
      () => runStep("fill email", () => Promise.reject(new Error(leak)), page),
      async () => undefined,
    );
    expect(failure).toBe("fill email on sign-in page");
    expect(() => checkSignIn(failure)).toThrow("deriv auth login: the fill email on sign-in page step passes");
    // A page that can't be read reports the step's name only.
    const unreadable = async () => Promise.reject(new Error(leak));
    await expect(
      trySignIn(
        () => runStep("fill email", () => Promise.reject(new Error(leak)), unreadable),
        async () => undefined,
      ),
    ).resolves.toBe("fill email");

    const setup = readFileSync(join(REPO_ROOT, "tests/e2e/signed-in/global-setup.ts"), "utf8");
    const signIn = setup.slice(setup.indexOf("async function signIn"));
    const steps = signIn.slice(0, signIn.indexOf("\n}")).split("runStep(").slice(1);
    expect(steps.map((step) => /^\s*"([^"]+)"/.exec(step)?.[1])).toEqual([
      "open sign-in page",
      "fill email",
      "submit email",
      "fill password",
      "submit password",
      "consent",
    ]);
    for (const step of steps) expect(step, step).toMatch(/,\s*onPage,?\s*\);/);
    expect(setup).toContain("const onPage = pageState(page);");
    expect(setup).toContain("({ url: page.url(), title: await page.title() })");
  });

  it("[E2E-008] The submit button", () => {
    for (const name of ["Continue", "Log in", "Login", "Sign in", "Next", "Submit", " Log in "]) expect(SUBMIT_BUTTON.test(name), name).toBe(true);
    for (const name of [
      "Continue with Google",
      "Continue with Facebook",
      "Continue with Apple",
      "Continue with a passkey",
      "Log in with Google",
      "Log in with Facebook",
      "Log in with Apple",
      "Social Sandbox (Test)",
      "Show",
      "Email me a code",
      "Forgot password?",
      "Accept all",
      "Reject all",
    ]) {
      expect(SUBMIT_BUTTON.test(name), name).toBe(false);
    }
    const setup = readFileSync(join(REPO_ROOT, "tests/e2e/signed-in/global-setup.ts"), "utf8");
    const submit = setup.slice(setup.indexOf("async function submit"));
    const body = submit.slice(0, submit.indexOf("\n}"));
    expect(body).toContain('getByRole("button", { name: SUBMIT_BUTTON })');
    expect(body).toContain('page.locator("button[type=submit], input[type=submit]").first().click()');
  });

  it("[E2E-008] The cookie banner", () => {
    for (const name of ["Allow", "Authorize", "Authorise", "Grant access", "Continue", "Accept"]) expect(CONSENT_BUTTON.test(name), name).toBe(true);
    for (const name of [
      "Accept all",
      "Reject all",
      "accept all",
      " Reject all ",
      "Manage cookies",
      "Accept cookies",
      "Accept all cookies",
      "Cookie settings",
      "Log in",
      "Continue with Google",
      "Continue with Facebook",
      "Continue with Apple",
      "Continue with a passkey",
      "Email me a code",
      "Forgot password?",
      "Allow all cookies",
    ]) {
      expect(CONSENT_BUTTON.test(name), name).toBe(false);
    }
    const setup = readFileSync(join(REPO_ROOT, "tests/e2e/signed-in/global-setup.ts"), "utf8");
    expect(setup).toContain('getByRole("button", { name: "Reject all", exact: true })');
    expect(setup).toContain('getByRole("button", { name: CONSENT_BUTTON })');
    const fillEmail = setup.slice(setup.search(/runStep\(\s*"fill email"/));
    const step = fillEmail.slice(0, fillEmail.search(/onPage,?\s*\)/));
    expect(step.indexOf("rejectCookies(page)")).toBeGreaterThan(-1);
    expect(step.indexOf("rejectCookies(page)")).toBeLessThan(step.indexOf(".fill(email)"));
    const reject = setup.slice(setup.indexOf("async function rejectCookies"));
    expect(reject.slice(0, reject.indexOf("\n}"))).toMatch(/isVisible\(\)\.catch\(\(\) => false\)[\s\S]*click\(\)\.catch\(\(\) => undefined\)/);
  });

  it("[E2E-008] The official staging app's consent page", () => {
    for (const name of ["Allow access", " Allow access ", "allow access"]) expect(CONSENT_BUTTON.test(name), name).toBe(true);
    for (const name of ["Deny access", "Deny", "Allow all access"]) expect(CONSENT_BUTTON.test(name), name).toBe(false);
  });

  it("[E2E-008] A slow sign-in page", () => {
    const setup = readFileSync(join(REPO_ROOT, "tests/e2e/signed-in/global-setup.ts"), "utf8");
    expect(readFileSync(join(REPO_ROOT, "tests/e2e/signed-in/preconditions.ts"), "utf8")).toContain("export const FIELD_TIMEOUT_MS = 30_000;");
    expect(setup).toMatch(/^ {2}FIELD_TIMEOUT_MS,$/m);
    const field = setup.slice(setup.indexOf("async function field"));
    const body = field.slice(0, field.indexOf("\n}"));
    expect(body).toContain("page.locator(selector).or(page.getByLabel(label)).filter({ visible: true }).first()");
    expect(body).toContain('waitFor({ state: "visible", timeout: FIELD_TIMEOUT_MS })');
    expect(body).not.toContain("isVisible");
    expect(setup).toContain('field(page, "input[type=email]", /e-?mail/i)');
  });

  it("[E2E-008] Sign-in fails", async () => {
    const email = "planted-email@example.com";
    const password = "planted-password-31c";
    const url = "https://auth.example/authorize?login_hint=" + email;
    const pageText = "planted page text: wrong password " + password;
    for (const leak of [url, pageText]) {
      let caught: unknown;
      try {
        await runStep("callback", () => Promise.reject(new Error(leak)));
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(Error);
      const message = (caught as Error).message;
      expect(message).toBe("E2E sign-in: callback failed");
      for (const secret of [url, email, password, "planted", "https://"]) expect(message).not.toContain(secret);
      expect((caught as Error).cause).toBeUndefined();
    }
    // A step that does not finish in time is reported by its name as well.
    await expect(
      runStep("sign-in URL", () => new Promise((_, reject) => setTimeout(() => reject(new Error("timed out at " + url)), 5))),
    ).rejects.toThrow(/^E2E sign-in: sign-in URL failed$/);
    await expect(runStep("consent", async () => 7)).resolves.toBe(7);
    // A page that never answers reports the step's name alone after 5 seconds.
    expect(PAGE_STATE_TIMEOUT_MS).toBe(5_000);
    vi.useFakeTimers();
    try {
      const hung = () => new Promise<never>(() => undefined);
      const failed = runStep("fill email", () => Promise.reject(new Error(url)), hung).catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(PAGE_STATE_TIMEOUT_MS);
      const error = await failed;
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toBe("E2E sign-in: fill email failed");
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

/** A consent page that shows neither the offer nor the consent button and never reaches the callback; override what a test needs. */
function consentPage(overrides: Partial<ConsentPage> = {}): ConsentPage {
  return {
    url: () => "https://staging-home.deriv.com/oauth2/consent",
    consentVisible: async () => false,
    signInFieldVisible: async () => false,
    offerVisible: async () => false,
    clickNotNow: async () => undefined,
    acknowledge: async () => undefined,
    clickConsent: async () => undefined,
    callbackReached: () => false,
    ...overrides,
  };
}

describe("E2E signed-in consent", () => {
  const LIMIT = { timeoutMs: 40, intervalMs: 5, retryAfterMs: 10 };

  it("[E2E-008] No consent button or callback page", async () => {
    const click = vi.fn(async () => undefined);
    const page = consentPage({ clickConsent: click });
    await expect(runStep("consent", () => acceptConsent(page, LIMIT))).rejects.toThrow(/^E2E sign-in: consent failed$/);
    await expect(
      trySignIn(
        () => runStep("consent", () => acceptConsent(page, LIMIT)),
        async () => undefined,
      ),
    ).resolves.toBe("consent");
    expect(click).not.toHaveBeenCalled();
  });

  it("[E2E-008] Sign-in fails: the consent button or the callback page ends the wait", async () => {
    let reached = false;
    let polls = 0;
    const click = vi.fn(async () => {
      reached = true;
    });
    const consent = consentPage({ consentVisible: async () => (polls += 1) >= 3, clickConsent: click, callbackReached: () => reached });
    await expect(acceptConsent(consent, LIMIT)).resolves.toBeUndefined();
    expect(click).toHaveBeenCalledTimes(1);
    const callback = consentPage({ clickConsent: click, callbackReached: () => true });
    await expect(acceptConsent(callback, LIMIT)).resolves.toBeUndefined();
    expect(click).toHaveBeenCalledTimes(1);
    const source = readFileSync(join(REPO_ROOT, "tests/e2e/signed-in/global-setup.ts"), "utf8");
    expect(flat(source)).toContain(flat('runStep("consent", () =>'));
    expect(source).toContain("acceptConsent(");
    expect(source).toContain("offerVisible: () => offer.isVisible(),");
    expect(source).toContain("clickNotNow: () => notNow.click(),");
    expect(source).not.toContain('runStep("passkey offer"');
  });

  it("[E2E-008] Sign-in fails: a consent click that throws as the page reaches the callback", async () => {
    // The click throws while the consent POST navigates and the button goes; the callback comes a few polls later and consent is clicked once.
    let polls = 0;
    let clicked = false;
    const click = vi.fn(async () => {
      clicked = true;
      throw new Error("page navigated");
    });
    const page = consentPage({ consentVisible: async () => !clicked, clickConsent: click, callbackReached: () => clicked && (polls += 1) >= 3 });
    await expect(acceptConsent(page, LIMIT)).resolves.toBeUndefined();
    expect(click).toHaveBeenCalledTimes(1);
    // A click that resolves is not repeated on the same URL within the retry wait.
    const once = vi.fn(async () => undefined);
    await expect(
      acceptConsent(consentPage({ consentVisible: async () => true, clickConsent: once }), { ...LIMIT, retryAfterMs: 1_000 }),
    ).rejects.toThrow();
    expect(once).toHaveBeenCalledTimes(1);
    // On a new URL that shows the button again, consent is clicked again.
    let url = "https://staging-home.deriv.com/oauth2/consent";
    let clicks = 0;
    const moved = consentPage({
      url: () => url,
      consentVisible: async () => true,
      clickConsent: async () => {
        clicks += 1;
        if (clicks === 1) {
          url = "https://staging-home.deriv.com/oauth2/consent/retry";
          throw new Error("detached");
        }
      },
      callbackReached: () => clicks === 2,
    });
    await expect(acceptConsent(moved, LIMIT)).resolves.toBeUndefined();
    expect(clicks).toBe(2);
  });

  it("[E2E-008] The consent page: a sign-in page's Continue is never clicked as consent", async () => {
    const click = vi.fn(async () => undefined);
    const login = consentPage({ consentVisible: async () => true, signInFieldVisible: async () => true, clickConsent: click });
    await expect(runStep("consent", () => acceptConsent(login, LIMIT))).rejects.toThrow(/^E2E sign-in: consent failed$/);
    expect(click).not.toHaveBeenCalled();
    // A field check that throws counts as a field showing.
    const unknown = consentPage({
      consentVisible: async () => true,
      signInFieldVisible: async () => Promise.reject(new Error("detached")),
      clickConsent: click,
    });
    await expect(acceptConsent(unknown, LIMIT)).rejects.toThrow();
    expect(click).not.toHaveBeenCalled();
    // The login page's fields go after a few polls: consent is clicked once they have gone.
    let polls = 0;
    let reached = false;
    const calls: string[] = [];
    const leaving = consentPage({
      consentVisible: async () => true,
      signInFieldVisible: async () => (polls += 1) < 3,
      clickConsent: async () => {
        calls.push(`consent after ${polls} polls`);
        reached = true;
      },
      callbackReached: () => reached,
    });
    await expect(acceptConsent(leaving, LIMIT)).resolves.toBeUndefined();
    // The field check runs once more after the tick, before the click.
    expect(calls).toEqual(["consent after 4 polls"]);
    const source = readFileSync(join(REPO_ROOT, "tests/e2e/signed-in/global-setup.ts"), "utf8");
    const field = source.slice(source.indexOf("const signInField = "), source.search(/await runStep\(\s*"consent"/));
    expect(field).toContain('.locator("input[type=password], input[type=email]")');
    expect(field).toContain('.or(page.locator("input").and(page.getByLabel(/e-?mail|password/i)))');
    expect(field).toContain(".filter({ visible: true })");
    expect(field).not.toMatch(/\.or\(page\.getByLabel\(/);
    expect(source).toContain("signInFieldVisible: () => signInField.isVisible(),");
  });

  it("[E2E-008] A consent click that fails", async () => {
    // A click that throws is tried again once the retry wait has passed.
    let tries = 0;
    let reached = false;
    const flaky = consentPage({
      consentVisible: async () => true,
      clickConsent: async () => {
        tries += 1;
        if (tries === 1) throw new Error("element detached");
        reached = true;
      },
      callbackReached: () => reached,
    });
    await expect(acceptConsent(flaky, LIMIT)).resolves.toBeUndefined();
    expect(tries).toBe(2);
    // A click that resolves but changes nothing is tried once more after the retry wait, and no more on that URL.
    const idle = vi.fn(async () => undefined);
    await expect(acceptConsent(consentPage({ consentVisible: async () => true, clickConsent: idle }), LIMIT)).rejects.toThrow(
      /^neither the consent button nor the callback page came$/,
    );
    expect(idle).toHaveBeenCalledTimes(2);
    // Clicks that keep throwing: the error says the consent click failed, and runStep logs only the step's name.
    const leak = "planted-email@example.com planted-password-31c";
    const stuck = vi.fn(async () => Promise.reject(new Error(leak)));
    await expect(acceptConsent(consentPage({ consentVisible: async () => true, clickConsent: stuck }), LIMIT)).rejects.toThrow(
      /^the consent click failed$/,
    );
    expect(stuck).toHaveBeenCalledTimes(2);
    await expect(
      runStep("consent", () => acceptConsent(consentPage({ consentVisible: async () => true, clickConsent: stuck }), LIMIT)),
    ).rejects.toThrow(/^E2E sign-in: consent failed$/);
    expect(CONSENT_RETRY_MS).toBe(5_000);
  });

  it("[E2E-008] A consent click that fails: a click that throws waits as long as one that resolves", async () => {
    // The first click throws while its consent POST is still navigating: no second click within the retry wait.
    const thrown = vi.fn(async () => Promise.reject(new Error("navigating")));
    await expect(
      acceptConsent(consentPage({ consentVisible: async () => true, clickConsent: thrown }), { ...LIMIT, retryAfterMs: 1_000 }),
    ).rejects.toThrow(/^the consent click failed$/);
    expect(thrown).toHaveBeenCalledTimes(1);
    // The click is recorded before it is awaited, so a poll during a slow click doesn't click again.
    const times: number[] = [];
    const slow = vi.fn(async () => {
      times.push(Date.now());
      await new Promise((resolve) => setTimeout(resolve, 15));
      throw new Error("navigating");
    });
    await expect(
      acceptConsent(consentPage({ consentVisible: async () => true, clickConsent: slow }), { timeoutMs: 80, intervalMs: 5, retryAfterMs: 30 }),
    ).rejects.toThrow();
    expect(slow).toHaveBeenCalledTimes(2);
    expect((times[1] ?? 0) - (times[0] ?? 0)).toBeGreaterThanOrEqual(25);
    const source = readFileSync(join(REPO_ROOT, "tests/e2e/signed-in/preconditions.ts"), "utf8");
    const poll = source.slice(source.indexOf("export async function acceptConsent"));
    expect(poll.indexOf("clickedAt = Date.now();")).toBeLessThan(poll.indexOf("page.clickConsent()"));
  });

  it("[E2E-008] The passkey offer: consent never clicks while the offer shows", async () => {
    const click = vi.fn(async () => undefined);
    const notNow = vi.fn(async () => undefined);
    const page = consentPage({ consentVisible: async () => true, offerVisible: async () => true, clickNotNow: notNow, clickConsent: click });
    await expect(acceptConsent(page, LIMIT)).rejects.toThrow();
    expect(click).not.toHaveBeenCalled();
    expect(notNow).toHaveBeenCalled();
    let polls = 0;
    let reached = false;
    const leaving = consentPage({
      consentVisible: async () => true,
      offerVisible: async () => (polls += 1) < 3,
      clickConsent: async () => {
        click();
        reached = true;
      },
      callbackReached: () => reached,
    });
    await expect(acceptConsent(leaving, LIMIT)).resolves.toBeUndefined();
    expect(click).toHaveBeenCalledTimes(1);
  });

  it("[E2E-037] The real-money acknowledgement", async () => {
    // `Allow access` stays disabled until the box is ticked, so a click before the tick throws.
    let ticked = false;
    let reached = false;
    const calls: string[] = [];
    const page = consentPage({
      consentVisible: async () => true,
      acknowledge: async () => {
        calls.push("tick");
        ticked = true;
      },
      clickConsent: async () => {
        calls.push(ticked ? "click lands" : "click on disabled");
        if (!ticked) throw new Error("element is not enabled");
        reached = true;
      },
      callbackReached: () => reached,
    });
    await expect(acceptConsent(page, LIMIT)).resolves.toBeUndefined();
    expect(calls).toEqual(["tick", "click lands"]);
    // A tick that throws is ignored: the click still runs and decides the result.
    let landed = false;
    const click = vi.fn(async () => {
      landed = true;
    });
    const refused = consentPage({
      consentVisible: async () => true,
      acknowledge: async () => Promise.reject(new Error("planted-email@example.com")),
      clickConsent: click,
      callbackReached: () => landed,
    });
    await expect(acceptConsent(refused, LIMIT)).resolves.toBeUndefined();
    expect(click).toHaveBeenCalledTimes(1);
  });

  it("[E2E-037] The real-money acknowledgement: a tick that never ends leaves time for the click", async () => {
    let reached = false;
    const click = vi.fn(async () => {
      reached = true;
    });
    const page = consentPage({
      consentVisible: async () => true,
      acknowledge: () => new Promise<void>(() => undefined),
      clickConsent: click,
      callbackReached: () => reached,
    });
    await expect(acceptConsent(page, { timeoutMs: 400, intervalMs: 5 })).resolves.toBeUndefined();
    expect(click).toHaveBeenCalledTimes(1);
    // A callback that comes during the tick ends the step without a click on the gone consent button.
    let arrived = false;
    const late = vi.fn(async () => undefined);
    const arriving = consentPage({
      consentVisible: async () => true,
      acknowledge: async () => {
        arrived = true;
      },
      clickConsent: late,
      callbackReached: () => arrived,
    });
    await expect(acceptConsent(arriving, LIMIT)).resolves.toBeUndefined();
    expect(late).not.toHaveBeenCalled();
  });

  it("[E2E-037] The real-money acknowledgement: a slow tick doesn't shorten the retry delay", async () => {
    // The first tick is slow and the first click leaves the button showing; the retry delay counts from the click.
    let ticks = 0;
    const times: number[] = [];
    const page = consentPage({
      consentVisible: async () => true,
      acknowledge: async () => {
        ticks += 1;
        if (ticks === 1) await new Promise((resolve) => setTimeout(resolve, 300));
      },
      clickConsent: async () => {
        times.push(Date.now());
      },
    });
    await expect(acceptConsent(page, { timeoutMs: 1_500, intervalMs: 5, retryAfterMs: 200 })).rejects.toThrow();
    expect(times).toHaveLength(2);
    expect((times[1] ?? 0) - (times[0] ?? 0)).toBeGreaterThanOrEqual(190);
  });

  it("[E2E-037] The real-money acknowledgement: the tick's own time limit", async () => {
    // Measured when the hook runs, so a scheduling pause before the call can't move it.
    let limit = 0;
    let reached = false;
    const page = consentPage({
      consentVisible: async () => true,
      acknowledge: async (until) => {
        limit = until - Date.now();
      },
      clickConsent: async () => {
        reached = true;
      },
      callbackReached: () => reached,
    });
    await expect(acceptConsent(page, { timeoutMs: 400, intervalMs: 5 })).resolves.toBeUndefined();
    expect(limit).toBeGreaterThan(0);
    expect(limit).toBeLessThanOrEqual(200);
    expect(ACKNOWLEDGE_TIMEOUT_MS).toBe(5_000);
  });

  it("[E2E-037] The real-money acknowledgement: the last poll after the tick", async () => {
    // One poll only: the interval is longer than the time limit, so nothing polls again after these checks.
    const ONE_POLL = { timeoutMs: 60, intervalMs: 100 };
    // The passkey offer shows up during the tick: the step fails as `passkey offer`, not as `consent`.
    let offered = false;
    const offer = consentPage({
      consentVisible: async () => true,
      offerVisible: async () => offered,
      acknowledge: async () => {
        offered = true;
      },
    });
    await expect(acceptConsent(offer, ONE_POLL)).rejects.toThrow("E2E sign-in: passkey offer failed");
    // The callback comes while the page is checked again after the tick: it counts, and nothing is clicked.
    let checks = 0;
    let arrived = false;
    const click = vi.fn(async () => undefined);
    const arriving = consentPage({
      consentVisible: async () => {
        checks += 1;
        if (checks === 1) return true;
        arrived = true;
        return false;
      },
      clickConsent: click,
      callbackReached: () => arrived,
    });
    await expect(acceptConsent(arriving, ONE_POLL)).resolves.toBeUndefined();
    expect(click).not.toHaveBeenCalled();
  });

  it("[E2E-037] The real-money acknowledgement: the page is checked again after the tick", async () => {
    // A redirect to the passkey offer during the tick: its `Continue` is never clicked as consent.
    let redirected = false;
    const click = vi.fn(async () => undefined);
    const offer = consentPage({
      consentVisible: async () => true,
      offerVisible: async () => redirected,
      acknowledge: async () => {
        redirected = true;
      },
      clickConsent: click,
    });
    await expect(acceptConsent(offer, LIMIT)).rejects.toThrow();
    expect(click).not.toHaveBeenCalled();
    // A callback first seen after the deadline doesn't count.
    const realNow = Date.now.bind(Date);
    let skew = 0;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => realNow() + skew);
    try {
      let arrived = false;
      const late = vi.fn(async () => undefined);
      const stalled = consentPage({
        consentVisible: async () => true,
        acknowledge: async () => {
          skew = 10_000;
          arrived = true;
        },
        clickConsent: late,
        callbackReached: () => arrived,
      });
      await expect(acceptConsent(stalled, LIMIT)).rejects.toThrow();
      expect(late).not.toHaveBeenCalled();
    } finally {
      clock.mockRestore();
    }
  });

  it("[E2E-037] No real-money acknowledgement", async () => {
    let reached = false;
    const acknowledge = vi.fn(async () => undefined);
    const click = vi.fn(async () => {
      reached = true;
    });
    const page = consentPage({ consentVisible: async () => true, acknowledge, clickConsent: click, callbackReached: () => reached });
    await expect(acceptConsent(page, LIMIT)).resolves.toBeUndefined();
    expect(click).toHaveBeenCalledTimes(1);
    expect(acknowledge).toHaveBeenCalledTimes(1);
  });

  it("[E2E-037] Only the acknowledgement checkbox is ticked", () => {
    for (const text of ["I understand this app can trade with my real money.", "I UNDERSTAND THIS APP CAN TRADE WITH MY REAL MONEY."])
      expect(REAL_MONEY_ACKNOWLEDGEMENT.test(text), text).toBe(true);
    for (const text of ["Remember me", "Accept all cookies", "Allow all cookies", "Allow access", "Allow Deriv Trading CLI to trade for you?"])
      expect(REAL_MONEY_ACKNOWLEDGEMENT.test(text), text).toBe(false);
    const source = readFileSync(join(REPO_ROOT, "tests/e2e/signed-in/global-setup.ts"), "utf8");
    const locator = source.slice(source.indexOf("const acknowledgement = "), source.indexOf("const signInField = ")).replace(/\s+/g, "");
    // Only a checkbox whose own label holds the text: never a search up the page that can reach another checkbox.
    expect(locator).toContain(`=page.getByLabel(REAL_MONEY_ACKNOWLEDGEMENT).and(page.locator("input[type=checkbox]")).filter({visible:true});`);
    expect(locator).not.toContain("xpath=");
    expect(locator).not.toContain("getByText(");
    expect(source).not.toContain('getByRole("checkbox"');
    expect(source.match(/\.check\(/g) ?? []).toHaveLength(1);
    const hook = flat(source.slice(source.indexOf("acknowledge: async (until) =>"), source.indexOf("clickConsent: () =>")));
    expect(hook).toContain(flat("if ((await acknowledgement.count()) !== 1) return;"));
    expect(hook.indexOf("acknowledgement.count()")).toBeLessThan(hook.indexOf("acknowledgement.check("));
    expect(hook).toContain(flat("acknowledgement.isChecked({ timeout: left() })"));
    expect(hook).toContain(flat("if (Date.now() >= until) return;"));
    expect(hook).toContain(flat("acknowledgement.check({ timeout: left() })"));
    expect(hook).toContain(flat("Math.max(1, until - Date.now())"));
  });
});

describe("E2E signed-in passkey offer", () => {
  const LIMIT = { timeoutMs: 40, intervalMs: 5 };

  it("[E2E-008] The passkey offer", async () => {
    // The offer appears after a redirect: `Not now` is clicked, then consent once the offer has gone.
    let url = "https://staging-auth.deriv.com/login";
    let polls = 0;
    let offerClosed = false;
    let reached = false;
    const calls: string[] = [];
    const redirected = consentPage({
      url: () => url,
      offerVisible: async () => {
        polls += 1;
        if (polls === 3) url = "https://staging-partners.deriv.com/passkey";
        return polls >= 3 && !offerClosed;
      },
      clickNotNow: async () => {
        calls.push("not now");
        offerClosed = true;
        url = "https://staging-home.deriv.com/oauth2/consent";
      },
      consentVisible: async () => url.endsWith("/consent"),
      clickConsent: async () => {
        calls.push("consent");
        reached = true;
      },
      callbackReached: () => reached,
    });
    await expect(acceptConsent(redirected, LIMIT)).resolves.toBeUndefined();
    expect(calls).toEqual(["not now", "consent"]);

    // The offer redirects by itself: the `Not now` click throws as the page leaves, and the callback ends the wait.
    let shown = 0;
    let left = false;
    const consentClick = vi.fn(async () => undefined);
    const redirecting = consentPage({
      consentVisible: async () => true,
      offerVisible: async () => (shown += 1) === 1,
      clickNotNow: async () => {
        left = true;
        throw new Error("page navigated");
      },
      clickConsent: consentClick,
      callbackReached: () => left,
    });
    await expect(acceptConsent(redirecting, LIMIT)).resolves.toBeUndefined();
    expect(consentClick).not.toHaveBeenCalled();

    // No offer: consent is clicked and the callback ends the wait, with no `Not now` click.
    const none = vi.fn(async () => undefined);
    let done = false;
    const noOffer = consentPage({
      consentVisible: async () => true,
      clickNotNow: none,
      clickConsent: async () => {
        done = true;
      },
      callbackReached: () => done,
    });
    await expect(acceptConsent(noOffer, LIMIT)).resolves.toBeUndefined();
    expect(none).not.toHaveBeenCalled();

    // A `Not now` click that throws is retried on the next poll.
    let tries = 0;
    let gone = false;
    const flaky = consentPage({
      offerVisible: async () => !gone,
      clickNotNow: async () => {
        tries += 1;
        if (tries === 1) throw new Error("element detached");
        gone = true;
      },
      callbackReached: () => gone,
    });
    await expect(acceptConsent(flaky, LIMIT)).resolves.toBeUndefined();
    expect(tries).toBe(2);

    const setup = readFileSync(join(REPO_ROOT, "tests/e2e/signed-in/global-setup.ts"), "utf8");
    expect(setup).toContain('getByRole("heading", { name: PASSKEY_OFFER_HEADING })');
    expect(setup).toContain('getByRole("button", { name: "Not now", exact: true })');
    for (const name of ["Log in faster next time", "log in faster next time", " Log in faster next time "])
      expect(PASSKEY_OFFER_HEADING.test(name), name).toBe(true);
    for (const name of ["Log in faster next time with a passkey", "Log in"]) expect(PASSKEY_OFFER_HEADING.test(name), name).toBe(false);
  });

  it("[E2E-008] No passkey offer or redirect", async () => {
    const leak = "planted-email@example.com planted-password-31c";
    const consent = vi.fn(async () => undefined);
    // The offer still shows at the time limit, `Not now` landing or failing: the `passkey offer` step fails, naming the page.
    const page = async () => ({
      url: "https://staging-partners.deriv.com/signin/password?login_hint=planted-email@example.com",
      title: "Log in | Deriv",
    });
    const stays = consentPage({ consentVisible: async () => true, offerVisible: async () => true, clickConsent: consent });
    const failure = await trySignIn(
      () => runStep("consent", () => acceptConsent(stays, LIMIT), page),
      async () => undefined,
    );
    expect(failure).toBe("passkey offer on password page");
    const refused = { ...stays, clickNotNow: async () => Promise.reject(new Error(leak)) };
    await expect(runStep("consent", () => acceptConsent(refused, LIMIT))).rejects.toThrow(/^E2E sign-in: passkey offer failed$/);
    expect(consent).not.toHaveBeenCalled();
    // Neither the offer, the consent button nor the callback: the `consent` step fails.
    await expect(runStep("consent", () => acceptConsent(consentPage(), LIMIT))).rejects.toThrow(/^E2E sign-in: consent failed$/);
  });
});

describe("E2E signed-in token handling", () => {
  it.skipIf(process.platform === "win32")("[E2E-009] The token is in the temporary file", async () => {
    await withConfigHome(async (folder) => {
      mkdirSync(join(folder, "deriv"));
      const file = join(folder, "deriv", "credentials.json");
      writeFileSync(file, "{}", { mode: 0o600 });
      chmodSync(file, 0o600);
      expect(statSync(file).mode & 0o777).toBe(0o600);
      expect(await checkCredentialsFile(folder)).toBe(true);
      const logout = vi.fn(async () => 0);
      await expect(requireTokenInFolder(folder, logout)).resolves.toBeUndefined();
      expect(logout).not.toHaveBeenCalled();
    });
  });

  it.skipIf(process.platform === "win32")("[E2E-009] The token is in the temporary file: a wider mode is refused", async () => {
    await withConfigHome(async (folder) => {
      mkdirSync(join(folder, "deriv"));
      const file = join(folder, "deriv", "credentials.json");
      writeFileSync(file, "{}");
      chmodSync(file, 0o644);
      expect(await checkCredentialsFile(folder)).toBe(false);
      const logout = vi.fn(async () => 0);
      await expect(requireTokenInFolder(folder, logout)).rejects.toThrow(/not stored in the temporary credentials file/);
      expect(logout.mock.calls).toEqual([[folder]]);
    });
  });

  it("[E2E-009] The token went to a keychain", async () => {
    await withConfigHome(async (folder) => {
      expect(existsSync(join(folder, "deriv", "credentials.json"))).toBe(false);
      const logout = vi.fn(async () => {
        throw new Error("logout failed");
      });
      await expect(requireTokenInFolder(folder, logout)).rejects.toThrow("E2E sign-in: the token was not stored in the temporary credentials file");
      expect(logout.mock.calls).toEqual([[folder]]);
    });
  });

  it("[E2E-009] Teardown after a failed test", async () => {
    const folder = mkdtempSync(join(tmpdir(), "deriv-e2e-guards-"));
    mkdirSync(join(folder, "deriv"));
    writeFileSync(join(folder, "deriv", "credentials.json"), "{}", { mode: 0o600 });
    const logout = vi.fn(async () => 1);
    const teardown = makeTeardown(logout, folder);
    await teardown();
    expect(logout.mock.calls).toEqual([[folder]]);
    expect(existsSync(folder)).toBe(false);
    // Called again, it neither logs out a second time nor fails.
    await teardown();
    expect(logout).toHaveBeenCalledTimes(1);
  });

  it("[E2E-009] Teardown after the last test signed out", async () => {
    const folder = mkdtempSync(join(tmpdir(), "deriv-e2e-guards-"));
    expect(existsSync(join(folder, "deriv", "credentials.json"))).toBe(false);
    const logout = vi.fn(async () => 0);
    await expect(makeTeardown(logout, folder)()).resolves.toBeUndefined();
    expect(logout.mock.calls).toEqual([[folder]]);
    expect(existsSync(folder)).toBe(false);
  });

  it("[E2E-009] Teardown after a failed test: logout that throws still removes the folder", async () => {
    const folder = mkdtempSync(join(tmpdir(), "deriv-e2e-guards-"));
    const logout = vi.fn(async () => {
      throw new Error("revoke failed");
    });
    await makeTeardown(logout, folder)();
    expect(logout.mock.calls).toEqual([[folder]]);
    expect(existsSync(folder)).toBe(false);
  });
});

describe("E2E signed-in cleanup", () => {
  const BUDGET = { budgetMs: 375_000, wait: async () => undefined };

  /** The cleanup's commands for `open`, closing each ID through `close`, which resolves whether it closed it. */
  const contracts = (open: Set<string>, close: (id: string) => Promise<boolean>): Leftovers => ({
    runningRuns: async (): Promise<string[]> => [],
    stopRun: async (): Promise<unknown> => "stopped",
    runStatus: async (): Promise<unknown> => "stopped",
    list: async () => [...open],
    contractState: async (): Promise<ContractState> => "not-cancellable",
    cancel: async () => false,
    waitUntilSellable: async () => undefined,
    sell: async (id: string) => {
      const closed = await close(id);
      if (closed) open.delete(id);
      return closed;
    },
  });

  /** The message `checkClosed(failed)` fails with, or `undefined` when it passes. */
  function closedMessage(failed: number | null): string | undefined {
    try {
      checkClosed(failed);
      return undefined;
    } catch (error) {
      expect(error).toBeInstanceOf(E2ECheckError);
      return (error as Error).message;
    }
  }

  it("[E2E-012] The cleanup closes every contract", async () => {
    const ids = ["250331908401", "250331908402", "250331908403", "250331908404"];
    const open = new Set(ids);
    const tried: string[] = [];
    const failed = await closeLeftovers(
      contracts(open, async (id) => {
        tried.push(id);
        if (id === "250331908401") throw new Error("not sellable " + id);
        return id !== "250331908403";
      }),
      BUDGET,
    );
    expect(tried).toEqual(["250331908401", "250331908402", "250331908403", "250331908404", "250331908401", "250331908403"]);
    const message = closedMessage(failed);
    expect(message).toBe("deriv trade: the cleanup stops every run and closes every contract (2 not closed)");
    for (const id of ids) expect(message).not.toContain(id);
    expect(
      closedMessage(
        await closeLeftovers(
          contracts(new Set(ids), async () => true),
          BUDGET,
        ),
      ),
    ).toBeUndefined();
    expect(
      closedMessage(
        await closeLeftovers(
          contracts(new Set(), async () => false),
          BUDGET,
        ),
      ),
    ).toBeUndefined();
  });

  it("[E2E-024] Not enough time to close every contract", async () => {
    vi.useFakeTimers();
    const tried: string[] = [];
    let failed: number | null;
    try {
      const open = new Set(["250331908401", "250331908402", "250331908403"]);
      failed = await closeLeftovers(
        contracts(open, async (id) => {
          tried.push(id);
          vi.advanceTimersByTime(120_000);
          return true;
        }),
        { budgetMs: 120_000 },
      );
    } finally {
      vi.useRealTimers();
    }
    expect(tried).toEqual(["250331908401"]);
    expect(closedMessage(failed)).toBe("deriv trade: the cleanup stops every run and closes every contract (2 not closed)");
    const demo = readFileSync(join(REPO_ROOT, "tests/e2e/signed-in/demo.e2e.ts"), "utf8");
    expect(demo).toContain("const CLEANUP_HOOK_MS = 600_000;");
    expect(demo).toContain("const CLEANUP_BUDGET_MS = leftoversBudget(CLEANUP_HOOK_MS);");
    // Listing the runs, stopping one, listing the contracts, reading one, its sellable wait and its sell.
    expect(leftoversBudget(600_000)).toBeGreaterThanOrEqual(5 * CLI_TIMEOUT_MS + SELLABLE_WAIT_MS);
    expect(leftoversBudget(300_000)).toBeLessThan(5 * CLI_TIMEOUT_MS + SELLABLE_WAIT_MS);
    expect(demo).toContain("{ budgetMs: CLEANUP_BUDGET_MS, fallbackRuns: ");
    expect(demo).toContain("}, CLEANUP_HOOK_MS);");
    const preconditions = readFileSync(join(REPO_ROOT, "tests/e2e/signed-in/preconditions.ts"), "utf8");
    expect(preconditions).not.toMatch(/export (?:async )?(?:function|const) (?:closeAll|cleanupBudget)\b/);
  });

  it("[E2E-012] The cleanup closes every contract: it waits until a contract is sellable", () => {
    const demo = readFileSync(join(REPO_ROOT, "tests/e2e/signed-in/demo.e2e.ts"), "utf8");
    const cleanup = demo.slice(demo.indexOf("afterAll("), demo.indexOf("test(", demo.indexOf("afterAll(")));
    expect(flat(cleanup)).toContain(
      flat(
        "checkClosed(await closeLeftovers(demoLeftovers(() => [...open]), { budgetMs: CLEANUP_BUDGET_MS, fallbackRuns: () => (runId === undefined ? [] : [runId]) }).catch(() => null));",
      ),
    );
    expect(demo).toContain(
      'leftoversOn(configHome, [], { statuses: ["running", "paused"], close: (action, id) => run(["trade", action, id, "--output", "json"]), fallback });',
    );
    expect(demo).toContain("const open = new Set<string>();");
    expect(demo).not.toMatch(/\b(?:closeAll|runStopped)\b/);
    const preconditions = readFileSync(join(REPO_ROOT, "tests/e2e/signed-in/preconditions.ts"), "utf8");
    const leftovers = preconditions.slice(preconditions.indexOf("export async function closeLeftovers"));
    expect(leftovers.indexOf("leftovers.runningRuns()")).toBeLessThan(leftovers.indexOf("leftovers.list()"));
    expect(leftovers).toContain("closeContract(leftovers, id, remaining, wait)");
    const closer = preconditions.slice(
      preconditions.indexOf("export async function closeContract"),
      preconditions.indexOf("export async function closeLeftovers"),
    );
    expect(closer).toContain("leftovers.contractState(id)");
    expect(closer).toContain("leftovers.cancel(id)");
    expect(closer).toContain("leftovers.waitUntilSellable(id)");
    expect(closer).toContain("leftovers.sell(id)");
  });

  it("[E2E-012] The cleanup closes every contract: a failed run listing still stops the tracked run", async () => {
    const stopped: string[] = [];
    const closed: string[] = [];
    const leftovers = {
      ...contracts(new Set(["250331908401"]), async (id) => {
        closed.push(id);
        return true;
      }),
      runningRuns: async (): Promise<string[]> => Promise.reject(new Error("planted")),
      stopRun: async (id: string) => {
        stopped.push(id);
        return "stopped";
      },
    };
    await expect(closeLeftovers(leftovers, { ...BUDGET, fallbackRuns: () => ["run-1"] })).resolves.toBeNull();
    expect(stopped).toEqual(["run-1"]);
    expect(closed).toEqual(["250331908401"]);
    stopped.length = 0;
    await expect(closeLeftovers({ ...leftovers, runningRuns: async () => ["run-2"] }, { ...BUDGET, fallbackRuns: () => ["run-1"] })).resolves.toBe(0);
    expect(stopped).toEqual(["run-2"]);
  });

  it("[E2E-012] The cleanup closes every contract: only a fresh read of the whole account proves it", async () => {
    // The final read fails: the cleanup can't show the contracts closed.
    const open = new Set(["250331908401"]);
    let reads = 0;
    const failingRead = {
      ...contracts(open, async () => true),
      list: async () => {
        reads += 1;
        if (reads > 1) throw new Error("planted");
        return [...open];
      },
    };
    expect(closedMessage(await closeLeftovers(failingRead, BUDGET))).toBe(
      "deriv trade: the cleanup stops every run and closes every contract (1 not closed)",
    );
    const emptyThenFailing = vi.fn<() => Promise<string[]>>().mockResolvedValueOnce([]).mockRejectedValue(new Error("planted"));
    expect(await closeLeftovers({ ...contracts(new Set(), async () => true), list: emptyThenFailing }, BUDGET)).toBe(1);
    // A contract that opened since the first listing, never tried, is still open in the final read.
    const late = new Set(["250331908401"]);
    const appearing = {
      ...contracts(late, async () => true),
      sell: async (id: string) => {
        late.delete(id);
        late.add("250331908409");
        return true;
      },
    };
    expect(closedMessage(await closeLeftovers(appearing, BUDGET))).toBe(
      "deriv trade: the cleanup stops every run and closes every contract (1 not closed)",
    );
    // The tracked contracts are tried when the first listing fails, but the final read decides.
    const tried: string[] = [];
    let listCalls = 0;
    const tracked = {
      ...contracts(new Set(), async () => true),
      fallback: () => ["250331908401"],
      list: vi.fn<() => Promise<string[]>>(async () => {
        listCalls += 1;
        if (listCalls <= 5) throw new CliExitError(ExitCode.Unexpected);
        return ["250331908402"];
      }),
      sell: async (id: string) => {
        tried.push(id);
        return true;
      },
    };
    expect(await closeLeftovers(tracked, BUDGET)).toBe(1);
    expect(tried).toEqual(["250331908401"]);
    const preconditions = readFileSync(join(REPO_ROOT, "tests/e2e/signed-in/preconditions.ts"), "utf8");
    expect(preconditions).toContain(
      '(await listRecords(configHome, ["portfolio", "--output", "json"], extraArgs, ["contract_id"])).map(rowContractId)',
    );
    expect(preconditions).not.toContain("ids.catch(fallback)");
  });

  it("[E2E-012] The cleanup closes every contract: a contract ID above Number.MAX_SAFE_INTEGER keeps its digits", () => {
    const id = "90071992547409931234";
    expect(Number(id) > Number.MAX_SAFE_INTEGER).toBe(true);
    expect(String(Number(id))).not.toBe(id);
    const stdout = `[{"account_id":"VRTC1","account_type":"demo","contract_id":${id},"buy_price":10.5}]`;
    const [record] = parseJsonRecords("deriv portfolio", stdout, ["contract_id"]);
    expect(record?.contract_id).toBe(id);
    expect(record?.buy_price).toBe(10.5);
    expect(parseJsonRecords("deriv portfolio", stdout)[0]?.contract_id).not.toBe(id);
    const preconditions = readFileSync(join(REPO_ROOT, "tests/e2e/signed-in/preconditions.ts"), "utf8");
    expect(preconditions).toContain('listed(configHome, ["portfolio", "--output", "json"], extraArgs, ["contract_id"])');
  });

  it("[E2E-034] The cleanup closes a contract whose contractState read fails once then succeeds", async () => {
    const open = new Set(["250331908401"]);
    const calls: string[] = [];
    const waits: number[] = [];
    const contractState = vi
      .fn<() => Promise<ContractState | undefined>>()
      .mockRejectedValueOnce(new CliExitError(ExitCode.Unexpected))
      .mockResolvedValueOnce("cancellable");
    const leftovers: Leftovers = {
      ...contracts(open, async () => true),
      contractState,
      cancel: async (id) => {
        calls.push(`cancel ${id}`);
        open.delete(id);
        return true;
      },
      waitUntilSellable: async (id) => {
        calls.push(`wait ${id}`);
      },
      sell: async (id) => {
        calls.push(`sell ${id}`);
        return true;
      },
    };
    await expect(closeLeftovers(leftovers, { budgetMs: 375_000, wait: async (ms) => void waits.push(ms) })).resolves.toBe(0);
    expect(contractState).toHaveBeenCalledTimes(2);
    expect(calls).toEqual(["cancel 250331908401"]);
    expect(waits).toEqual([ACCOUNT_LIST_RETRY_MS, SETTLE_MS]);
  });

  it("[E2E-034] The cleanup tries cancel first when contractState keeps failing", async () => {
    const open = new Set(["250331908401"]);
    const calls: string[] = [];
    const waits: number[] = [];
    const contractState = vi.fn<() => Promise<ContractState | undefined>>().mockRejectedValue(new CliExitError(ExitCode.Unexpected));
    const leftovers: Leftovers = {
      ...contracts(open, async () => true),
      contractState,
      cancel: async (id) => {
        calls.push(`cancel ${id}`);
        open.delete(id);
        return true;
      },
      waitUntilSellable: async (id) => {
        calls.push(`wait ${id}`);
      },
      sell: async (id) => {
        calls.push(`sell ${id}`);
        return true;
      },
    };
    await expect(closeLeftovers(leftovers, { budgetMs: 375_000, wait: async (ms) => void waits.push(ms) })).resolves.toBe(0);
    expect(contractState).toHaveBeenCalledTimes(2);
    expect(calls).toEqual(["cancel 250331908401"]);
    expect(waits).toEqual([ACCOUNT_LIST_RETRY_MS, SETTLE_MS]);

    // Non-exit-1 or unparseable contractState failures are not retried and still try cancel first.
    for (const stub of [
      vi.fn<() => Promise<ContractState | undefined>>().mockRejectedValue(new CliExitError(ExitCode.Unauthorized)),
      vi.fn<() => Promise<ContractState | undefined>>().mockResolvedValue(undefined),
    ]) {
      const noRetryOpen = new Set(["250331908401"]);
      const noRetryCalls: string[] = [];
      const noRetryWaits: number[] = [];
      await expect(
        closeLeftovers(
          {
            ...contracts(noRetryOpen, async () => true),
            contractState: stub,
            cancel: async (id) => {
              noRetryCalls.push(`cancel ${id}`);
              noRetryOpen.delete(id);
              return true;
            },
          },
          { budgetMs: 375_000, wait: async (ms) => void noRetryWaits.push(ms) },
        ),
      ).resolves.toBe(0);
      expect(stub).toHaveBeenCalledTimes(1);
      expect(noRetryCalls).toEqual(["cancel 250331908401"]);
      expect(noRetryWaits).toEqual([SETTLE_MS]);
    }
  });

  it("[E2E-034] The cleanup stops without cancel or sell when contractState is closed", async () => {
    const calls: string[] = [];
    let listCalls = 0;
    const closedFirst: Leftovers = {
      ...contracts(new Set(), async () => false),
      list: async () => {
        listCalls += 1;
        return listCalls === 1 ? ["250331908401"] : [];
      },
      contractState: async () => "closed",
      cancel: async (id) => {
        calls.push(`cancel ${id}`);
        return false;
      },
      waitUntilSellable: async (id) => {
        calls.push(`wait ${id}`);
      },
      sell: async (id) => {
        calls.push(`sell ${id}`);
        return false;
      },
    };
    await expect(closeLeftovers(closedFirst, BUDGET)).resolves.toBe(0);
    expect(calls).toEqual([]);

    // First pass fails, second read gives "closed" -> no second cancel, wait or sell.
    const secondCalls: string[] = [];
    let pass = 0;
    let secondLists = 0;
    const closedOnSecond: Leftovers = {
      ...contracts(new Set(), async () => false),
      list: async () => {
        secondLists += 1;
        return secondLists === 1 ? ["250331908402"] : [];
      },
      contractState: async () => {
        pass += 1;
        secondCalls.push(`state ${pass}`);
        return pass === 1 ? "not-cancellable" : "closed";
      },
      waitUntilSellable: async () => {
        secondCalls.push(`wait ${pass}`);
      },
      sell: async () => {
        secondCalls.push(`sell ${pass}`);
        return false;
      },
      cancel: async () => {
        secondCalls.push(`cancel ${pass}`);
        return false;
      },
    };
    await expect(closeLeftovers(closedOnSecond, BUDGET)).resolves.toBe(0);
    expect(secondCalls).toEqual(["state 1", "wait 1", "sell 1", "cancel 1", "state 2"]);
  });

  it("[E2E-034] The cleanup falls back to the other close action when one fails", async () => {
    // contractState is "cancellable", cancel fails -> waitUntilSellable then sell.
    const openSell = new Set(["250331908401"]);
    const sellCalls: string[] = [];
    const sellFallback: Leftovers = {
      ...contracts(openSell, async () => true),
      contractState: async () => "cancellable",
      cancel: async (id) => {
        sellCalls.push(`cancel ${id}`);
        return false;
      },
      waitUntilSellable: async (id) => {
        sellCalls.push(`wait ${id}`);
      },
      sell: async (id) => {
        sellCalls.push(`sell ${id}`);
        openSell.delete(id);
        return true;
      },
    };
    await expect(closeLeftovers(sellFallback, BUDGET)).resolves.toBe(0);
    expect(sellCalls).toEqual(["cancel 250331908401", "wait 250331908401", "sell 250331908401"]);

    // contractState is "not-cancellable", sell fails -> tries cancel.
    const openCancel = new Set(["250331908402"]);
    const cancelCalls: string[] = [];
    const cancelFallback: Leftovers = {
      ...contracts(openCancel, async () => false),
      contractState: async () => "not-cancellable",
      waitUntilSellable: async (id) => {
        cancelCalls.push(`wait ${id}`);
      },
      sell: async (id) => {
        cancelCalls.push(`sell ${id}`);
        return false;
      },
      cancel: async (id) => {
        cancelCalls.push(`cancel ${id}`);
        openCancel.delete(id);
        return true;
      },
    };
    await expect(closeLeftovers(cancelFallback, BUDGET)).resolves.toBe(0);
    expect(cancelCalls).toEqual(["wait 250331908402", "sell 250331908402", "cancel 250331908402"]);
  });

  it("[E2E-034] The cleanup retries a contract once after RATE_LIMIT_BACKOFF_MS[0] while within budget", async () => {
    const open = new Set(["250331908401"]);
    const calls: string[] = [];
    const waits: number[] = [];
    let pass = 0;
    const retried: Leftovers = {
      ...contracts(open, async () => false),
      contractState: async () => {
        pass += 1;
        calls.push(`state ${pass}`);
        return "cancellable";
      },
      cancel: async () => {
        calls.push(`cancel ${pass}`);
        if (pass === 2) {
          open.delete("250331908401");
          return true;
        }
        return false;
      },
      waitUntilSellable: async () => {
        calls.push(`wait ${pass}`);
      },
      sell: async () => {
        calls.push(`sell ${pass}`);
        return false;
      },
    };
    await expect(closeLeftovers(retried, { budgetMs: 375_000, wait: async (ms) => void waits.push(ms) })).resolves.toBe(0);
    expect(calls).toEqual(["state 1", "cancel 1", "wait 1", "sell 1", "state 2", "cancel 2"]);
    expect(waits).toEqual([RATE_LIMIT_BACKOFF_MS[0], SETTLE_MS]);

    // No second pass once the budget is spent.
    vi.useFakeTimers();
    try {
      const spentWaits: number[] = [];
      let reads = 0;
      const spentOpen = new Set(["250331908401"]);
      const spentLeftovers: Leftovers = {
        ...contracts(spentOpen, async () => false),
        contractState: async () => {
          reads += 1;
          return "cancellable";
        },
        cancel: async () => {
          vi.advanceTimersByTime(120_000);
          return false;
        },
        sell: async () => false,
      };
      await expect(closeLeftovers(spentLeftovers, { budgetMs: 120_000, wait: async (ms) => void spentWaits.push(ms) })).resolves.toBe(1);
      expect(reads).toBe(1);
      expect(spentWaits).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("[E2E-034] The cleanup waits SETTLE_MS before the final listing only when something closed and budget remains", async () => {
    expect(SETTLE_MS).toBe(3_000);

    // Closed something within budget -> waits SETTLE_MS before final list.
    const events: string[] = [];
    const open = new Set(["250331908401"]);
    const closed: Leftovers = {
      ...contracts(open, async () => true),
      list: async () => {
        events.push("list");
        return [...open];
      },
      sell: async (id) => {
        events.push(`sell ${id}`);
        open.delete(id);
        return true;
      },
    };
    await expect(closeLeftovers(closed, { budgetMs: 120_000, wait: async (ms) => void events.push(`wait ${ms}`) })).resolves.toBe(0);
    expect(events).toEqual(["list", "sell 250331908401", `wait ${SETTLE_MS}`, "list"]);

    // Nothing closed (only contract already read "closed") -> no SETTLE_MS wait and no pass 2 retry.
    const closedOnlyWaits: number[] = [];
    let closedOnlyLists = 0;
    const closedOnlyState = vi.fn<() => Promise<ContractState | undefined>>().mockResolvedValue("closed");
    await expect(
      closeLeftovers(
        {
          ...contracts(new Set(), async () => false),
          list: async () => {
            closedOnlyLists += 1;
            return closedOnlyLists === 1 ? ["250331908401"] : [];
          },
          contractState: closedOnlyState,
        },
        { budgetMs: 375_000, wait: async (ms) => void closedOnlyWaits.push(ms) },
      ),
    ).resolves.toBe(0);
    expect(closedOnlyState).toHaveBeenCalledTimes(1);
    expect(closedOnlyWaits).not.toContain(SETTLE_MS);
    expect(closedOnlyWaits).toEqual([]);

    // Nothing closed (empty list) -> no SETTLE_MS wait.
    const emptyWaits: number[] = [];
    await expect(
      closeLeftovers(
        contracts(new Set(), async () => true),
        { budgetMs: 120_000, wait: async (ms) => void emptyWaits.push(ms) },
      ),
    ).resolves.toBe(0);
    expect(emptyWaits).toEqual([]);

    // Nothing closed (all failed) -> no SETTLE_MS wait.
    const failedWaits: number[] = [];
    await expect(
      closeLeftovers(
        contracts(new Set(["250331908401"]), async () => false),
        { budgetMs: 375_000, wait: async (ms) => void failedWaits.push(ms) },
      ),
    ).resolves.toBe(1);
    expect(failedWaits).toEqual([RATE_LIMIT_BACKOFF_MS[0]]);

    // Closed something, but budget spent -> no SETTLE_MS wait.
    vi.useFakeTimers();
    try {
      const spentWaits: number[] = [];
      const spentOpen = new Set(["250331908401"]);
      const spentClosed: Leftovers = {
        ...contracts(spentOpen, async () => true),
        sell: async (id) => {
          spentOpen.delete(id);
          vi.advanceTimersByTime(120_000);
          return true;
        },
      };
      await expect(closeLeftovers(spentClosed, { budgetMs: 120_000, wait: async (ms) => void spentWaits.push(ms) })).resolves.toBe(0);
      expect(spentWaits).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("[E2E-033] Cleanup listing retries stop when the next wait and attempt exceed the time left", async () => {
    vi.useFakeTimers();
    try {
      // Runs listing fails with less than ACCOUNT_LIST_RETRY_MS + CLI_TIMEOUT_MS left -> no wait, resolves null.
      const runsWaits: number[] = [];
      const failingRuns = vi.fn<() => Promise<string[]>>().mockRejectedValue(new CliExitError(ExitCode.Unexpected));
      await expect(
        closeLeftovers(
          { ...contracts(new Set(), async () => true), runningRuns: failingRuns },
          { budgetMs: ACCOUNT_LIST_RETRY_MS + CLI_TIMEOUT_MS - 1, wait: async (ms) => void runsWaits.push(ms) },
        ),
      ).resolves.toBeNull();
      expect(failingRuns).toHaveBeenCalledTimes(1);
      expect(runsWaits).toEqual([]);

      // First contract listing fails with less than ACCOUNT_LIST_RETRY_MS + CLI_TIMEOUT_MS left -> no wait, uses fallback.
      const listWaits: number[] = [];
      const tried: string[] = [];
      let listCalls = 0;
      const fallbackLeftovers: Leftovers = {
        ...contracts(new Set(), async () => true),
        fallback: () => ["250331908401"],
        list: async () => {
          listCalls += 1;
          if (listCalls === 1) throw new CliExitError(ExitCode.Unexpected);
          return [];
        },
        sell: async (id) => {
          tried.push(id);
          return true;
        },
      };
      await expect(
        closeLeftovers(fallbackLeftovers, {
          budgetMs: ACCOUNT_LIST_RETRY_MS + CLI_TIMEOUT_MS - 1,
          wait: async (ms) => void listWaits.push(ms),
        }),
      ).resolves.toBe(0);
      expect(tried).toEqual(["250331908401"]);
      expect(listCalls).toBe(2);
      expect(listWaits).toEqual([SETTLE_MS]);

      // Enough time for the 5 s and 15 s waits (and their attempts) but not the 30 s wait -> waits [5_000, 15_000] only.
      const partialWaits: number[] = [];
      const partialRuns = vi.fn<() => Promise<string[]>>().mockRejectedValue(new CliExitError(ExitCode.Unexpected));
      await expect(
        closeLeftovers(
          { ...contracts(new Set(), async () => true), runningRuns: partialRuns },
          {
            budgetMs: 15_000 + CLI_TIMEOUT_MS + 10_000,
            wait: async (ms) => {
              partialWaits.push(ms);
              vi.advanceTimersByTime(ms);
            },
          },
        ),
      ).resolves.toBeNull();
      expect(partialRuns).toHaveBeenCalledTimes(3);
      expect(partialWaits).toEqual([ACCOUNT_LIST_RETRY_MS, 15_000]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("[E2E-034] Cleanup skips the second close pass and SETTLE_MS when they do not fit in the time left", async () => {
    expect(CONTRACT_CLOSE_MS).toBe(3 * CLI_TIMEOUT_MS + SELLABLE_WAIT_MS);
    vi.useFakeTimers();
    try {
      const retryWait = RATE_LIMIT_BACKOFF_MS[0] ?? 0;

      // Below RATE_LIMIT_BACKOFF_MS[0] + CONTRACT_CLOSE_MS -> second pass is skipped.
      const skippedWaits: number[] = [];
      let skippedReads = 0;
      const skippedLeftovers: Leftovers = {
        ...contracts(new Set(["250331908401"]), async () => false),
        contractState: async () => {
          skippedReads += 1;
          return "cancellable";
        },
        cancel: async () => false,
        sell: async () => false,
      };
      await expect(
        closeLeftovers(skippedLeftovers, {
          budgetMs: retryWait + CONTRACT_CLOSE_MS - 1,
          wait: async (ms) => void skippedWaits.push(ms),
        }),
      ).resolves.toBe(1);
      expect(skippedReads).toBe(1);
      expect(skippedWaits).toEqual([]);

      // Exactly RATE_LIMIT_BACKOFF_MS[0] + CONTRACT_CLOSE_MS -> second pass runs.
      const runWaits: number[] = [];
      let runReads = 0;
      const open = new Set(["250331908401"]);
      const enoughLeftovers: Leftovers = {
        ...contracts(open, async () => false),
        contractState: async () => {
          runReads += 1;
          return "cancellable";
        },
        cancel: async (id) => {
          if (runReads === 2) {
            open.delete(id);
            return true;
          }
          return false;
        },
        sell: async () => false,
      };
      await expect(
        closeLeftovers(enoughLeftovers, {
          budgetMs: retryWait + CONTRACT_CLOSE_MS,
          wait: async (ms) => void runWaits.push(ms),
        }),
      ).resolves.toBe(0);
      expect(runReads).toBe(2);
      expect(runWaits).toEqual([retryWait, SETTLE_MS]);

      // Below SETTLE_MS + CLI_TIMEOUT_MS after closing -> SETTLE_MS wait is skipped.
      const settleWaits: number[] = [];
      const settleOpen = new Set(["250331908401"]);
      const tightSettle: Leftovers = {
        ...contracts(settleOpen, async () => true),
        sell: async (id) => {
          settleOpen.delete(id);
          return true;
        },
      };
      await expect(
        closeLeftovers(tightSettle, {
          budgetMs: SETTLE_MS + CLI_TIMEOUT_MS - 1,
          wait: async (ms) => void settleWaits.push(ms),
        }),
      ).resolves.toBe(0);
      expect(settleWaits).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("[E2E-034] leftoversOn reports exit-0 closes and maps contractState and exit-code messages", async () => {
    // cancel / sell resolve true only for exit 0, and false on non-zero, null or rejection.
    const close = vi
      .fn<(action: "sell" | "cancel", id: string) => Promise<{ code: number | null }>>()
      .mockResolvedValueOnce({ code: 0 })
      .mockResolvedValueOnce({ code: 1 })
      .mockResolvedValueOnce({ code: null })
      .mockRejectedValueOnce(new Error("planted"));
    const built = leftoversOn("/tmp/planted", [], { statuses: ["running"], close });
    await expect(built.cancel("1")).resolves.toBe(true);
    await expect(built.sell("2")).resolves.toBe(false);
    await expect(built.cancel("3")).resolves.toBe(false);
    await expect(built.sell("4")).resolves.toBe(false);

    // contractState maps closed/cancellable/not-cancellable/undefined and rejects with CliExitError naming the exit code.
    const runCli = vi
      .fn()
      .mockResolvedValueOnce({ code: 0, stdout: '{"is_sold":1,"is_valid_to_cancel":1}\n', stderr: "" })
      .mockResolvedValueOnce({ code: 0, stdout: '{"status":"won"}\n', stderr: "" })
      .mockResolvedValueOnce({ code: 0, stdout: '{"status":"open","is_valid_to_cancel":1}\n', stderr: "" })
      .mockResolvedValueOnce({ code: 0, stdout: '{"status":"open","is_valid_to_cancel":0}\n', stderr: "" })
      .mockResolvedValueOnce({ code: 0, stdout: "{}\n", stderr: "" })
      .mockResolvedValueOnce({ code: 0, stdout: "not json", stderr: "" })
      .mockResolvedValueOnce({ code: 0, stdout: "[1,2]\n", stderr: "" })
      .mockResolvedValueOnce({ code: 1, stdout: "", stderr: "" })
      .mockResolvedValueOnce({ code: 3, stdout: "", stderr: "" })
      .mockResolvedValueOnce({ code: 3, stdout: "", stderr: "" });
    vi.resetModules();
    vi.doMock("./e2e/support/cli.js", async (importOriginal) => ({
      ...(await importOriginal<typeof import("./e2e/support/cli.js")>()),
      runCli,
    }));
    try {
      const { leftoversOn: mockedLeftoversOn, CliExitError: MockedCliExitError } = await import("./e2e/signed-in/preconditions.js");
      const mocked = mockedLeftoversOn("/tmp/planted", ["--account", "ROT90000002"], {
        statuses: ["running"],
        close: async () => ({ code: 0 }),
      });
      await expect(mocked.contractState("250331908401")).resolves.toBe("closed");
      await expect(mocked.contractState("250331908402")).resolves.toBe("closed");
      await expect(mocked.contractState("250331908403")).resolves.toBe("cancellable");
      await expect(mocked.contractState("250331908404")).resolves.toBe("not-cancellable");
      await expect(mocked.contractState("250331908405")).resolves.toBe("not-cancellable");
      await expect(mocked.contractState("250331908406")).resolves.toBeUndefined();
      await expect(mocked.contractState("250331908407")).resolves.toBeUndefined();
      await expect(mocked.contractState("250331908408")).rejects.toMatchObject({
        code: 1,
        message: "deriv api ws: exits 0 (got 1)",
      });
      await expect(mocked.contractState("250331908409")).rejects.toBeInstanceOf(MockedCliExitError);
      await expect(mocked.list()).rejects.toMatchObject({
        code: 3,
        message: "deriv portfolio: exits 0 (got 3)",
      });
      expect(runCli).toHaveBeenCalledTimes(10);
    } finally {
      vi.doUnmock("./e2e/support/cli.js");
      vi.resetModules();
    }
  });

  it("[E2E-035] openIds rejects portfolio rows without a valid contract_id", async () => {
    const runCli = vi
      .fn()
      .mockResolvedValueOnce({
        code: 0,
        stdout: '[{"account_id":"DOT90000001","contract_id":250331908401},{"account_id":"DOT90000001","contract_id":90071992547409931234}]\n',
        stderr: "",
      })
      .mockResolvedValueOnce({ code: 0, stdout: '[{"account_id":"DOT90000001","symbol":"R_100"}]\n', stderr: "" })
      .mockResolvedValueOnce({ code: 0, stdout: '[{"account_id":"DOT90000001","contract_id":null}]\n', stderr: "" })
      .mockResolvedValueOnce({ code: 0, stdout: '[{"account_id":"DOT90000001","contract_id":"not-a-number"}]\n', stderr: "" })
      .mockResolvedValueOnce({ code: 0, stdout: '[{"account_id":"DOT90000001","contract_id":-5}]\n', stderr: "" })
      .mockResolvedValueOnce({ code: 0, stdout: '[{"account_id":"DOT90000001","contract_id":1.5}]\n', stderr: "" })
      .mockResolvedValueOnce({ code: 0, stdout: '[{"account_id":"DOT90000001","contract_id":0}]\n', stderr: "" })
      .mockResolvedValueOnce({ code: 0, stdout: '[{"account_id":"DOT90000001","contract_id":"0"}]\n', stderr: "" })
      .mockResolvedValueOnce({ code: 0, stdout: '[{"account_id":"DOT90000001","contract_id":"007"}]\n', stderr: "" })
      .mockResolvedValueOnce({ code: 0, stdout: '[{"account_id":"DOT90000001"}]\n', stderr: "" })
      .mockResolvedValueOnce({ code: 0, stdout: '[{"account_id":"DOT90000001"},{"account_id":"DOT90000001"}]\n', stderr: "" });
    vi.resetModules();
    vi.doMock("./e2e/support/cli.js", async (importOriginal) => ({
      ...(await importOriginal<typeof import("./e2e/support/cli.js")>()),
      runCli,
    }));
    try {
      const { openIds: mockedOpenIds } = await import("./e2e/signed-in/preconditions.js");
      const { E2ECheckError: MockedCheckError } = await import("./e2e/support/check.js");
      await expect(mockedOpenIds("/tmp/planted")).resolves.toEqual(new Set(["250331908401", "90071992547409931234"]));
      for (let i = 0; i < 8; i += 1) {
        let caught: unknown;
        try {
          await mockedOpenIds("/tmp/planted");
        } catch (error) {
          caught = error;
        }
        expect(caught).toBeInstanceOf(MockedCheckError);
        const message = (caught as Error).message;
        expect(message).toBe("deriv portfolio: every row has a contract_id");
        expect(message).not.toMatch(/DOT90000001|R_100|not-a-number|007/);
      }
      // Two snapshots each with ID-less rows fail instead of collapsing to Set(["undefined"]) and comparing equal.
      await expect(mockedOpenIds("/tmp/planted")).rejects.toThrow("deriv portfolio: every row has a contract_id");
      await expect(mockedOpenIds("/tmp/planted")).rejects.toThrow("deriv portfolio: every row has a contract_id");
    } finally {
      vi.doUnmock("./e2e/support/cli.js");
      vi.resetModules();
    }
  });

  it("[E2E-035] cleanup listing closes the valid contract IDs and counts rows without a valid contract_id as still open", async () => {
    const runCli = vi
      .fn()
      // First closeLeftovers: runningRuns -> [], first list -> one valid ID and one ID-less row, contractState -> cancellable, final list -> [].
      .mockResolvedValueOnce({ code: 0, stdout: "[]\n", stderr: "" })
      .mockResolvedValueOnce({
        code: 0,
        stdout: '[{"account_id":"ROT90000002","contract_id":250331908401},{"account_id":"ROT90000002","symbol":"R_100"}]\n',
        stderr: "",
      })
      .mockResolvedValueOnce({ code: 0, stdout: '{"is_valid_to_cancel":1}\n', stderr: "" })
      .mockResolvedValueOnce({ code: 0, stdout: "[]\n", stderr: "" })
      // Second closeLeftovers: runningRuns -> [], first list -> [], final list -> ID-less row.
      .mockResolvedValueOnce({ code: 0, stdout: "[]\n", stderr: "" })
      .mockResolvedValueOnce({ code: 0, stdout: "[]\n", stderr: "" })
      .mockResolvedValueOnce({ code: 0, stdout: '[{"account_id":"ROT90000002"}]\n', stderr: "" });
    vi.resetModules();
    vi.doMock("./e2e/support/cli.js", async (importOriginal) => ({
      ...(await importOriginal<typeof import("./e2e/support/cli.js")>()),
      runCli,
    }));
    try {
      const { leftoversOn: mockedLeftoversOn, closeLeftovers: mockedCloseLeftovers } = await import("./e2e/signed-in/preconditions.js");
      const fallback = vi.fn(() => ["250331908409"]);
      const closed: string[] = [];
      const first = mockedLeftoversOn("/tmp/planted", ["--account", "ROT90000002"], {
        statuses: ["running"],
        close: async (action, id) => {
          closed.push(`${action} ${id}`);
          return { code: 0 };
        },
        fallback,
      });
      const firstOpen = await mockedCloseLeftovers(first, { budgetMs: 375_000, wait: async () => undefined });
      expect(firstOpen).toBeGreaterThanOrEqual(1);
      expect(closed).toEqual(["cancel 250331908401"]);
      expect(fallback).not.toHaveBeenCalled();

      const second = mockedLeftoversOn("/tmp/planted", ["--account", "ROT90000002"], {
        statuses: ["running"],
        close: async () => ({ code: 0 }),
      });
      const secondOpen = await mockedCloseLeftovers(second, { budgetMs: 375_000, wait: async () => undefined });
      expect(secondOpen).toBeGreaterThanOrEqual(1);
      expect(runCli).toHaveBeenCalledTimes(7);
    } finally {
      vi.doUnmock("./e2e/support/cli.js");
      vi.resetModules();
    }
  });
});

describe("E2E smoke run", () => {
  it("[E2E-020] The smoke tests: real Vitest runs exactly the smoke tests", async () => {
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("VITEST")));
    const stdout = await new Promise<string>((resolve, reject) => {
      const child = spawn(process.execPath, ["node_modules/vitest/vitest.mjs", "run", "--config", "tests/fixtures/e2e-smoke/vitest.config.ts"], {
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
    const passed = stdout.split("\n").filter((line) => line.startsWith("PASS "));
    expect(passed).toHaveLength(3);
    expect(passed[0]).toBe("PASS [AUTH-002] Successful browser sign-in");
    expect(passed[1]).toMatch(/^PASS signed-in demo account\s.*\[TRD-005\] Sell at market price$/);
    expect(passed[2]).toMatch(/^PASS signed-in real account\s.*\[E2E-025\] A declined buy card$/);
    expect(stdout).toContain("3 passed, 0 failed, 3 skipped");
  }, 60_000);
});
