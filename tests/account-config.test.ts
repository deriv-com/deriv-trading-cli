import { chmodSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import {
  DEFAULT_MAX_STAKE,
  INVALID_STAKE,
  NO_STAKE_LIMIT,
  UnreadableConfigError,
  checkConfigSavable,
  configPath,
  readSavedAccount,
  readTradeSettings,
  stakeLimitInEffect,
  writeDefaultAccount,
} from "../src/account-config.js";
import type { AuthContext } from "../src/context.js";
import { CliError } from "../src/errors.js";
import { testAuth } from "./support/cli.js";

const mode = (path: string) => statSync(path).mode & 0o777;
const posixModes = process.platform !== "win32";
const canDenyRead = posixModes && process.getuid?.() !== 0;

function thrown(run: () => unknown): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }
  return undefined;
}

describe("the saved default account", () => {
  test("[ACCT-006] writeDefaultAccount writes default_account to the staging build's config.staging.json", () => {
    const auth = testAuth();
    writeDefaultAccount(auth, "DOT90000001");
    expect(configPath(auth)).toBe(join(auth.configDir, "config.staging.json"));
    expect(JSON.parse(readFileSync(configPath(auth), "utf8"))).toEqual({ default_account: "DOT90000001" });
  });

  test("[ACCT-006] Published build file name: the production build saves to config.json with no environment name", () => {
    const auth = testAuth({ environment: "production" });
    writeDefaultAccount(auth, "DOT90000001");
    expect(configPath(auth)).toBe(join(auth.configDir, "config.json"));
    const text = readFileSync(configPath(auth), "utf8");
    expect(JSON.parse(text)).toEqual({ default_account: "DOT90000001" });
    expect(text).not.toMatch(/production|staging/);
  });

  test("[ACCT-006] writeDefaultAccount leaves the other build's file unchanged", () => {
    const auth = testAuth();
    const published = join(auth.configDir, "config.json");
    writeFileSync(published, JSON.stringify({ default_account: "ROT1" }));
    writeDefaultAccount(auth, "DOT90000001");
    expect(JSON.parse(readFileSync(published, "utf8"))).toEqual({ default_account: "ROT1" });
    expect(JSON.parse(readFileSync(configPath(auth), "utf8"))).toEqual({ default_account: "DOT90000001" });
  });

  test("[ACCT-006] writeDefaultAccount refuses a file that isn't valid JSON and leaves it unchanged", () => {
    const auth = testAuth();
    writeFileSync(configPath(auth), "not json");
    expect(() => writeDefaultAccount(auth, "DOT90000001")).toThrow(UnreadableConfigError);
    expect(() => checkConfigSavable(auth)).toThrow(UnreadableConfigError);
    expect(readFileSync(configPath(auth), "utf8")).toBe("not json");
    writeFileSync(configPath(auth), "[]");
    expect(() => checkConfigSavable(auth)).not.toThrow();
  });

  test("[ACCT-006] readSavedAccount returns no ID with no file or no default_account, and the saved ID with one", () => {
    const auth = testAuth();
    expect(readSavedAccount(auth)).toEqual({ id: undefined });
    writeFileSync(join(auth.configDir, "config.json"), JSON.stringify({ default_account: "ROT1" }));
    expect(readSavedAccount(auth)).toEqual({ id: undefined });
    writeFileSync(configPath(auth), JSON.stringify({ real_trading: true }));
    expect(readSavedAccount(auth)).toEqual({ id: undefined });
    writeDefaultAccount(auth, "ROT90000002");
    expect(readSavedAccount(auth)).toEqual({ id: "ROT90000002" });
  });

  test("[ACCT-006] readSavedAccount names the path of a file that isn't an object or whose default_account isn't a string", () => {
    const cases: [string, string][] = [
      ["not json", "json"],
      ["[]", "shape"],
      ["null", "shape"],
      ['"DOT1"', "shape"],
      ['{"default_account":5}', "shape"],
      ['{"default_account":null}', "shape"],
      ['{"default_account":{}}', "shape"],
    ];
    for (const [text, problem] of cases) {
      const auth = testAuth();
      writeFileSync(configPath(auth), text);
      expect(readSavedAccount(auth), text).toEqual({ unreadablePath: configPath(auth), problem });
    }
  });

  test("[ACCT-006] readSavedAccount ignores keys it doesn't know and CLI-4's per-environment entries", () => {
    const cases: [string, string | undefined][] = [
      ['{"default_account":"DOT1","settings":{}}', "DOT1"],
      ['{"staging":{"account":"DOT1"}}', undefined],
      ['{"real_trading":"yes","max_stake":5}', undefined],
    ];
    for (const [text, id] of cases) {
      const auth = testAuth();
      writeFileSync(configPath(auth), text);
      expect(readSavedAccount(auth), text).toEqual({ id });
    }
  });

  test("[ACCT-006] writeDefaultAccount keeps every other key", () => {
    const auth = testAuth();
    writeFileSync(configPath(auth), JSON.stringify({ default_account: "ROT1", settings: {} }));
    writeDefaultAccount(auth, "DOT1");
    expect(JSON.parse(readFileSync(configPath(auth), "utf8"))).toEqual({ default_account: "DOT1", settings: {} });
    writeFileSync(configPath(auth), JSON.stringify({ default_account: "DOT90000001", real_trading: true, max_stake: "100.00" }));
    writeDefaultAccount(auth, "ROT90000002");
    expect(JSON.parse(readFileSync(configPath(auth), "utf8"))).toEqual({ default_account: "ROT90000002", real_trading: true, max_stake: "100.00" });
  });

  test("[ACCT-006] writeDefaultAccount replaces only a non-string default_account and keeps every other key", () => {
    const cases: [unknown, Record<string, unknown>][] = [
      [{ default_account: 5 }, { default_account: "DOT1" }],
      [
        { default_account: null, real_trading: ["ROT1"] },
        { default_account: "DOT1", real_trading: ["ROT1"] },
      ],
      [
        { settings: { a: 1 }, default_account: { id: "x" } },
        { settings: { a: 1 }, default_account: "DOT1" },
      ],
    ];
    for (const [before, after] of cases) {
      const auth = testAuth();
      writeFileSync(configPath(auth), JSON.stringify(before));
      expect(readSavedAccount(auth)).toEqual({ unreadablePath: configPath(auth), problem: "shape" });
      writeDefaultAccount(auth, "DOT1");
      expect(JSON.parse(readFileSync(configPath(auth), "utf8")), JSON.stringify(before)).toEqual(after);
      expect(readSavedAccount(auth)).toEqual({ id: "DOT1" });
    }
  });

  test("[ACCT-006] writeDefaultAccount replaces a file that isn't a JSON object", () => {
    for (const text of ["[]", '[{"default_account":"DOT0"}]', "null", '"DOT0"', "5"]) {
      const auth = testAuth();
      writeFileSync(configPath(auth), text);
      writeDefaultAccount(auth, "DOT1");
      expect(JSON.parse(readFileSync(configPath(auth), "utf8")), text).toEqual({ default_account: "DOT1" });
    }
  });

  test("[ACCT-006] a config file that is a directory is unreadable, without the file system's message", () => {
    const auth = testAuth();
    mkdirSync(configPath(auth));
    expect(readSavedAccount(auth)).toEqual({ unreadablePath: configPath(auth), problem: "read" });
  });

  test.skipIf(!canDenyRead)("[ACCT-006] a config file with mode 000 is unreadable, and writeDefaultAccount replaces it", () => {
    const auth = testAuth();
    writeFileSync(configPath(auth), JSON.stringify({ default_account: "ROT1" }));
    chmodSync(configPath(auth), 0o000);
    expect(readSavedAccount(auth)).toEqual({ unreadablePath: configPath(auth), problem: "read" });
    writeDefaultAccount(auth, "DOT90000001");
    expect(JSON.parse(readFileSync(configPath(auth), "utf8"))).toEqual({ default_account: "DOT90000001" });
  });

  test("[ACCT-006] readSavedAccount covers a missing, valid, non-JSON and wrongly shaped file", () => {
    const auth = testAuth();
    expect(readSavedAccount(auth)).toEqual({ id: undefined });
    writeFileSync(configPath(auth), JSON.stringify({ default_account: "DOT1" }));
    expect(readSavedAccount(auth)).toEqual({ id: "DOT1" });
    for (const [text, problem] of [
      ["not json", "json"],
      ["[]", "shape"],
    ] as const) {
      writeFileSync(configPath(auth), text);
      expect(readSavedAccount(auth), text).toEqual({ unreadablePath: configPath(auth), problem });
    }
  });

  test("[ACCT-006] writeDefaultAccount fails with exit 1 naming the path when a directory is in the file's place", () => {
    const auth = testAuth();
    mkdirSync(join(configPath(auth), "inside"), { recursive: true });
    const error = thrown(() => writeDefaultAccount(auth, "DOT90000001"));
    expect(error).toBeInstanceOf(CliError);
    expect((error as CliError).exitCode).toBe(1);
    expect((error as CliError).message).toBe(
      `The CLI can't save the config file ${configPath(auth)}. Delete it, then run \`deriv accounts use\` again.`,
    );
  });

  const unreadableMessage = (auth: AuthContext) => {
    const read = readSavedAccount(auth);
    if (!("unreadablePath" in read)) throw new Error("Expected an unreadable file.");
    return new UnreadableConfigError(read.unreadablePath, read.problem).message;
  };

  test("[ACCT-006] JSON syntax error keeps the settings: the message says to fix the file and to delete it only as a last resort", () => {
    const auth = testAuth();
    writeFileSync(configPath(auth), '{"default_account":"ROT90000002" "real_trading":true}');
    const message = unreadableMessage(auth);
    expect(message).toBe(
      `The config file ${configPath(auth)} isn't valid JSON (look for a missing comma or quote). Fix it and keep your settings, such as "real_trading"; delete it only as a last resort, then run \`deriv accounts use\` again.`,
    );
    expect(message).not.toMatch(/^Delete/);
  });

  test("[ACCT-006] a wrongly shaped file says it isn't in the expected shape", () => {
    const auth = testAuth();
    writeFileSync(configPath(auth), '{"default_account":5}');
    expect(unreadableMessage(auth)).toContain(
      `The config file ${configPath(auth)} isn't in the expected shape: one JSON object, with "default_account" as an account ID in quotes. Fix it`,
    );
  });

  test("[ACCT-006] a directory in the file's place says it can't be read, without EISDIR", () => {
    const auth = testAuth();
    mkdirSync(configPath(auth));
    const message = unreadableMessage(auth);
    expect(message).toMatch(new RegExp(`^The config file ${configPath(auth).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} can't be read\\. Fix it`));
    expect(message).not.toContain("EISDIR");
  });

  test.skipIf(!posixModes)("[ACCT-006] the config file is mode 0600 in a 0700 folder", () => {
    const auth = testAuth();
    auth.configDir = join(auth.configDir, "deriv");
    writeDefaultAccount(auth, "DOT90000001");
    expect(mode(auth.configDir)).toBe(0o700);
    expect(mode(configPath(auth))).toBe(0o600);
  });
});

