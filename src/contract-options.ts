import { InvalidArgumentError, Option, type Command } from "commander";
import { CliError, usage } from "./errors.js";
import type { Payload } from "./public-api.js";
import { PLAIN_DECIMAL, rawNumber, type RawNumber } from "./raw-json.js";

/** The contract options `deriv quote` and `deriv trade buy` share. */
export interface ContractOptions {
  type: string;
  amount: RawNumber;
  duration?: { duration: number; unit: string };
  basis: string;
  barrier?: string;
  barrier2?: string;
  multiplier?: RawNumber;
}

/** The options `addBuyOptions` adds. */
export interface BuyContractOptions {
  growthRate?: RawNumber;
  takeProfit?: RawNumber;
  stopLoss?: RawNumber;
}

/** The options a run's contract template is built from; `--amount` is optional and there is no `--basis`. */
export type TemplateOptions = Omit<ContractOptions, "amount" | "basis"> & BuyContractOptions & { amount?: RawNumber };

/** `required`: `--amount` is the stake or payout, with `--basis`; `initial-stake`: `--amount` is optional and there is no `--basis`. */
export type AmountSetting = "required" | "initial-stake";

const MULTIPLIERS = ["MULTUP", "MULTDOWN"];
const ACCUMULATORS = ["ACCU"];
/** The contract types a sell closes at the market price, whatever `price` says. */
const MARKET_PRICE_SELLS = [...MULTIPLIERS, ...ACCUMULATORS];

/** Adds `--type`, `--amount`, `--duration`, `--basis`, `--barrier`, `--barrier2` and `--multiplier` to `command`. */
export function addContractOptions(
  command: Command,
  between: (command: Command) => Command = (same) => same,
  { amount = "required" }: { amount?: AmountSetting } = {},
): Command {
  command.requiredOption(
    "--type <type>",
    "Contract type, such as CALL or PUT. Run `deriv market contracts <symbol>` to list them.",
    (value: string) => value.toUpperCase(),
  );
  if (amount === "required") command.requiredOption("--amount <amount>", "Stake or payout, such as 10 or 10.50.", parseDecimal);
  else
    command.option(
      "--amount <amount>",
      "Initial stake of the run, sent as the strategy's initial_stake and the contract template's amount.",
      parseDecimal,
    );
  command.option("--duration <duration>", "Number and unit: t (ticks), s, m, h, or d, such as 5t.", parseDuration);
  if (amount === "required") {
    command.addOption(new Option("--basis <basis>", "Whether --amount is the stake or the payout.").choices(["stake", "payout"]).default("stake"));
  }
  const multiplierHelp =
    amount === "initial-stake"
      ? "Multiplier for Multipliers contracts, such as 100. For a strategy's multiplier, use --param multiplier=<value>."
      : "Multiplier, such as 100.";
  return between(command)
    .option("--barrier <barrier>", "Barrier, such as +0.50 or 1234.50.")
    .option("--barrier2 <barrier>", "Second barrier, for contracts with two.")
    .option("--multiplier <multiplier>", multiplierHelp, parseDecimal);
}

/** Adds `--growth-rate`, which `deriv quote` and `addBuyOptions` share. */
export function addGrowthRateOption(command: Command): Command {
  return command.option("--growth-rate <rate>", "Growth rate for Accumulators, such as 0.01.", parseDecimal);
}

/** Adds `--growth-rate`, `--take-profit` and `--stop-loss`, with each command's own help for the last two. */
export function addBuyOptions(command: Command, help: { takeProfit: string; stopLoss: string }): Command {
  return addGrowthRateOption(command)
    .option("--take-profit <amount>", help.takeProfit, parseDecimal)
    .option("--stop-loss <amount>", help.stopLoss, parseDecimal);
}

