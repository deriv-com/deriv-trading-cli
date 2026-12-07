import { describe, expect, test } from "vitest";
import { BUILT_IN_SAFETY } from "../src/trade-safety.js";
import { cli } from "./support/cli.js";

const WS = "ws://127.0.0.1:1";
const STOP_LOSS = "Deriv's server stops the run once its loss reaches the strategy's stop_loss threshold. The last stake can take the loss above it.";
const RUN_RULES = [
  `A run keeps buying until it stops or you run \`deriv auto stop <run_id>\`. ${STOP_LOSS}`,
  "On a real account, it follows the real_trading and allow_real_with_yes settings, and the CLI keeps each stake in the run at or below max_stake, a stake limit of 500.00 in the account's currency by default. It limits each stake, not the run's total. --yes works on a real account unless allow_real_with_yes turns it off.",
  "Run `deriv config list` to see the values in effect.",
];
const TRADE_RULES = [
  "On a real account, trades follow the real_trading and allow_real_with_yes settings, and a buy follows max_stake, a stake limit of 500.00 in the account's currency by default. --yes works on a real account unless allow_real_with_yes turns it off.",
  "Run `deriv config list` or `deriv config get <key>` to see the values in effect. To change a setting, edit the config file; `deriv config list` shows where it is.",
];
const AUTO_SUMMARY = "List the automated trading strategies, and start, follow, pause, resume and stop runs. Default: your demo account.";

interface JsonHelp {
  description: string;
  commands: { name: string; description: string }[];
  safety?: string;
}

const jsonHelp = async (argv: string[]) => JSON.parse((await cli([...argv, "--help", "--output", "json"], WS)).stdout) as JsonHelp;
const tableHelp = async (argv: string[]) => {
  const result = await cli([...argv, "--help", "--output", "table"], WS);
  expect(result.code).toBe(0);
  return result.stdout.split("\n");
};
/** The lines after `Usage:` and before the first `Arguments:`, `Options:` or `Commands:` heading. */
const descriptionBlock = (lines: string[]) => {
  const usage = lines.findIndex((line) => line.startsWith("Usage:"));
  const end = lines.findIndex((line, index) => index > usage && /^(Arguments|Options|Commands):$/.test(line));
  expect(usage).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThan(usage);
  return lines.slice(usage + 1, end);
};
/** Whether the line before the first block line starting with `start` (after trimming) is blank. */
const blankBefore = (block: string[], start: string) => {
  const index = block.findIndex((line) => line.trim().startsWith(start));
  return index > 0 && block[index - 1]!.trim() === "";
};
/** The block's paragraphs, each with its lines trimmed and joined with single spaces. */
const paragraphs = (block: string[]) =>
  block
    .map((line) => line.trim())
    .join("\n")
    .trim()
    .split(/\n{2,}/)
    .map((paragraph) => paragraph.split("\n").join(" "));

describe("help safety text in paragraphs", () => {
  test("[HSP-001] start help puts its own sentences, the run rules, the real-account rules and the config pointer in paragraphs", async () => {
    expect((await jsonHelp(["auto", "start"])).description).toBe(
      ["Start a run of a strategy on a symbol. Use --dry-run to check it first.", ...RUN_RULES].join("\n\n"),
    );
  });

  test("[HSP-001] resume help gets the same paragraphs after its own sentence", async () => {
    expect((await jsonHelp(["auto", "resume"])).description).toBe(["Resume a paused run.", ...RUN_RULES].join("\n\n"));
  });

  test.each([
    ["buy", "Buy a contract. Use --dry-run to see the price first."],
    ["sell", "Sell a contract before it expires."],
    ["cancel", "Cancel a Multipliers contract during its deal cancellation period."],
    ["update", "Set or remove a contract's take profit and stop loss, or list past changes."],
  ])("[HSP-002] trade %s help puts the real-account rules and the config pointer in paragraphs", async (name, own) => {
    expect((await jsonHelp(["trade", name])).description).toBe([own, ...TRADE_RULES].join("\n\n"));
  });

  test("[HSP-003] deriv auto help puts the stop-loss sentences in their own paragraph", async () => {
    expect((await jsonHelp(["auto"])).description).toBe(`${AUTO_SUMMARY}\n\n${STOP_LOSS}`);
  });

  test.each([
    [
      ["auto", "start"],
      ["A run keeps buying", "On a real account", "Run `deriv config list`"],
    ],
    [
      ["auto", "resume"],
      ["A run keeps buying", "On a real account", "Run `deriv config list`"],
    ],
    [
      ["trade", "buy"],
      ["On a real account", "Run `deriv config list`"],
    ],
    [["auto"], ["Deriv's server stops the run"]],
  ])("[HSP-004] %j table help keeps a blank line between paragraphs and wraps at 80 on word boundaries", async (argv, starts) => {
    const lines = await tableHelp(argv);
    const block = descriptionBlock(lines);
    for (const start of starts) expect(blankBefore(block, start), start).toBe(true);
    expect(paragraphs(block)).toEqual((await jsonHelp(argv)).description.split("\n\n"));
    for (const line of lines) expect(line.length, line).toBeLessThanOrEqual(80);
  });

  test("[HSP-005] root help keeps its safety paragraph and every list keeps one-line summaries", async () => {
    const root = await jsonHelp([]);
    expect(root.safety).toBe(BUILT_IN_SAFETY);
    expect(root.commands).toContainEqual({ name: "auto", description: AUTO_SUMMARY });
    const auto = await jsonHelp(["auto"]);
    const trade = await jsonHelp(["trade"]);
    expect(auto.commands.find((command) => command.name.startsWith("start"))?.description).toBe("Start a run. Use --dry-run to check it first.");
    expect(trade.commands.find((command) => command.name.startsWith("buy"))?.description).toBe(
      "Buy a contract. Use --dry-run to see the price first.",
    );
    for (const command of [...root.commands, ...auto.commands, ...trade.commands]) expect(command.description, command.name).not.toContain("\n");
  });
});