describe("the trade settings", () => {
  const settingsFrom = (file: unknown, environment: "staging" | "production" = "staging") => {
    const auth = testAuth({ environment });
    if (file !== undefined) writeFileSync(configPath(auth), typeof file === "string" ? file : JSON.stringify(file));
    return { auth, settings: readTradeSettings(auth) };
  };

  const perAccountCases: [string, unknown, true | string[] | false][] = [
    ["true", true, true],
    ['["ROT90000002"]', ["ROT90000002"], ["ROT90000002"]],
    ["[]", [], false],
    ["false", false, false],
    ['"true"', "true", false],
    ["1", 1, false],
    ['["ROT90000002", 5]', ["ROT90000002", 5], false],
    ["unset", undefined, false],
  ];

  for (const [key, field] of [
    ["real_trading", "realTrading"],
    ["allow_real_with_yes", "allowRealWithYes"],
  ] as const) {
    for (const [name, value, listed] of perAccountCases) {
      const expected = key === "allow_real_with_yes" && value === undefined ? true : listed;
      test(`[TSAF-004] ${key} ${name} reads as ${JSON.stringify(expected)}`, () => {
        const { auth, settings } = settingsFrom(value === undefined ? {} : { [key]: value });
        expect(settings).toMatchObject({ [field]: expected, path: configPath(auth) });
      });
    }
  }

  test("[TSAF-004] max_stake: a plain decimal string is kept, unset is undefined, false is no limit, any other shape is invalid", () => {
    expect(settingsFrom({ max_stake: "50.00" }).settings).toMatchObject({ maxStake: "50.00" });
    expect(settingsFrom({}).settings).toMatchObject({ maxStake: undefined });
    expect(settingsFrom({ max_stake: false }).settings).toMatchObject({ maxStake: NO_STAKE_LIMIT });
    for (const value of ["-1", "1e3", "050", "", "5.", "false", null, true, -1]) {
      expect(settingsFrom({ max_stake: value }).settings, JSON.stringify(value)).toMatchObject({ maxStake: INVALID_STAKE });
    }
  });

  test("[TSAF-003] the stake limit in effect is the amount, the default when unset, no limit or invalid", () => {
    expect(stakeLimitInEffect("50.00")).toBe("50.00");
    expect(stakeLimitInEffect(undefined)).toBe(DEFAULT_MAX_STAKE);
    expect(stakeLimitInEffect(NO_STAKE_LIMIT)).toBe(NO_STAKE_LIMIT);
    expect(stakeLimitInEffect(INVALID_STAKE)).toBe(INVALID_STAKE);
  });

  test("[TSAF-004] no file means real-money trading off, --yes on and the default stake limit", () => {
    const { auth, settings } = settingsFrom(undefined);
    expect(settings).toEqual({
      realTrading: false,
      allowRealWithYes: true,
      maxStake: undefined,
      path: configPath(auth),
      exists: false,
      problems: {},
    });
  });

  test("[TSAF-004] a staging build ignores the published build's config.json", () => {
    const auth = testAuth();
    writeFileSync(join(auth.configDir, "config.json"), JSON.stringify({ real_trading: true, allow_real_with_yes: true }));
    expect(readTradeSettings(auth)).toMatchObject({ realTrading: false, allowRealWithYes: true });
    writeFileSync(join(auth.configDir, "config.json"), JSON.stringify({ allow_real_with_yes: false }));
    expect(readTradeSettings(auth)).toMatchObject({ allowRealWithYes: true });
  });

  test("[TSAF-004] only a missing allow_real_with_yes is on; a value written in the file never turns it on by mistake", () => {
    expect(settingsFrom({}).settings).toMatchObject({ allowRealWithYes: true, problems: {} });
    expect(settingsFrom({ allow_real_with_yes: null }).settings).toMatchObject({ allowRealWithYes: false });
    for (const value of [false, [], "yes", "true", 1]) {
      expect(settingsFrom({ allow_real_with_yes: value }).settings, JSON.stringify(value)).toMatchObject({ allowRealWithYes: false });
    }
    expect(settingsFrom({ allow_real_with_yes: "yes" }).settings).toMatchObject({ problems: { allow_real_with_yes: expect.any(String) } });
  });

  test("[TSAF-004] a file that can't be read or isn't the saved shape gives its path", () => {
    for (const [text, problem] of [
      ["not json", "json"],
      ["[]", "shape"],
      ['{"default_account":5,"real_trading":true}', "shape"],
    ] as const) {
      const { auth, settings } = settingsFrom(text);
      expect(settings, text).toEqual({ unreadablePath: configPath(auth), problem });
    }
    const auth = testAuth();
    mkdirSync(configPath(auth));
    expect(readTradeSettings(auth)).toEqual({ unreadablePath: configPath(auth), problem: "read" });
  });

  test("[TSAF-004] max_stake as a JSON number keeps its digits; 1e3 and true are invalid", () => {
    expect(settingsFrom('{"max_stake":1000.00}').settings).toMatchObject({ maxStake: "1000.00" });
    expect(settingsFrom('{"max_stake":50}').settings).toMatchObject({ maxStake: "50" });
    for (const text of ['{"max_stake":1e3}', '{"max_stake":true}', '{"max_stake":-1}']) {
      expect(settingsFrom(text).settings, text).toMatchObject({ maxStake: INVALID_STAKE });
    }
  });

  test('[TSAF-004] deriv accounts use keeps "max_stake":1000.00 as written', () => {
    const auth = testAuth();
    writeFileSync(configPath(auth), '{"default_account":"DOT90000001","max_stake":1000.00}');
    writeDefaultAccount(auth, "ROT90000002");
    const text = readFileSync(configPath(auth), "utf8");
    expect(text).toMatch(/"max_stake": ?1000\.00\b/);
    expect(text).toContain('"default_account": "ROT90000002"');
  });

  const problemCases: [string, string, RegExp | undefined][] = [
    ["real_trading", '"true"', /^Use true or a list of account IDs; "true" in quotes is text.*real_trading is off/],
    ["real_trading", "5", /^Use true or a list of account IDs in quotes, such as \["ROT90000002"\].*real_trading is off/],
    ["real_trading", '["ROT1", 5]', /^Use true or a list of account IDs in quotes, such as \["ROT90000002"\].*real_trading is off/],
    ["allow_real_with_yes", '"true"', /^Use true or a list of account IDs; "true" in quotes is text.*allow_real_with_yes is off/],
    ["max_stake", '"false"', /^Write false without quotes to remove the limit; "false" in quotes is text.*refused/],
    ["max_stake", '"-1"', /^Write an amount such as 1000\.00 or "1000\.00", or false for no limit.*refused/],
    ["real_trading", "false", undefined],
    ["allow_real_with_yes", "[]", undefined],
    ["max_stake", "false", undefined],
    ["max_stake", "1000.00", undefined],
  ];
  for (const [key, value, expected] of problemCases) {
    test(`[CFG-004] ${key} ${value} ${expected ? "has a problem that explains it" : "has no problem"}`, () => {
      const read = settingsFrom(`{"${key}":${value}}`).settings;
      if ("unreadablePath" in read) throw new Error("Unreadable settings.");
      const problem = read.problems[key as keyof typeof read.problems];
      if (expected === undefined) return void expect(problem).toBeUndefined();
      expect(problem).toMatch(expected);
      expect(problem?.trim().split(/(?<=\.)\s+/)).toHaveLength(1);
    });
  }

  test("[TSAF-004] deriv accounts use keeps real_trading, allow_real_with_yes and max_stake", () => {
    const auth = testAuth();
    const kept = { real_trading: ["ROT90000002"], allow_real_with_yes: true, max_stake: "50.00" };
    writeFileSync(configPath(auth), JSON.stringify({ default_account: "DOT90000001", ...kept }));
    writeDefaultAccount(auth, "ROT90000002");
    expect(JSON.parse(readFileSync(configPath(auth), "utf8"))).toEqual({ default_account: "ROT90000002", ...kept });
  });
});
