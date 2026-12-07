import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { check, checkExit } from "./check.js";
import { CLI_PATH, CLI_TIMEOUT_MS, runCli, withConfigHome, type CliResult } from "./cli.js";

/** The longest the package check takes: `deriv --version` through `node` and the bin on its own. */
export const PACKAGE_CHECK_MS = 2 * CLI_TIMEOUT_MS;

/** The `version` in the `package.json` of the package whose `dist/cli.js` is `cliFile`, or `undefined` when it can't be read. */
export async function packageVersion(cliFile: string): Promise<string | undefined> {
  try {
    const manifest = JSON.parse(await readFile(join(dirname(dirname(cliFile)), "package.json"), "utf8")) as { version?: unknown };
    return typeof manifest.version === "string" ? manifest.version : undefined;
  } catch {
    return undefined;
  }
}

/** Runs `bin` itself, not through `node`, with `args`, so its shebang and exec bit are tested; a run that can't start has code `null`. */
export const runBin = (bin: string, args: string[], configHome: string): Promise<CliResult> => runCli(args, { configHome, command: [bin] });

/** Fails, naming only the check and never a version, unless the package of `cliFile`, `deriv --version` through `node` and the bin run on its own all give `expected`. */
export async function checkPackageVersion(
  expected: string,
  cliFile: string,
  printVersion: () => Promise<CliResult>,
  printBinVersion: () => Promise<CliResult>,
): Promise<void> {
  const label = "deriv --version";
  check(label, "the installed package is package_version", (await packageVersion(cliFile)) === expected);
  const result = await printVersion();
  checkExit(label, result, 0);
  check(label, "the version printed is package_version", result.stdout.trim() === expected);
  const bin = await printBinVersion();
  check(label, "the installed deriv runs on its own", bin.code === 0);
  check(label, "the installed deriv prints package_version", bin.stdout.trim() === expected);
}

/** Fails when `E2E_PACKAGE_VERSION` is set and `E2E_CLI` isn't, so a run never tests the source build in its place. */
export function checkPackageCli(env: NodeJS.ProcessEnv): void {
  if (env.E2E_PACKAGE_VERSION) check("deriv --version", "E2E_CLI is set for package_version", Boolean(env.E2E_CLI));
}

/** With `E2E_PACKAGE_VERSION` set, checks `E2E_CLI` is set and the CLI the suites run is that version of the published package. */
export async function checkInstalledPackage(env: NodeJS.ProcessEnv): Promise<void> {
  const expected = env.E2E_PACKAGE_VERSION;
  if (!expected) return;
  checkPackageCli(env);
  const bin = env.E2E_CLI as string;
  await withConfigHome((configHome) =>
    checkPackageVersion(
      expected,
      CLI_PATH,
      () => runCli(["--version"], { configHome }),
      () => runBin(bin, ["--version"], configHome),
    ),
  );
}
