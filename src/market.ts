import { InvalidArgumentError, Option, type Command } from "commander";
import type { CommandDeps } from "./command-deps.js";
import { utcCalendarDate } from "./dates.js";
import { CliError } from "./errors.js";
import { ExitCode } from "./exit-codes.js";
import { streamWriter, writeData, type Row } from "./output.js";
import { request, subscribe, toList, toRow, toRows } from "./public-api.js";

const GRANULARITIES = ["60", "120", "180", "300", "600", "900", "1800", "3600", "7200", "14400", "28800", "86400"];

export function addMarketCommand(program: Command, { io, format, context }: CommandDeps): void {
  const market = program.command("market").description("Read public market data. No sign-in needed.");

  market
    .command("symbols")
    .description("List the active symbols.")
    .action(async () => {
      const reply = await request(context, { active_symbols: "brief" });
      writeData(toRows(reply.active_symbols), format, io.stdout, io.stderr);
    });

  market
    .command("ticks")
    .description("Show the latest tick for a symbol.")
    .argument("<symbol>", "Symbol, such as R_100.")
    .option("--follow", "Keep showing ticks as they arrive, until you press Ctrl+C.")
    .action(async (symbol: string, options: { follow?: boolean }) => {
      if (!options.follow) {
        const reply = await request(context, { ticks: symbol });
        writeData(toRow(reply.tick), format, io.stdout);
        return;
      }
      const write = streamWriter(io, format);
      try {
        await subscribe(context, { ticks: symbol }, (reply) => write(toRow(reply.tick)), undefined, { reportExpiry: true });
      } finally {
        write.end();
      }
    });

  market
    .command("history")
    .description("Show recent ticks or candles for a symbol.")
    .argument("<symbol>", "Symbol, such as R_100.")
    .option("--count <n>", "Number of ticks or candles.", parseCount, 100)
    .addOption(new Option("--style <style>", "Ticks or candles.").choices(["ticks", "candles"]).default("ticks"))
    .addOption(new Option("--granularity <seconds>", "Candle length in seconds, with --style candles.").choices(GRANULARITIES))
    .action(async (symbol: string, options: { count: number; style: string; granularity?: string }) => {
      if (options.granularity !== undefined && options.style !== "candles") {
        throw new CliError(ExitCode.Usage, "--granularity needs --style candles.");
      }
      const reply = await request(context, {
        ticks_history: symbol,
        end: "latest",
        count: options.count,
        style: options.style,
        ...(options.granularity !== undefined && { granularity: Number(options.granularity) }),
      });
      writeData(options.style === "candles" ? toRows(reply.candles) : tickRows(toRow(reply.history)), format, io.stdout, io.stderr);
    });

  market
    .command("times")
    .description("Show trading times for every symbol.")
    .option("--date <date>", "Date as today or yyyy-mm-dd, in UTC.", parseDate, "today")
    .action(async (options: { date: string }) => {
      const reply = await request(context, { trading_times: options.date });
      writeData(tradingTimeRows(toRow(reply.trading_times)), format, io.stdout, io.stderr);
    });

  market
    .command("contracts")
    .description("List the contracts available for a symbol.")
    .argument("<symbol>", "Symbol, such as R_100.")
    .action(async (symbol: string) => {
      const reply = await request(context, { contracts_for: symbol });
      writeData(toRows(toRow(reply.contracts_for).available), format, io.stdout, io.stderr);
    });
}

function parseCount(value: string): number {
  if (!/^[1-9]\d*$/.test(value)) throw new InvalidArgumentError("Enter a positive whole number.");
  return Number(value);
}

function parseDate(value: string): string {
  if (value !== "today" && utcCalendarDate(value) === undefined) throw new InvalidArgumentError("Enter today or a date as yyyy-mm-dd.");
  return value;
}

function tickRows(history: Row): Row[] {
  const times = toList(history.times);
  const prices = toList(history.prices);
  return times.map((epoch, index) => ({ epoch, quote: prices[index] ?? null }));
}

function tradingTimeRows(tradingTimes: Row): Row[] {
  return toRows(tradingTimes.markets).flatMap((market) =>
    toRows(market.submarkets).flatMap((submarket) =>
      toRows(submarket.symbols).map((symbol) => {
        const times = toRow(symbol.times);
        return {
          market: market.name ?? null,
          submarket: submarket.name ?? null,
          underlying_symbol: symbol.underlying_symbol ?? null,
          name: symbol.name ?? null,
          open: times.open ?? null,
          close: times.close ?? null,
          settlement: times.settlement ?? null,
          trading_days: symbol.trading_days ?? null,
          events: symbol.events ?? null,
        };
      }),
    ),
  );
}
