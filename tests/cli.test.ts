import { readFileSync } from "node:fs";
import { InvalidArgumentError, type Command } from "commander";
import { afterEach, describe, expect, test, vi } from "vitest";
import { CliError, reportError } from "../src/errors.js";
import { ExitCode } from "../src/exit-codes.js";
import { REFUSED_401, REFUSED_403 } from "../src/gateway.js";
import { resolveFormat } from "../src/output.js";
import { createProgram, MORE_HELP, run } from "../src/program.js";
import { BUILT_IN_SAFETY } from "../src/trade-safety.js";
import { closeAccountServers, startAccountServers, STORED_TOKEN, writeConfig } from "./support/accounts.js";
import { cli as runWithContext, startCli, testAuth } from "./support/cli.js";
import { json, startHttpStub, type HttpStub } from "./support/http-stub.js";
import { memoryKeychain } from "./support/keychain.js";
import { FORMATS, HOLDS_SECRET } from "./support/leaks.js";
import { replyWith, startStub, type WsStub } from "./support/ws-stub.js";

const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
  version: string;
};

async function cli(argv: string[], isTTY = true, columns?: number) {
  let stdout = "";
  let stderr = "";
  const code = await run(argv, {
    stdout: { write: (text: string) => (stdout += text) },
    stderr: { write: (text: string) => (stderr += text) },
    isTTY,
    columns: () => columns,
  });
  return { code, stdout, stderr };
}

/** Runs the program with a command `extend` adds, reporting errors as `run` does. */
async function withCommand(argv: string[], extend: (program: Command) => void) {
  let stdout = "";
  let stderr = "";
  const io = { stdout: { write: (text: string) => (stdout += text) }, stderr: { write: (text: string) => (stderr += text) }, isTTY: false };
  const resolved = resolveFormat(argv, io.isTTY);
  const program = createProgram(io, resolved);
  extend(program);
  let code = 0;
  try {
    await program.parseAsync(argv, { from: "user" });
  } catch (error) {
    code = reportError(error, resolved.format, io);
  }
  return { code, stdout, stderr };
}

describe("version", () => {
  test("[CLE-002] prints the plain version in a terminal", async () => {
    expect(await cli(["--version"])).toEqual({ code: 0, stdout: `${version}\n`, stderr: "" });
  });

  test("[CLE-002] prints the version as JSON with --output json", async () => {
    const result = await cli(["--version", "--output", "json"]);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ version });
  });

  test("[CLE-002] takes -v as a short form of --version", async () => {
    expect(await cli(["-v"])).toEqual({ code: 0, stdout: `${version}\n`, stderr: "" });
    const result = await cli(["-v", "--output", "json"]);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ version });
  });

  test("[CLE-002] prints the plain version when piped with no --output", async () => {
    for (const flag of ["--version", "-v"]) {
      expect(await cli([flag], false)).toEqual({ code: 0, stdout: `${version}\n`, stderr: "" });
    }
  });

  test("[CLE-002] prints the plain version with --output table", async () => {
    expect(await cli(["--version", "--output", "table"], false)).toEqual({ code: 0, stdout: `${version}\n`, stderr: "" });
  });

  test("[CLE-002] prints the version as JSON when piped with --output json or ndjson", async () => {
    const json = await cli(["--version", "--output", "json"], false);
    expect(json).toEqual({ code: 0, stdout: `${JSON.stringify({ version }, null, 2)}\n`, stderr: "" });
    const ndjson = await cli(["-v", "--output", "ndjson"], false);
    expect(ndjson).toEqual({ code: 0, stdout: `{"version":"${version}"}\n`, stderr: "" });
  });
});

