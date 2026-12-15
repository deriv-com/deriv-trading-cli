import { readFileSync } from "node:fs";
import { Command, Help, Option } from "commander";
import { addAccountDataCommands } from "./account-data.js";
import { addAccountsCommand } from "./accounts.js";
import { addApiCommand } from "./api.js";
import { addAuthCommand } from "./auth.js";
import { addAutoCommand } from "./auto.js";
import { addConfigCommand } from "./config.js";
import { createContext, type CliContext } from "./context.js";
import { CliError, reportError } from "./errors.js";
import { ExitCode } from "./exit-codes.js";
import { addMarketCommand } from "./market.js";
import { OUTPUT_FORMATS, resolveFormat, writeData, type Io, type OutputFormat, type ResolvedFormat } from "./output.js";
import { withPromptColor } from "./prompts.js";
import { addQuoteCommand } from "./quote.js";
import { SecretOutputError, withSecretGuard } from "./secrets.js";
import { addSchemaCommand } from "./schema.js";
import { styleIo } from "./style.js";
import { addTradeCommand } from "./trade.js";
import { BUILT_IN_SAFETY } from "./trade-safety.js";

function readVersion(): string {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };
  return pkg.version;
}

export const MORE_HELP = "Run `deriv <command> --help` to see a command's arguments and options, such as `deriv trade buy --help`.";

function jsonHelp(cmd: Command, helper: Help, format: OutputFormat): string {
  const help = {
    name: cmd.name(),
    description: helper.commandDescription(cmd),
    usage: helper.commandUsage(cmd),
    options: helper.visibleOptions(cmd).map((option) => ({
      flags: helper.optionTerm(option),
      description: helper.optionDescription(option),
    })),
    commands: helper.visibleCommands(cmd).map((sub) => ({
      name: helper.subcommandTerm(sub),
      description: helper.subcommandDescription(sub),
    })),
    ...(cmd.commands.length > 0 && { more_help: MORE_HELP }),
    ...(cmd.parent === null && { safety: BUILT_IN_SAFETY }),
  };
  return `${format === "json" ? JSON.stringify(help, null, 2) : JSON.stringify(help)}\n`;
}

/** Commander's text help, then the per-command help line for a group and the safety paragraph at the root, wrapped at the help width. */
function tableHelp(cmd: Command, helper: Help): string {
  const width = helper.helpWidth!;
  let text = Help.prototype.formatHelp.call(helper, cmd, helper).trimEnd();
  if (cmd.commands.length > 0) text += `\n\n${helper.boxWrap(MORE_HELP, width)}`;
  if (cmd.parent === null) {
    const safety = helper.boxWrap(BUILT_IN_SAFETY, width - 2);
    text += `\n\nBuilt-in safety:\n${safety.replace(/^/gm, "  ")}`;
  }
  return `${text}\n`;
}

/** The usage error for a command name the CLI doesn't have; never repeats the name, which may be a pasted token. */
function unknownCommand(cmd: Command): CliError {
  if (cmd.parent !== null) return new CliError(ExitCode.Usage, "Unknown command.");
  return new CliError(ExitCode.Usage, `Unknown command. Usage: ${cmd.createHelp().commandUsage(cmd)}`);
}

/** Adds a `help [command]` command, which prints the same help as `--help`, to `cmd` and to every group below it. */
function addHelpCommands(cmd: Command): void {
  for (const sub of cmd.commands) {
    if (sub.commands.length > 0) addHelpCommands(sub);
  }
  cmd.helpCommand(false);
  cmd
    .command("help [command]")
    .description("Show help for a command.")
    .allowExcessArguments()
    .action((_name: string | undefined, _options: unknown, self: Command) => {
      let target = cmd;
      for (const name of self.args) {
        if (target.commands.length === 0) break;
        const next = target.commands.find((sub) => sub.name() === name || sub.aliases().includes(name));
        if (next === undefined) throw unknownCommand(target);
        target = next;
      }
      target.outputHelp();
    });
}

