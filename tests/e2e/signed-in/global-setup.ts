import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { chromium, type Browser, type BrowserContext, type Locator, type Page } from "playwright";
import type { TestProject } from "vitest/node";
import { CLI_DIST, CLI_PATH, startCli, type StartedCli } from "../support/cli.js";
import { e2eEnvironment, readBuildEnv, type E2EEnvironment } from "../support/environment.js";
import { checkInstalledPackage, checkPackageCli } from "../support/package.js";
import {
  acceptConsent,
  assertSignedInPreconditions,
  beforeDeadline,
  BROWSER_LAUNCH_TIMEOUT_MS,
  BROWSER_PAGE_TIMEOUT_MS,
  CLI_CALLBACK_DEADLINE_MS,
  CONSENT_BUTTON,
  CONSENT_TIMEOUT_MS,
  FIELD_TIMEOUT_MS,
  isCallbackPage,
  LOGIN_TIMEOUT_MS,
  LOGOUT_TIMEOUT_MS,
  makeTeardown,
  PAGE_TIMEOUT_MS,
  PASSKEY_OFFER_HEADING,
  pollUntil,
  REAL_MONEY_ACKNOWLEDGEMENT,
  requireTokenInFolder,
  runStep,
  SIGN_IN_URL_TIMEOUT_MS,
  SUBMIT_BUTTON,
  trySignIn,
  withinLimit,
  writeFakeXdgOpen,
} from "./preconditions.js";

declare module "vitest" {
  export interface ProvidedContext {
    configHome: string;
    environment: E2EEnvironment;
    loginExit: number | null;
    signInFailure: string | null;
  }
}

const runLogout = (configHome: string) => startCli(["auth", "logout", "--output", "json"], { configHome, timeoutMs: LOGOUT_TIMEOUT_MS }).exited;

/** The text of `path` once it is not empty, polling every 250 ms; throws after `timeoutMs`. */
async function waitForFile(path: string, timeoutMs: number): Promise<string> {
  let text = "";
  const found = await pollUntil(async () => (text = await readFile(path, "utf8").catch(() => "")) !== "", { timeoutMs, intervalMs: 250 });
  if (!found) throw new Error("timed out");
  return text;
}

/** The first visible `selector` input or field labelled `label`, waiting up to 30 seconds for the page to render it. */
async function field(page: Page, selector: string, label: RegExp): Promise<Locator> {
  const input = page.locator(selector).or(page.getByLabel(label)).filter({ visible: true }).first();
  await input.waitFor({ state: "visible", timeout: FIELD_TIMEOUT_MS });
  return input;
}

/** Clicks the cookie banner's `Reject all` when it shows; a missing banner or a failed click is fine. */
async function rejectCookies(page: Page): Promise<void> {
  const reject = page.getByRole("button", { name: "Reject all", exact: true }).first();
  if (await reject.isVisible().catch(() => false)) await reject.click().catch(() => undefined);
}

/** The page's URL and title, for `stepOnPage`. */
const pageState = (page: Page) => async () => ({ url: page.url(), title: await page.title() });

async function submit(page: Page): Promise<void> {
  const named = page.getByRole("button", { name: SUBMIT_BUTTON }).first();
  if (await named.isVisible().catch(() => false)) await named.click();
  else await page.locator("button[type=submit], input[type=submit]").first().click();
}

/**
 * Signs in on `page` and accepts consent, each step within its own limit and all before `deadline`, the CLI's callback deadline;
 * `loginSucceeded` is whether `auth login` exited 0.
 */
async function signIn(page: Page, url: string, email: string, password: string, deadline: number, loginSucceeded: () => boolean): Promise<void> {
  const onPage = pageState(page);
  const inTime = <T>(start: () => Promise<T>) => beforeDeadline(deadline, start);
  await runStep("open sign-in page", () => inTime(() => page.goto(url)), onPage);
  await runStep(
    "fill email",
    () =>
      inTime(async () => {
        const input = await field(page, "input[type=email]", /e-?mail/i);
        await rejectCookies(page);
        await input.fill(email);
      }),
    onPage,
  );
  const passwordShown = await page
    .locator("input[type=password]")
    .first()
    .isVisible()
    .catch(() => false);
  if (!passwordShown) await runStep("submit email", () => inTime(() => submit(page)), onPage);
  await runStep("fill password", () => inTime(async () => (await field(page, "input[type=password]", /password/i)).fill(password)), onPage);
  await runStep("submit password", () => inTime(() => submit(page)), onPage);
  const offer = page.getByRole("heading", { name: PASSKEY_OFFER_HEADING }).first();
  const notNow = page.getByRole("button", { name: "Not now", exact: true }).first();
  const consent = page.getByRole("button", { name: CONSENT_BUTTON }).first();
  // The checkbox sits inside the `<label>` that holds the text, so only that checkbox has this label; a hidden copy doesn't count.
  const acknowledgement = page.getByLabel(REAL_MONEY_ACKNOWLEDGEMENT).and(page.locator("input[type=checkbox]")).filter({ visible: true });
  const signInField = page
    .locator("input[type=password], input[type=email]")
    .or(page.locator("input").and(page.getByLabel(/e-?mail|password/i)))
    .filter({ visible: true })
    .first();
  await runStep(
    "consent",
    () =>
      inTime(() =>
        acceptConsent(
          {
            url: () => page.url(),
            consentVisible: () => consent.isVisible(),
            signInFieldVisible: () => signInField.isVisible(),
            offerVisible: () => offer.isVisible(),
            clickNotNow: () => notNow.click(),
            acknowledge: async (until) => {
              // Playwright reads a timeout of 0 as no limit, so each wait gets at least 1 ms and nothing starts after `until`.
              const left = () => Math.max(1, until - Date.now());
              if ((await acknowledgement.count()) !== 1) return;
              if (await acknowledgement.isChecked({ timeout: left() })) return;
              if (Date.now() >= until) return;
              await acknowledgement.check({ timeout: left() });
            },
            clickConsent: () => consent.click(),
            callbackReached: () => loginSucceeded() || isCallbackPage(page.url()),
          },
          { timeoutMs: Math.min(CONSENT_TIMEOUT_MS, deadline - Date.now()), intervalMs: 500 },
        ),
      ),
    onPage,
  );
}