describe("help", () => {
  test("[CLE-003] prints text help with the usage line and options", async () => {
    for (const flag of ["--help", "-h"]) {
      const result = await cli([flag]);
      expect(result.code).toBe(0);
      expect(result.stderr).toBe("");
      for (const text of ["Usage: deriv", "--output", "-v, --version", "--help"]) {
        expect(result.stdout).toContain(text);
      }
    }
  });

  test("[CLE-003] prints JSON help with --output json", async () => {
    const result = await cli(["--help", "--output", "json"]);
    expect(result.code).toBe(0);
    const help = JSON.parse(result.stdout);
    expect(Object.keys(help)).toEqual(["name", "description", "usage", "options", "commands", "more_help", "safety"]);
    expect(help.name).toBe("deriv");
    expect(help.more_help).toBe(MORE_HELP);
    expect(help.options).toContainEqual({ flags: "--output <format>", description: expect.any(String) });
    expect(help.options).toContainEqual({ flags: "-v, --version", description: expect.any(String) });
    for (const option of help.options) {
      expect(option).toEqual({ flags: expect.any(String), description: expect.any(String) });
    }
  });

  test("[TSAF-010] text help ends with the built-in safety paragraph", async () => {
    const result = await cli(["--help"]);
    expect(result.code).toBe(0);
    expect(result.stdout.endsWith("\n")).toBe(true);
    const lines = result.stdout.trimEnd().split("\n");
    const paragraph = lines.slice(lines.indexOf("Built-in safety:") + 1);
    expect(paragraph.length).toBeGreaterThan(1);
    expect(paragraph.every((line) => /^ {2}\S/.test(line))).toBe(true);
    expect(paragraph.map((line) => line.trim()).join(" ")).toBe(BUILT_IN_SAFETY);
    expect(BUILT_IN_SAFETY).toBe(
      "Real-money trading is off until you turn it on. Each real trade, and each stake in an automated run, is capped at 500.00 in the account's currency by default. The limit applies to each stake. When a run has a stop loss, Deriv stops it once the loss reaches that threshold. The last stake can take the loss above it. An automated run keeps trading on Deriv's server until it stops or you stop it, even if you close the terminal. Run `deriv config list` to see these settings.",
    );
  });

  test("[TSAF-010] structured root help includes the built-in safety paragraph", async () => {
    for (const result of [await cli(["--help", "--output", "json"]), await cli(["--help", "--output", "ndjson"]), await cli(["--help"], false)]) {
      expect(result.code).toBe(0);
      expect(JSON.parse(result.stdout).safety).toBe(BUILT_IN_SAFETY);
    }
    const subcommand = await cli(["trade", "--help", "--output", "json"]);
    expect(JSON.parse(subcommand.stdout)).not.toHaveProperty("safety");
  });

  test("[CLE-008] no line of the table help is longer than 80 by default", async () => {
    const result = await cli(["--help", "--output", "table"], false);
    expect(result.code).toBe(0);
    const lines = result.stdout.split("\n");
    expect(lines.filter((line) => line.length > 80)).toEqual([]);
    expect(
      lines
        .slice(lines.indexOf("Built-in safety:") + 1)
        .filter(Boolean)
        .every((line) => line.startsWith("  ")),
    ).toBe(true);
  });

  test("[CLE-008] no line of `deriv auto --help` is longer than 80 by default", async () => {
    const result = await cli(["auto", "--help", "--output", "table"], false);
    expect(result.code).toBe(0);
    expect(result.stdout.split("\n").filter((line) => line.length > 80)).toEqual([]);
  });

  test("[CLE-003] text help points to each command's help before the safety paragraph", async () => {
    const result = await cli(["--help", "--output", "table"]);
    const joined = result.stdout.replace(/\n(?=\S)/g, " ");
    const line = joined.indexOf(MORE_HELP);
    expect(line).toBeGreaterThan(result.stdout.indexOf("Commands:"));
    expect(line).toBeLessThan(joined.indexOf("Built-in safety:"));
  });

  test("[CLE-007] group help ends with the per-command help line", async () => {
    const group = await cli(["trade", "--help", "--output", "table"]);
    expect(group.code).toBe(0);
    const blocks = group.stdout.trimEnd().split("\n\n");
    expect(blocks.at(-1)?.split("\n").join(" ")).toBe(MORE_HELP);
    const command = await cli(["trade", "buy", "--help", "--output", "table"]);
    expect(command.code).toBe(0);
    expect(command.stdout).not.toContain("deriv <command> --help");
  });

  test("[CLE-007] group JSON help has more_help, a command's has neither key", async () => {
    const group = JSON.parse((await cli(["trade", "--help", "--output", "json"])).stdout);
    expect(Object.keys(group)).toEqual(["name", "description", "usage", "options", "commands", "more_help"]);
    expect(group.more_help).toBe(MORE_HELP);
    const command = JSON.parse((await cli(["trade", "buy", "--help", "--output", "json"])).stdout);
    expect(command).not.toHaveProperty("more_help");
    expect(command).not.toHaveProperty("safety");
  });

  test("[CLE-007] group help lists its help command as Show help for a command.", async () => {
    const json = JSON.parse((await cli(["trade", "--help", "--output", "json"])).stdout);
    expect(json.commands).toContainEqual({ name: "help [command]", description: "Show help for a command." });
    const table = await cli(["trade", "--help", "--output", "table"]);
    expect(table.stdout).toContain("Show help for a command.");
    expect(table.stdout).not.toContain("display help for command");
  });

  test("[CLE-007] the root lists its help command last", async () => {
    const root = JSON.parse((await cli(["--help", "--output", "json"])).stdout);
    expect(root.commands.at(-1)).toEqual({ name: "help [command]", description: "Show help for a command." });
    const table = await cli(["--help", "--output", "table"]);
    expect(table.stdout).toMatch(/^ {2}help \[command\] +Show help for a command\.$/m);
    expect(table.stdout).not.toContain("display help for command");
  });

  test("[CLE-003] the help command prints the root's help", async () => {
    expect(await cli(["help"])).toEqual(await cli(["--help"]));
    expect(await cli(["help", "--output", "json"])).toEqual(await cli(["--help", "--output", "json"]));
    expect((await cli(["help"])).stdout).toContain("help [command]");
  });

  test("[CLE-008] help in a wide terminal wraps at the terminal's width", async () => {
    const result = await cli(["--help"], true, 120);
    expect(result.code).toBe(0);
    const lines = result.stdout.split("\n");
    expect(lines.every((line) => line.length <= 120)).toBe(true);
    const safety = lines.slice(lines.indexOf("Built-in safety:") + 1);
    expect(safety.some((line) => line.length > 80)).toBe(true);
  });

  test("[CLE-008] group help written to stderr wraps at the help width", async () => {
    const piped = await cli(["trade", "--output", "table"], false);
    expect(piped.stderr).toContain("Commands:");
    expect(piped.stderr.split("\n").filter((line) => line.length > 80)).toEqual([]);
    const wide = await cli(["trade", "--output", "table"], true, 120);
    const lines = wide.stderr.split("\n");
    expect(lines.every((line) => line.length <= 120)).toBe(true);
    expect(lines).toContain(MORE_HELP);
  });

  test("[CLE-003] prints NDJSON help as exactly one line", async () => {
    const result = await cli(["--help", "--output", "ndjson"]);
    expect(result.code).toBe(0);
    expect(result.stdout.endsWith("\n")).toBe(true);
    expect(result.stdout.trimEnd().split("\n")).toHaveLength(1);
    expect(JSON.parse(result.stdout)).toEqual(JSON.parse((await cli(["--help", "--output", "json"])).stdout));
  });
});

