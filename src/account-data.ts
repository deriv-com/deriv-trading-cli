import { InvalidArgumentError, Option, type Command } from "commander";
import { withSession, type AccountSession } from "./account-session.js";
import { signedInAccount, withAccount, type Account, type GlobalOptions } from "./accounts.js";
import type { CommandDeps } from "./command-deps.js";
import { CliError } from "./errors.js";
import { ExitCode } from "./exit-codes.js";
import { streamWriter, writeData } from "./output.js";
import { toRow, toRows, type Payload } from "./public-api.js";

interface RangeOptions {
  limit: number;
  offset?: number;
  from?: number;
  to?: number;
}

const LAST_SECOND_OF_DAY = 86_399;
const STATEMENT_MAX_LIMIT = 999;
const PROFIT_TABLE_MAX_LIMIT = 500;

export function addAccountDataCommands(program: Command, { io, format, context }: CommandDeps): void {
  const { auth } = context;

  /** Signs in, chooses the account, warns about a real one in a terminal, and runs `run` on its session. */
  async function open(command: Command, run: (account: Account, session: AccountSession) => Promise<void>): Promise<void> {
    const { credential, account } = await signedInAccount(auth, io.stderr, context.timeoutMs, command.optsWithGlobals<GlobalOptions>().account);
    await withSession(context, credential, account, io.stderr, (session) => run(account, session));
  }

  program
    .command("balance")
    .description("Show your account's balance.")
    .option("--follow", "Keep showing balance changes as they happen, until you press Ctrl+C.")
    .action(async (options: { follow?: boolean }, command: Command) => {
      await open(command, async (account, session) => {
        if (!options.follow) {
          const reply = await session.request({ balance: 1 });
          writeData(withAccount(account, toRow(reply.balance)), format, io.stdout);
          return;
        }
        const write = streamWriter(io, format);
        try {
          await session.subscribe({ balance: 1 }, (reply) => write(withAccount(account, toRow(reply.balance))), { reportExpiry: true });
        } finally {
          write.end();
        }
      });
    });

  program
    .command("portfolio")
    .description("List your open positions.")
    .action(async (_options: object, command: Command) => {
      await open(command, async (account, session) => {
        const reply = await session.request({ portfolio: 1 });
        writeData(
          toRows(toRow(reply.portfolio).contracts).map((row) => withAccount(account, row)),
          format,
          io.stdout,
          io.stderr,
        );
      });
    });

  rangeOptions(program.command("statement").description("List your account's transactions."), 100, STATEMENT_MAX_LIMIT)
    .addOption(new Option("--action <type>", "Only this kind of transaction.").choices(["buy", "sell", "deposit", "withdrawal"]))
    .action(async (options: RangeOptions & { action?: string }, command: Command) => {
      checkRange(options);
      await open(command, async (account, session) => {
        const reply = await session.request({
          statement: 1,
          description: 1,
          limit: options.limit,
          ...rangePayload(options),
          ...(options.action !== undefined && { action_type: options.action }),
        });
        writeData(
          toRows(toRow(reply.statement).transactions).map((row) => withAccount(account, row)),
          format,
          io.stdout,
          io.stderr,
        );
      });
    });

  rangeOptions(
    program.command("profit-table").description("List your account's closed contracts and their profit or loss."),
    50,
    PROFIT_TABLE_MAX_LIMIT,
  )
    .addOption(new Option("--sort <order>", "Sort by purchase time.").choices(["asc", "desc"]).default("desc"))
    .action(async (options: RangeOptions & { sort: string }, command: Command) => {
      checkRange(options);
      await open(command, async (account, session) => {
        const reply = await session.request({
          profit_table: 1,
          description: 1,
          limit: options.limit,
          sort: options.sort.toUpperCase(),
          ...rangePayload(options),
        });
        writeData(
          toRows(toRow(reply.profit_table).transactions).map((row) => withAccount(account, row)),
          format,
          io.stdout,
          io.stderr,
        );
      });
    });
}

function rangeOptions(command: Command, limit: number, maxLimit: number): Command {
  return command
    .option("--limit <n>", `Most records to show, from 1 to ${maxLimit}.`, (value) => parseLimit(value, maxLimit), limit)
    .option("--offset <n>", "Records to skip.", parseOffset)
    .option("--from <date>", "First day, as yyyy-mm-dd in UTC.", parseDay)
    .option("--to <date>", "Last day, as yyyy-mm-dd in UTC.", parseDay);
}

function checkRange({ from, to }: RangeOptions): void {
  if (from !== undefined && to !== undefined && from > to) throw new CliError(ExitCode.Usage, "--from must be on or before --to.");
}

/** `offset`, and the days as epoch seconds from 00:00:00 UTC on `from` to 23:59:59 UTC on `to`. */
function rangePayload({ offset, from, to }: RangeOptions): Payload {
  return {
    ...(offset !== undefined && { offset }),
    ...(from !== undefined && { date_from: from }),
    ...(to !== undefined && { date_to: to + LAST_SECOND_OF_DAY }),
  };
}

function parseLimit(value: string, max: number): number {
  if (!/^[1-9]\d*$/.test(value)) throw new InvalidArgumentError("Enter a positive whole number.");
  const number = Number(value);
  if (number > max) throw new InvalidArgumentError(`Enter a whole number from 1 to ${max}.`);
  return number;
}

function parseOffset(value: string): number {
  if (!/^(0|[1-9]\d*)$/.test(value)) throw new InvalidArgumentError("Enter 0 or a positive whole number.");
  return safeWholeNumber(value);
}

function safeWholeNumber(digits: string): number {
  const number = Number(digits);
  if (!Number.isSafeInteger(number)) {
    throw new InvalidArgumentError(`Enter a whole number no larger than ${Number.MAX_SAFE_INTEGER}.`);
  }
  return number;
}

/** The epoch seconds of 00:00:00 UTC on a real calendar day given as yyyy-mm-dd. */
function parseDay(value: string): number {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  const [year, month, day] = (match?.slice(1) ?? []).map(Number);
  if (year === undefined || month === undefined || day === undefined) throw new InvalidArgumentError("Enter a date as yyyy-mm-dd.");
  const time = new Date(Date.UTC(year, month - 1, day));
  if (time.getUTCFullYear() !== year || time.getUTCMonth() !== month - 1 || time.getUTCDate() !== day) {
    throw new InvalidArgumentError("Enter a date as yyyy-mm-dd.");
  }
  return time.getTime() / 1000;
}