/** Checks that the options fit the contract type: Multipliers need `--multiplier`, Accumulators `--growth-rate`, others `--duration`. */
export function checkContractOptions(
  options: Pick<ContractOptions, "type" | "duration" | "multiplier"> & Pick<BuyContractOptions, "growthRate">,
): void {
  const multipliers = isMultipliers(options.type);
  const accumulators = ACCUMULATORS.includes(options.type);
  if (multipliers && !options.multiplier) throw usage("Multipliers need --multiplier.");
  if (accumulators && !options.growthRate) throw usage("Accumulators need --growth-rate.");
  if (!multipliers && !accumulators && !options.duration) throw usage("This contract type needs --duration.");
}

export const CONTRACTS_HINT = "Run `deriv market contracts <symbol>` to see the contract types and options for a symbol.";

/** Returns a copy of a `ContractBuyValidationError` API error with `CONTRACTS_HINT`; any other value unchanged. */
export function withContractsHint(error: unknown): unknown {
  if (!(error instanceof CliError) || error.code !== "api_error" || error.apiCode !== "ContractBuyValidationError") return error;
  return new CliError(error.exitCode, error.message, { code: error.code, apiCode: error.apiCode, hint: CONTRACTS_HINT });
}

export function isMultipliers(type: string): boolean {
  return MULTIPLIERS.includes(type);
}

/** Whether a sell of this contract type ignores `price` and closes at the market price; any other type sells for no less than `price`. */
export function sellsAtMarketPrice(type: string): boolean {
  return MARKET_PRICE_SELLS.includes(type);
}

/** The `proposal` fields for the shared contract options, in the order `deriv quote` sends them, with `currency` after `basis`. */
export function contractPayload(symbol: string, options: ContractOptions, currency: string) {
  return {
    proposal: 1,
    underlying_symbol: symbol,
    contract_type: options.type,
    ...(options.duration && { duration: options.duration.duration, duration_unit: options.duration.unit }),
    amount: options.amount,
    basis: options.basis,
    currency,
    ...(options.barrier !== undefined && { barrier: options.barrier }),
    ...(options.barrier2 !== undefined && { barrier2: options.barrier2 }),
    ...(options.multiplier && { multiplier: options.multiplier }),
  };
}

/** The `growth_rate` and `limit_order` fields of the options given. */
export function buyFields(options: BuyContractOptions): Payload {
  return {
    ...(options.growthRate && { growth_rate: options.growthRate }),
    ...((options.takeProfit || options.stopLoss) && {
      limit_order: {
        ...(options.takeProfit && { take_profit: options.takeProfit }),
        ...(options.stopLoss && { stop_loss: options.stopLoss }),
      },
    }),
  };
}

/** A run's `contract_template`: the contract options given, with `basis` `stake` and `amount` (the run's `initial_stake`, when it has one). */
export function contractTemplate(symbol: string, options: TemplateOptions, currency: string, amount?: RawNumber): Payload {
  return {
    underlying_symbol: symbol,
    contract_type: options.type,
    ...(options.duration && { duration: options.duration.duration, duration_unit: options.duration.unit }),
    ...(amount !== undefined && { amount }),
    basis: "stake",
    currency,
    ...(options.barrier !== undefined && { barrier: options.barrier }),
    ...(options.barrier2 !== undefined && { barrier2: options.barrier2 }),
    ...(options.multiplier && { multiplier: options.multiplier }),
    ...buyFields(options),
  };
}

export function parseDecimal(value: string): RawNumber {
  if (!PLAIN_DECIMAL.test(value)) throw new InvalidArgumentError("Enter a number such as 10 or 10.50, with no sign, exponent, or leading zeros.");
  return rawNumber(value);
}

export function parseDuration(value: string): { duration: number; unit: string } {
  const match = /^([1-9]\d*)([tsmhd])$/.exec(value);
  if (!match?.[1] || !match[2]) {
    throw new InvalidArgumentError("Enter a whole number followed by t (ticks), s, m, h, or d, such as 5t.");
  }
  return { duration: Number(match[1]), unit: match[2] };
}