describe("help command", () => {
  const secret = "pat_abc123secret";

  /** Runs `argv` and `expected`, then checks both print the same help on stdout with empty stderr and exit 0. */
  async function expectSameHelp(argv: string[], expected: string[], isTTY = true) {
    const result = await cli(argv, isTTY);
    const reference = await cli(expected, isTTY);
    expect(reference.code, expected.join(" ")).toBe(0);
    expect(result, argv.join(" ")).toEqual({ code: 0, stdout: reference.stdout, stderr: "" });
    return result;
  }

  test("[CLE-010] `deriv help` prints the root's help", async () => {
    await expectSameHelp(["help", "--output", "table"], ["--help", "--output", "table"]);
    await expectSameHelp(["help", "--output", "json"], ["--help", "--output", "json"]);
  });

  test("[CLE-010] `deriv help <command>` prints that command's help", async () => {
    await expectSameHelp(["help", "trade"], ["trade", "--help"]);
    await expectSameHelp(["help", "trade", "buy"], ["trade", "buy", "--help"]);
  });

  test("[CLE-010] a group's help command prints the group's help", async () => {
    await expectSameHelp(["market", "help"], ["market", "--help"]);
  });

  test("[CLE-010] a group's help command with a name prints that command's help", async () => {
    await expectSameHelp(["market", "help", "ticks"], ["market", "ticks", "--help"]);
    await expectSameHelp(["trade", "help", "buy"], ["trade", "buy", "--help"]);
  });

  test("[CLE-010] structured help through the help command", async () => {
    const json = await expectSameHelp(["market", "help", "ticks", "--output", "json"], ["market", "ticks", "--help", "--output", "json"]);
    expect(JSON.parse(json.stdout).name).toBe("ticks");
    const ndjson = await expectSameHelp(["help", "trade", "buy", "--output", "ndjson"], ["trade", "buy", "--help", "--output", "ndjson"], false);
    expect(ndjson.stdout.trimEnd().split("\n")).toHaveLength(1);
    expect(JSON.parse(ndjson.stdout).name).toBe("buy");
  });

  test("[CLE-010] names after a command with no subcommands are ignored and never repeated", async () => {
    for (const argv of [
      ["help", "trade", "buy", secret],
      ["trade", "help", "buy", secret],
    ]) {
      const result = await expectSameHelp(argv, ["trade", "buy", "--help"]);
      expect(result.stdout).not.toContain(secret);
    }
  });

  test("[CLE-010] a name the CLI doesn't have is a usage error that doesn't repeat it", async () => {
    for (const argv of [
      ["help", "nosuch"],
      ["market", "help", "nosuch"],
      ["help", "market", "nosuch"],
    ]) {
      const result = await cli([...argv, "--output", "table"]);
      expect(result.code, argv.join(" ")).toBe(2);
      expect(result.stdout).toBe("");
      expect(result.stderr.startsWith("Error: Unknown command.")).toBe(true);
      expect(result.stderr).not.toContain("nosuch");
    }
    expect((await cli(["help", "nosuch"])).stderr).toContain("Usage: deriv [options] [command]");
  });

  test("[CLE-010] a pasted token given to help is never repeated", async () => {
    const result = await cli(["help", secret], false);
    expect(result.code).toBe(2);
    expect(result.stdout).toBe("");
    expect(result.stderr.trimEnd().split("\n")).toHaveLength(1);
    const { error } = JSON.parse(result.stderr);
    expect(error).toEqual({ code: "usage_error", message: expect.stringMatching(/^Unknown command\./), exitCode: 2 });
    expect(result.stderr).not.toContain(secret);
  });
});