export default async function setup(project: TestProject): Promise<() => Promise<void>> {
  // Vite's module runner source-map hook passes a non-string `mod.meta.code` to `extractInlineSourceMap`, which throws a `charCodeAt` TypeError that breaks Playwright and hides setup errors.
  const prepareStackTrace = Error.prepareStackTrace;
  // @ts-expect-error -- @types/node types the hook as always set, but V8 leaves it undefined by default, which is the state wanted here.
  Error.prepareStackTrace = undefined;
  try {
    checkPackageCli(process.env);
    const distExists = existsSync(CLI_PATH);
    const build = await readBuildEnv(CLI_DIST);
    assertSignedInPreconditions({ platform: process.platform, env: process.env, distExists, build });
    await checkInstalledPackage(process.env);
    const environment = e2eEnvironment(process.env);
    const email = process.env.E2E_EMAIL as string;
    const password = process.env.E2E_PASSWORD as string;
    const userAgent = process.env.E2E_USER_AGENT as string;

    const folder = await mkdtemp(join(tmpdir(), "deriv-e2e-signed-in-"));
    const logout = makeTeardown(runLogout, folder);
    const teardown = async () => {
      try {
        await logout();
      } finally {
        Error.prepareStackTrace = prepareStackTrace;
      }
    };
    let browser: Browser | undefined;
    let context: BrowserContext | undefined;
    let login: StartedCli | undefined;
    let loginExit: number | null = null;
    const signInFailure = await trySignIn(
      async () => {
        const bin = join(folder, "bin");
        const urlFile = join(folder, "url");
        await runStep("fake xdg-open", async () => {
          await mkdir(bin);
          await writeFakeXdgOpen(bin, urlFile);
        });

        const deadline = Date.now() + CLI_CALLBACK_DEADLINE_MS;
        const started = startCli(["auth", "login", "--output", "json"], {
          configHome: folder,
          env: { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH ?? ""}` },
          timeoutMs: LOGIN_TIMEOUT_MS,
        });
        login = started;
        let loginCode: number | null | undefined;
        void started.exited.then((code) => (loginCode = code));

        const url = await runStep("sign-in URL", () => beforeDeadline(deadline, () => waitForFile(urlFile, SIGN_IN_URL_TIMEOUT_MS)));
        // These two end by their own limits long before the deadline, and leave nothing running when they fail.
        browser = await runStep("launch browser", () => chromium.launch({ headless: true, timeout: BROWSER_LAUNCH_TIMEOUT_MS }));
        const page = await runStep("open browser page", () =>
          withinLimit(async () => {
            context = await (browser as Browser).newContext({ userAgent });
            return context.newPage();
          }, BROWSER_PAGE_TIMEOUT_MS),
        );
        page.setDefaultTimeout(PAGE_TIMEOUT_MS);
        await signIn(page, url, email, password, deadline, () => loginCode === 0);

        loginExit = await started.exited;
        await runStep("callback", async () => {
          if (loginExit !== 0) throw new Error("auth login failed");
        });
        await runStep("close browser", async () => {
          await (context as BrowserContext).close();
          await (browser as Browser).close();
        });
        context = undefined;
        browser = undefined;

        await requireTokenInFolder(folder, runLogout);
      },
      async () => {
        login?.child.kill("SIGKILL");
        await context?.close().catch(() => undefined);
        await browser?.close().catch(() => undefined);
      },
    );
    project.provide("configHome", folder);
    project.provide("environment", environment);
    project.provide("loginExit", loginExit);
    project.provide("signInFailure", signInFailure);
    return teardown;
  } catch (setupError) {
    // Formats the stack while the hook is still cleared, so Vitest can print the setup's message.
    void (setupError as Error | undefined)?.stack;
    Error.prepareStackTrace = prepareStackTrace;
    throw setupError;
  }
}