export function createProgram(io: Io, { format, explicit }: ResolvedFormat, context: CliContext = createContext({}, process.platform)): Command {
  const program = new Command("deriv")
    .description("Read Deriv market data, manage your Options accounts, and trade from a terminal or a script.")
    .addOption(
      new Option(
        "--output <format>",
        "Output format. Default: table in a terminal, json when piped (--version and `deriv config get path` print plain text unless this is set).",
      ).choices(OUTPUT_FORMATS),
    )
    .option(
      "--account <id>",
      "Account to use for this command. Default: the one saved with `deriv accounts use`, or your demo account. Commands that don't act on an account ignore it.",
    )
    .option("--no-color", "Turn off color. NO_COLOR does the same.")
    .option("-v, --version", "Show the version number.")
    .helpOption("-h, --help", "Show help.")
    // The root's own action takes any operands to report an unknown command; subcommands keep rejecting extra arguments.
    .argument("[operands...]")
    .usage("[options] [command]")
    .exitOverride()
    .configureOutput({
      writeOut: (text) => io.stdout.write(text),
      writeErr: (text) => io.stderr.write(text),
      getOutHelpWidth: () => (io.isTTY ? (io.columns?.() ?? 80) : 80),
      getErrHelpWidth: () => (io.isTTY ? (io.columns?.() ?? 80) : 80),
      outputError: () => {},
    });

  program.configureHelp({
    minWidthToWrap: 30,
    formatHelp: (cmd, helper) => (format === "table" ? tableHelp(cmd, helper) : jsonHelp(cmd, helper, format)),
  });

  addMarketCommand(program, { io, format, explicit, context });
  addQuoteCommand(program, { io, format, explicit, context });
  addAuthCommand(program, { io, format, explicit, context });
  addAccountsCommand(program, { io, format, explicit, context });
  addAccountDataCommands(program, { io, format, explicit, context });
  addTradeCommand(program, { io, format, explicit, context });
  addConfigCommand(program, { io, format, explicit, context });
  addAutoCommand(program, { io, format, explicit, context });
  addApiCommand(program, { io, format, explicit, context });
  addSchemaCommand(program, { io, format, explicit, context });
  addHelpCommands(program);

  program.action(() => {
    const [operand] = program.args;
    if (operand !== undefined) throw unknownCommand(program);
    if (!program.opts<{ version?: boolean }>().version) {
      throw new CliError(ExitCode.Usage, `missing command. Usage: ${program.createHelp().commandUsage(program)}`);
    }
    const version = readVersion();
    if (!explicit || format === "table") io.stdout.write(`${version}\n`);
    else writeData({ version }, format, io.stdout);
  });

  return program;
}

/** Runs the CLI with the given arguments and returns the exit code; never touches `process`. */
export async function run(argv: string[], io: Io, context: CliContext = createContext({}, process.platform)): Promise<number> {
  const resolved = resolveFormat(argv, io.isTTY);
  const styled = styleIo(io, argv, resolved.format);
  const prompts = withPromptColor(context.auth.prompts, styled.stderr.style?.color === true);
  const { guardedIo, guardedAuth } = withSecretGuard(styled, { ...context.auth, prompts });
  try {
    await createProgram(guardedIo, resolved, { ...context, auth: guardedAuth }).parseAsync(argv, { from: "user" });
    return ExitCode.Success;
  } catch (error) {
    try {
      return reportError(error, resolved.format, guardedIo);
    } catch (caught) {
      if (caught instanceof SecretOutputError) {
        const kept =
          error instanceof CliError && (error.exitCode === ExitCode.Unauthorized || error.exitCode === ExitCode.Forbidden)
            ? new SecretOutputError(error.exitCode)
            : caught;
        return reportError(kept, resolved.format, styled);
      }
      throw caught;
    }
  }
}