describe("usage errors", () => {
  test("[CLE-004] rejects an unknown command", async () => {
    const result = await cli(["nosuchcommand"]);
    expect(result.code).toBe(2);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("Unknown command.");
    expect(result.stderr).not.toContain("nosuchcommand");
    expect(result.stderr).toContain("Usage: deriv");
  });

  test("[CLE-004] a group with no subcommand writes its help to stderr", async () => {
    const result = await cli(["market", "--output", "table"]);
    expect(result.code).toBe(2);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("Usage: deriv market");
  });

  test("[CLE-004] help for a name the CLI doesn't have is an unknown command", async () => {
    for (const argv of [
      ["help", "nosuch"],
      ["market", "help", "nosuch"],
    ]) {
      const result = await cli(argv);
      expect(result.code, argv.join(" ")).toBe(2);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain("Unknown command.");
      expect(result.stderr).not.toContain("nosuch");
    }
  });

  test("[CLE-004] rejects an unknown option", async () => {
    const result = await cli(["--nosuchoption"]);
    expect(result.code).toBe(2);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("Unknown option.");
    expect(result.stderr).not.toContain("nosuchoption");
  });

  test("[CLE-004] writes a usage error with the usage line when no command is given", async () => {
    const result = await cli([]);
    expect(result.code).toBe(2);
    expect(result.stdout).toBe("");
    expect(result.stderr.startsWith("Error:")).toBe(true);
    expect(result.stderr).toContain("Usage: deriv");
  });

  test("[CLE-004] writes one JSON error when no command is given and stdout is piped", async () => {
    const result = await cli([], false);
    expect(result.code).toBe(2);
    expect(result.stdout).toBe("");
    expect(result.stderr.trimEnd().split("\n")).toHaveLength(1);
    expect(JSON.parse(result.stderr)).toEqual({
      error: { code: "usage_error", message: expect.stringContaining("Usage: deriv"), exitCode: 2 },
    });
  });

  test("[CLE-004] rejects an unknown command given with --version", async () => {
    for (const argv of [
      ["nosuchcommand", "--version"],
      ["--version", "nosuchcommand"],
    ]) {
      const result = await cli(argv);
      expect(result.code).toBe(2);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain("Unknown command.");
      expect(result.stderr).not.toContain("nosuchcommand");
      expect(result.stderr).toContain("Usage: deriv");
    }
  });

  test("[CLE-004] never repeats an unknown command, option or extra argument, which may be a pasted token", async () => {
    const secret = "pat_abc123secret";
    const cases: [string[], string][] = [
      [[secret], "Unknown command."],
      [["market", "symbols", secret], "Too many arguments."],
      [[`--${secret}`], "Unknown option."],
    ];
    for (const [argv, message] of cases) {
      for (const format of ["table", "json"] as const) {
        const result = await cli([...argv, "--output", format]);
        expect(result.code, `${argv.join(" ")} ${format}`).toBe(2);
        expect(result.stdout).toBe("");
        expect(result.stderr).not.toContain(secret);
        if (format === "table") {
          expect(result.stderr.startsWith(`Error: ${message}`)).toBe(true);
          expect(result.stderr).toContain("Run `deriv --help` to see the commands and options.\n");
        } else {
          expect(JSON.parse(result.stderr)).toEqual({ error: { code: "usage_error", message: expect.stringContaining(message), exitCode: 2 } });
        }
      }
    }
  });

  test("[CLE-004] a subcommand added without allowExcessArguments rejects an extra argument", async () => {
    const result = await withCommand(["extra", "pat_X", "--output", "json"], (program) => program.command("extra").action(() => {}));
    expect(result.code).toBe(2);
    expect(JSON.parse(result.stderr).error.message).toBe("Too many arguments.");
    expect(result.stderr).not.toContain("pat_X");
  });

  test("[CLE-004] an invalid option or argument value keeps the CLI's hint, apostrophes included, and drops the value", async () => {
    const nonNegative = (value: string) => {
      if (!/^\d+$/.test(value)) throw new InvalidArgumentError("Enter a number that isn't negative.");
      return value;
    };
    const add = (program: Command) =>
      program
        .command("buy")
        .option("--amount <amount>", "Amount.", nonNegative)
        .argument("[count]", "Count.", nonNegative)
        .action(() => {});
    const option = await withCommand(["buy", "--amount", "pat_X", "--output", "json"], add);
    expect(option.code).toBe(2);
    expect(JSON.parse(option.stderr).error.message).toBe("Invalid value for --amount <amount>. Enter a number that isn't negative.");
    const argument = await withCommand(["buy", "pat_X", "--output", "json"], add);
    expect(argument.code).toBe(2);
    expect(JSON.parse(argument.stderr).error.message).toBe("Invalid value for count. Enter a number that isn't negative.");
    expect(option.stderr + argument.stderr).not.toContain("pat_X");
  });

  test("[CLE-004] an invalid --output value isn't repeated, and the allowed values are named", async () => {
    for (const value of ["pat_abc123secret", "x' is invalid. pat_abc123secret"]) {
      for (const isTTY of [true, false]) {
        const result = await cli(["--version", "--output", value], isTTY);
        expect(result.code).toBe(2);
        expect(result.stdout).toBe("");
        expect(result.stderr).not.toContain("pat_abc123secret");
        expect(result.stderr).toContain("Invalid value for --output <format>.");
        for (const format of ["table", "json", "ndjson"]) expect(result.stderr).toContain(format);
      }
    }
  });
});

