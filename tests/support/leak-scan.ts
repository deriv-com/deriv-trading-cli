export type Leak = { path: string; line: number; kind: "token" | "account-id" };

export const TOKEN = /(?<![A-Za-z0-9])(?:pat_|ory_at_)[A-Za-z0-9_-]{16,}|(?<![A-Za-z0-9])[Bb][Ee][Aa][Rr][Ee][Rr] [A-Za-z0-9._~+/=-]{20,}/;
export const ACCOUNT_ID = /(?<![A-Za-z0-9])[A-Z]{3}[0-9]{8}(?![0-9])/g;
export const PLACEHOLDER = /^[A-Z]{3}9000000[0-9]$/;
export const SKIPPED = ["schemas/", "tests/fixtures/schemas/"];

export const skipped = (path: string): boolean => path === "npm-shrinkwrap.json" || SKIPPED.some((prefix) => path.startsWith(prefix));

/** Where each file holds a token or a non-placeholder account ID, without the matched text. */
export function findLeaks(files: { path: string; text: string }[]): Leak[] {
  const leaks: Leak[] = [];
  for (const { path, text } of files) {
    if (skipped(path)) continue;
    text.split("\n").forEach((content, index) => {
      const line = index + 1;
      if (TOKEN.test(content)) leaks.push({ path, line, kind: "token" });
      const ids = content.match(ACCOUNT_ID) ?? [];
      if (ids.some((id) => !PLACEHOLDER.test(id))) leaks.push({ path, line, kind: "account-id" });
    });
  }
  return leaks;
}

export const format = (leaks: Leak[]): string => leaks.map(({ path, line, kind }) => `${path}:${line} (${kind})`).join("\n");
