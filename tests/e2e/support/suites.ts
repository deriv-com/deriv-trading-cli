export type E2ESuite = "smoke" | "regression";

/** The signed-in files in the order they run: the demo account, then the real account, reusing the sign-in, then sign-out. */
export const SIGNED_IN_FILES = ["demo.e2e.ts", "real.e2e.ts", "sign-out.e2e.ts"] as const;

/** `path`'s place in `SIGNED_IN_FILES`, by file name; any other file after them. */
export function signedInOrder(path: string): number {
  const index = (SIGNED_IN_FILES as readonly string[]).indexOf(path.split(/[\\/]/).at(-1) ?? "");
  return index === -1 ? SIGNED_IN_FILES.length : index;
}

/** The signed-in tests a smoke run keeps, in the order they run; smoke and regression both run every public test. */
export const SMOKE_SIGNED_IN_TESTS = [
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
] as const;

/** The suite in `E2E_SUITE`; regression when it's unset or empty; throws on any other value. */
export function e2eSuite(env: NodeJS.ProcessEnv): E2ESuite {
  const name = env.E2E_SUITE || "regression";
  if (name === "smoke" || name === "regression") return name;
  throw new Error('E2E_SUITE must be "smoke" or "regression".');
}

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The pattern a run of `suite` matches full test names against: a smoke test's name, whole, after any suite names; none for regression. */
export function suiteNamePattern(suite: E2ESuite): RegExp | undefined {
  if (suite === "regression") return undefined;
  return new RegExp(`(?:^|\\s)(?:${SMOKE_SIGNED_IN_TESTS.map(escape).join("|")})$`);
}