describe("--output", () => {
  test("[CLO-001] accepts ndjson", async () => {
    const result = await cli(["--version", "--output", "ndjson"]);
    expect(result).toEqual({ code: 0, stdout: `{"version":"${version}"}\n`, stderr: "" });
  });

  test("[CLO-001] rejects an unknown format and names the allowed values", async () => {
    const result = await cli(["--version", "--output", "xml"]);
    expect(result.code).toBe(2);
    expect(result.stdout).toBe("");
    for (const format of ["table", "json", "ndjson"]) expect(result.stderr).toContain(format);
  });

  test("[CLO-002] prints JSON help when stdout is not a terminal", async () => {
    const result = await cli(["--help"], false);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout).name).toBe("deriv");
  });

  test("[CLO-002] keeps the plain version when stdout is not a terminal", async () => {
    expect((await cli(["--version"], false)).stdout).toBe(`${version}\n`);
  });

  test("[CLO-002] lets an explicit --output json override a terminal", async () => {
    const result = await cli(["--output=json", "--version"], true);
    expect(JSON.parse(result.stdout)).toEqual({ version });
  });
});

describe("error format", () => {
  test("[CLX-003] writes a text error in a terminal", async () => {
    const result = await cli(["nosuchcommand"]);
    expect(result.stdout).toBe("");
    expect(result.stderr.startsWith("Error:")).toBe(true);
    expect(result.stderr).toContain("deriv --help");
  });

  test("[CLX-003] the generic usage-error line uses backticks", async () => {
    const result = await cli(["nosuchcommand", "--output", "table"]);
    expect(result.code).toBe(2);
    expect(result.stderr.endsWith("\nRun `deriv --help` to see the commands and options.\n")).toBe(true);
    expect(result.stderr).not.toContain("'deriv --help'");
  });

  test("[CLX-003] writes a JSON error with --output json", async () => {
    const result = await cli(["nosuchcommand", "--output", "json"]);
    expect(result.stdout).toBe("");
    expect(JSON.parse(result.stderr)).toEqual({
      error: { code: "usage_error", message: expect.stringContaining("Unknown command."), exitCode: 2 },
    });
  });

  test("[CLX-003] writes a JSON error when stdout is piped", async () => {
    const result = await cli(["nosuchcommand"], false);
    expect(result.stdout).toBe("");
    expect(JSON.parse(result.stderr).error.code).toBe("usage_error");
  });
});

