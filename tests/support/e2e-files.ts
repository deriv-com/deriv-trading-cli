import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { REPO_ROOT } from "../e2e/support/cli.js";
import { testTitles } from "../e2e/support/scenarios.js";
import { SIGNED_IN_FILES } from "../e2e/support/suites.js";

/** Every file under `folder`, as a repo-relative path with forward slashes. */
export function filesUnder(folder: string): string[] {
  return readdirSync(join(REPO_ROOT, folder), { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => relative(REPO_ROOT, join(entry.parentPath, entry.name)).split(sep).join("/"));
}

/** Every `*.e2e.ts` file under `folder`. */
export function e2eFiles(folder = "tests/e2e"): string[] {
  return filesUnder(folder).filter((file) => file.endsWith(".e2e.ts"));
}

/** The signed-in `*.e2e.ts` files, in the order they run. */
export function signedInFiles(): string[] {
  return SIGNED_IN_FILES.map((name) => `tests/e2e/signed-in/${name}`);
}

/** The literal test titles in `files`; throws naming the file when a title isn't a plain string literal. */
export function titlesIn(files: string[]): string[] {
  return files.flatMap((file) =>
    testTitles(readFileSync(resolve(REPO_ROOT, file), "utf8")).map((title) => {
      if (title === undefined) throw new Error(`${file} has a test title that isn't a plain string literal`);
      return title;
    }),
  );
}
