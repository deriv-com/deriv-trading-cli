// Offline guard that keeps tokens and real-looking account IDs out of tracked files.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import { findLeaks, format, skipped } from "./support/leak-scan.js";

const root = fileURLToPath(new URL("../", import.meta.url));

const pat = "pat_" + "a1B2_-".repeat(4);
const oryToken = "ory_at_" + "Z9".repeat(10);
const bearer = "Bearer " + "abc.DEF~+/=".repeat(3);
const realId = "ROT" + "12345678";
const file = (text: string, path = "docs/example.md") => [{ path, text }];

describe("[PRS-004] the token scan", () => {
  test("[PRS-004] finds a PAT on its line without echoing it", () => {
    const leaks = findLeaks(file(`one\ntwo\nDERIV_TOKEN=${pat}\n`));
    expect(leaks).toEqual([{ path: "docs/example.md", line: 3, kind: "token" }]);
    expect(format(leaks)).toBe("docs/example.md:3 (token)");
    expect(format(leaks)).not.toContain(pat);
  });

  test("[PRS-004] finds an ory_at_ token and a Bearer token", () => {
    expect(findLeaks(file(`a ${oryToken}\nAuthorization: ${bearer}`))).toEqual([
      { path: "docs/example.md", line: 1, kind: "token" },
      { path: "docs/example.md", line: 2, kind: "token" },
    ]);
  });

  test("[PRS-004] finds a token after a word character without echoing it", () => {
    const leaks = findLeaks(file(`one\naccess_${pat}\ntoken_${oryToken}\n`));
    expect(leaks).toEqual([
      { path: "docs/example.md", line: 2, kind: "token" },
      { path: "docs/example.md", line: 3, kind: "token" },
    ]);
    expect(format(leaks)).not.toContain(pat);
    expect(format(leaks)).not.toContain(oryToken);
  });

  test("[PRS-004] finds a Bearer token in any casing without echoing it", () => {
    const body = "abc.DEF~+/=".repeat(3).slice(0, 24);
    const leaks = findLeaks(file(`authorization: bearer ${body}\nAUTHORIZATION: BEARER ${body}\n`));
    expect(leaks).toEqual([
      { path: "docs/example.md", line: 1, kind: "token" },
      { path: "docs/example.md", line: 2, kind: "token" },
    ]);
    expect(format(leaks)).not.toContain(body);
  });

  test("[PRS-004] finds a Bearer token after an underscore without echoing it", () => {
    const body = "abc.DEF~+/=".repeat(3).slice(0, 24);
    const leaks = findLeaks(file(`one\nx_Bearer ${body}\nxBearer ${body}\n`));
    expect(leaks).toEqual([{ path: "docs/example.md", line: 2, kind: "token" }]);
    expect(format(leaks)).not.toContain(body);
  });

  test("[PRS-004] ignores a templated Bearer and a short PAT", () => {
    const templated = "Authorization: Bearer $" + "{token}";
    const lower = "authorization: bearer $" + "{token}";
    expect(findLeaks(file(`${templated}\nBearer <token>\n${lower}\nbearer <token>\n${"pat_" + "a".repeat(8)}`))).toEqual([]);
  });
});

describe("[PRS-005] the account ID scan", () => {
  test("[PRS-005] finds a non-placeholder ID without echoing it", () => {
    const leaks = findLeaks(file(`header\nloginid: ${realId}`, "tests/x.test.ts"));
    expect(leaks).toEqual([{ path: "tests/x.test.ts", line: 2, kind: "account-id" }]);
    expect(format(leaks)).not.toContain(realId);
  });

  test("[PRS-005] finds an ID next to an underscore without echoing it", () => {
    const leaks = findLeaks(file(`loginid_${realId}\nok\n${realId}_x`));
    expect(leaks).toEqual([
      { path: "docs/example.md", line: 1, kind: "account-id" },
      { path: "docs/example.md", line: 3, kind: "account-id" },
    ]);
    expect(format(leaks)).not.toContain(realId);
  });

  test("[PRS-005] ignores placeholders, longer words and lower-case IDs", () => {
    const text = ["ROT90000002", "DOT90000001", "ROT90000008", "ROTX" + "123456789", "rot" + "12345678"].join(" ");
    expect(findLeaks(file(text))).toEqual([]);
  });
});

test.each(["npm-shrinkwrap.json", "schemas/deriv-api-v2/rest/accounts.json", "tests/fixtures/schemas/x.json"])(
  "[PRS-004][PRS-005] skips %s",
  (path) => {
    expect(findLeaks(file(`${pat} ${realId}`, path))).toEqual([]);
  },
);

test("[PRS-004][PRS-005] tracked files hold no token or real-looking account ID", () => {
  const paths = execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8" })
    .split("\0")
    .filter((path) => path !== "" && !skipped(path));
  const files = paths.map((path) => ({ path, text: readFileSync(`${root}${path}`, "utf8") }));
  const leaks = findLeaks(files);
  expect(leaks, format(leaks)).toEqual([]);
});