describe("the pre-write secret guard", () => {
  const TOKEN = "tok-SECRET-1";
  const stubs: HttpStub[] = [];
  afterEach(async () => {
    for (const stub of stubs.splice(0)) await stub.close();
  });

  async function statusWith(code: string, message: string, format: string, stored = TOKEN) {
    const gateway = await startHttpStub((_request, response) => json(response, 400, { errors: [{ code, message }] }));
    stubs.push(gateway);
    const credential = { accessToken: stored, expiresAt: null, scopes: ["trade"], environment: "staging" };
    const keychain = memoryKeychain({ staging: JSON.stringify(credential) });
    return runWithContext(["auth", "status", "--output", format], "ws://127.0.0.1:1", { auth: { apiBaseUrl: gateway.url, keychain } });
  }

  test.each(FORMATS)("[CRED-006] an API error whose code is the token exits 1 with the secret message in %s", async (format) => {
    const result = await statusWith(TOKEN, "bad", format);
    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain(HOLDS_SECRET);
    expect(result.stderr).not.toContain(TOKEN);
    expect(result.stderr).not.toContain("apiCode");
  });

  test.each(["tok%2DSECRET%2D1", "50%-tok%2DSECRET%2D1", "tok-SECRET-1"])(
    "[CRED-006] an API error whose code is %j exits 1 with the secret message",
    async (code) => {
      const result = await statusWith(code, "bad", "json");
      expect(result.code).toBe(1);
      expect(result.stderr).toContain(HOLDS_SECRET);
      expect(result.stderr).not.toContain(code);
    },
  );

  const refusals: [string, number, string, string, (message: string) => CliError][] = [
    ["401 message", ExitCode.Unauthorized, "unauthorized", REFUSED_401, (secret) => new CliError(ExitCode.Unauthorized, `Refused ${secret}`)],
    [
      "401 apiCode",
      ExitCode.Unauthorized,
      "unauthorized",
      REFUSED_401,
      (secret) => new CliError(ExitCode.Unauthorized, "Refused", { apiCode: secret }),
    ],
    ["403 message", ExitCode.Forbidden, "forbidden", REFUSED_403, (secret) => new CliError(ExitCode.Forbidden, `Refused ${secret}`)],
    ["403 apiCode", ExitCode.Forbidden, "forbidden", REFUSED_403, (secret) => new CliError(ExitCode.Forbidden, "Refused", { apiCode: secret })],
  ];

  test.each(refusals)(
    "[CRED-006] [TRD-010] [PAPI-003] [GAPI-010] a %s holding the token keeps its exit code and says which status was refused",
    async (_label, exitCode, code, sentence, refuse) => {
      for (const format of FORMATS) {
        const started = await startAccountServers();
        writeConfig(started, { real_trading: true });
        const prompts = {
          ...testAuth().prompts,
          confirmTradeLive: async () => {
            throw refuse(STORED_TOKEN);
          },
        };
        const result = await runWithContext(["trade", "sell", "250331908408", "--account", "ROT90000002", "--output", format], started.ws.url, {
          ...started.options,
          auth: { ...started.options.auth, terminal: { stdin: true, stderr: true }, prompts },
        });
        expect(result.code, format).toBe(exitCode);
        expect(result.stdout, format).toBe("");
        expect(result.stderr, format).toContain(`${HOLDS_SECRET} ${sentence}`);
        if (format === "json") {
          expect(JSON.parse(result.stderr.trimEnd().split("\n").at(-1) ?? ""), format).toEqual({
            error: { code, message: `${HOLDS_SECRET} ${sentence}`, exitCode },
          });
        }
        expect(result.stderr, format).not.toContain(STORED_TOKEN);
        await closeAccountServers();
      }
    },
  );

  test("[CRED-006] [TRD-010] a usage error holding the token exits 1 with the secret message", async () => {
    for (const format of FORMATS) {
      const started = await startAccountServers();
      writeConfig(started, { real_trading: true });
      const prompts = {
        ...testAuth().prompts,
        confirmTradeLive: async () => {
          throw new CliError(ExitCode.Usage, `Refused ${STORED_TOKEN}`);
        },
      };
      const result = await runWithContext(["trade", "sell", "250331908408", "--account", "ROT90000002", "--output", format], started.ws.url, {
        ...started.options,
        auth: { ...started.options.auth, terminal: { stdin: true, stderr: true }, prompts },
      });
      expect(result.code, format).toBe(ExitCode.Unexpected);
      expect(result.stdout, format).toBe("");
      expect(result.stderr, format).toContain(HOLDS_SECRET);
      expect(result.stderr, format).not.toContain(STORED_TOKEN);
      await closeAccountServers();
    }
  });

  test("[CRED-006] a clean code stays on an error whose message holds the token", async () => {
    const result = await statusWith("InvalidToken", `bad ${TOKEN}`, "json");
    expect(result.code).toBe(1);
    expect(JSON.parse(result.stderr)).toEqual({
      error: { code: "api_error", message: "The Deriv API returned an error.", exitCode: 1, apiCode: "InvalidToken" },
    });
  });

  test("[CRED-006] a code with a stray percent sign is printed as it is", async () => {
    const result = await statusWith("Limit50%", "bad", "json");
    expect(JSON.parse(result.stderr).error).toMatchObject({ apiCode: "Limit50%", message: "bad" });
  });

  test("[CRED-006] a run's secrets don't carry over to the next run", async () => {
    const result = await statusWith(TOKEN, "bad", "json", "tok-OTHER-2");
    expect(JSON.parse(result.stderr).error).toMatchObject({ apiCode: TOKEN, message: "bad" });
  });
});

