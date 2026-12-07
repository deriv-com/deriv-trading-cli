import type { Command } from "commander";
import type { CommandDeps } from "./command-deps.js";
import {
  addContractOptions,
  addGrowthRateOption,
  buyFields,
  contractPayload,
  withContractsHint,
  type BuyContractOptions,
  type ContractOptions,
} from "./contract-options.js";
import { writeData } from "./output.js";
import { request, toRow } from "./public-api.js";

export function addQuoteCommand(program: Command, { io, format, context }: CommandDeps): void {
  const command = program
    .command("quote")
    .description("Get the price of a contract before you trade. No sign-in needed.")
    .argument("<symbol>", "Symbol, such as R_100.");
  addGrowthRateOption(addContractOptions(command, (same) => same.option("--currency <currency>", "Currency of the amount.", "USD"))).action(
    async (symbol: string, options: ContractOptions & Pick<BuyContractOptions, "growthRate"> & { currency: string }) => {
      const payload = { ...contractPayload(symbol, options, options.currency), ...buyFields(options) };
      const reply = await request(context, payload).catch((error: unknown) => {
        throw withContractsHint(error);
      });
      writeData(toRow(reply.proposal), format, io.stdout);
    },
  );
}
