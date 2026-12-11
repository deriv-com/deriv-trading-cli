import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

/** Every file under `dir`, keyed by its path relative to `dir`, with its mtime and base64 contents. */
export const snapshot = (dir: string): Record<string, { mtimeMs: number; contents: string }> =>
  Object.fromEntries(
    (readdirSync(dir, { recursive: true }) as string[])
      .filter((file) => statSync(join(dir, file)).isFile())
      .map((file) => [file, { mtimeMs: statSync(join(dir, file)).mtimeMs, contents: readFileSync(join(dir, file), "base64") }]),
  );