const NO_WS = "ws://127.0.0.1:1";
const ANSI = new RegExp(`${String.fromCharCode(27)}\\[`);
const BORDER = /[╭╮╰╯│├┤┬┴┼─]/;
const BOLD_RED_ERROR = "\x1b[1m\x1b[31mError:\x1b[39m\x1b[22m";

describe("styling", () => {
  test("[CLS-010] a run with no styling writes plain output on terminals", async () => {
    const result = await runWithContext(["nosuch"], NO_WS, { isTTY: true });
    expect(result.code).toBe(2);
    expect(result.stderr).toMatch(/^Error: Unknown command\./);
    expect(result.stderr).not.toMatch(ANSI);
    expect(result.stdout).toBe("");
  });

  test("[CLS-002] --no-color is accepted before and after the command", async () => {
    for (const argv of [
      ["--no-color", "--version"],
      ["--version", "--no-color"],
    ]) {
      const result = await runWithContext(argv, NO_WS, { isTTY: true, isErrTTY: true, styling: { env: {} } });
      expect(result).toEqual({ code: 0, stdout: `${version}\n`, stderr: "" });
    }
    const group = await runWithContext(["--no-color", "market", "--help", "--output", "json"], NO_WS);
    expect(group.code).toBe(0);
  });

  test("[CLS-002] a parse error with --no-color is plain and exits 2", async () => {
    const result = await runWithContext(["--no-color", "nosuch"], NO_WS, { isTTY: true, isErrTTY: true, styling: { env: {} } });
    expect(result.code).toBe(2);
    expect(result.stderr).toMatch(/^Error: Unknown command\./);
    expect(result.stderr).not.toMatch(ANSI);
  });

  test("[CLS-008] a parse error on a terminal has a bold red prefix", async () => {
    const result = await runWithContext(["nosuch"], NO_WS, { isTTY: true, isErrTTY: true, styling: { env: {} } });
    expect(result.code).toBe(2);
    expect(result.stderr.startsWith(`${BOLD_RED_ERROR} Unknown command.`)).toBe(true);
  });

  test("[CLS-002] the root help lists --no-color", async () => {
    const result = await runWithContext(["--help", "--output", "json"], NO_WS);
    const help = JSON.parse(result.stdout) as { options: { flags: string; description: string }[] };
    expect(help.options).toContainEqual({ flags: "--no-color", description: "Turn off color. NO_COLOR does the same." });
    const text = await runWithContext(["--help"], NO_WS, { isTTY: true });
    expect(text.stdout).toContain("--no-color");
  });

  test("[CLS-010] piped stdout stays plain while a terminal stderr keeps its colored prefix", async () => {
    const result = await runWithContext(["nosuch", "--output", "table"], NO_WS, { isTTY: false, isErrTTY: true, styling: { env: {} } });
    expect(result.code).toBe(2);
    expect(result.stdout).toBe("");
    expect(result.stderr.startsWith(BOLD_RED_ERROR)).toBe(true);
  });

  test("[CLS-010] redirected stderr is plain while a terminal stdout is styled", async () => {
    const result = await runWithContext(["nosuch"], NO_WS, { isTTY: true, isErrTTY: false, styling: { env: {} } });
    expect(result.stderr).toMatch(/^Error: Unknown command\./);
    expect(result.stderr).not.toMatch(ANSI);
  });

  test("[CLS-010] json output and errors hold no ANSI code or border with FORCE_COLOR on terminals", async () => {
    const options = { isTTY: true, isErrTTY: true, styling: { env: { FORCE_COLOR: "1" } } };
    const version_ = await runWithContext(["--version", "--output", "json"], NO_WS, options);
    expect(JSON.parse(version_.stdout)).toEqual({ version });
    const failed = await runWithContext(["nosuch", "--output", "json"], NO_WS, options);
    expect(failed.code).toBe(2);
    for (const text of [version_.stdout, failed.stdout, failed.stderr]) {
      expect(text).not.toMatch(ANSI);
      expect(text).not.toMatch(BORDER);
    }
    expect(() => JSON.parse(failed.stderr)).not.toThrow();
    const nd = await runWithContext(["nosuch", "--output", "ndjson"], NO_WS, options);
    expect(nd.stderr).not.toMatch(ANSI);
  });

  describe("a tick stream", () => {
    let server: WsStub | undefined;
    afterEach(async () => {
      await server?.close();
      server = undefined;
    });

    test("[CLS-002] a subcommand with --no-color after it exits 0 and writes no ANSI code", async () => {
      server = await startStub(replyWith("tick.json"));
      const result = await runWithContext(["market", "ticks", "R_100", "--no-color"], server.url, {
        isTTY: true,
        isErrTTY: true,
        styling: { env: { FORCE_COLOR: "1" } },
      });
      expect(result.code).toBe(0);
      expect(result.stdout).toContain("1234.50");
      expect(result.stdout).toMatch(BORDER);
      expect(result.stdout).not.toMatch(ANSI);
      expect(result.stderr).not.toMatch(ANSI);
    });

    test("[CLS-010] an ndjson stream writes no cursor movement or ANSI code", async () => {
      server = await startStub((request, socket) => {
        if (request.ticks === undefined) return;
        [0, 1].forEach((index) =>
          setTimeout(
            () =>
              socket.send(
                `{"msg_type":"tick","req_id":1,"subscription":{"id":"sub-1"},"tick":{"epoch":${1793619442 + index},"quote":1234.5${index},"symbol":"R_100"}}`,
              ),
            index * 5,
          ),
        );
      });
      const run = startCli(["market", "ticks", "R_100", "--follow", "--output", "ndjson"], server.url, {
        isTTY: true,
        isErrTTY: true,
        styling: { env: { FORCE_COLOR: "1" } },
      });
      await vi.waitFor(() => expect(run.stdout().trimEnd().split("\n")).toHaveLength(2));
      run.interrupt();
      expect(await run.done).toBe(0);
      expect(run.stdout()).not.toMatch(ANSI);
      for (const line of run.stdout().trimEnd().split("\n")) expect(() => JSON.parse(line)).not.toThrow();
    });
  });
});
