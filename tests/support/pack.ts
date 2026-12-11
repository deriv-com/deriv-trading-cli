import { execFileSync } from "node:child_process";
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));

/** A temporary copy of `source` holding what npm packs (top-level files, `"files"` paths, `main` and `bin` targets), with no `prepack`, `prepare` or `postpack` script; throws on a missing `"files"` entry; the caller removes it. */
export function copyForPack(source = repoRoot): string {
  const copy = mkdtempSync(join(tmpdir(), "deriv-pack-"));
  try {
    for (const entry of readdirSync(source, { withFileTypes: true })) {
      if (entry.isFile()) copyFileSync(join(source, entry.name), join(copy, entry.name));
    }
    const pkg = JSON.parse(readFileSync(join(source, "package.json"), "utf8")) as {
      files?: string[];
      main?: string;
      bin?: string | Record<string, string>;
      scripts?: Record<string, string>;
    };
    for (const path of pkg.files ?? []) {
      if (!existsSync(join(source, path))) throw new Error(`The "files" entry "${path}" does not exist in ${source}.`);
      cpSync(join(source, path), join(copy, path), { recursive: true });
    }
    const bins = typeof pkg.bin === "string" ? [pkg.bin] : Object.values(pkg.bin ?? {});
    for (const target of [...(pkg.main ? [pkg.main] : []), ...bins]) {
      const dest = join(copy, target);
      if (!existsSync(join(source, target)) || existsSync(dest)) continue;
      mkdirSync(dirname(dest), { recursive: true });
      cpSync(join(source, target), dest);
    }
    if (pkg.scripts) for (const script of ["prepack", "prepare", "postpack"]) delete pkg.scripts[script];
    writeFileSync(join(copy, "package.json"), JSON.stringify(pkg, null, 2));
    return copy;
  } catch (error) {
    rmSync(copy, { recursive: true, force: true });
    throw error;
  }
}

/** The paths `npm pack` would put in the package at `source`, packed from a temporary copy so no lifecycle script touches `source`. */
export function packedPaths(source = repoRoot): string[] {
  const copy = copyForPack(source);
  try {
    const [packed] = JSON.parse(execFileSync("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], { cwd: copy, encoding: "utf8" })) as {
      files: { path: string }[];
    }[];
    return packed?.files.map((file) => file.path) ?? [];
  } finally {
    rmSync(copy, { recursive: true, force: true });
  }
}
