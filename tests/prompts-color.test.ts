import { PassThrough, Writable } from "node:stream";
import { describe, expect, test, vi } from "vitest";

vi.hoisted(() => {
  delete process.env.NO_COLOR;
  process.env.FORCE_COLOR = "1";
});

const terminalFor = vi.hoisted(() => ({ stdin: undefined as unknown, stderr: undefined as unknown }));

vi.mock("@inquirer/prompts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@inquirer/prompts")>();
  return {
    input: (config: Parameters<typeof actual.input>[0], context: Parameters<typeof actual.input>[1]) =>
      actual.input(config, { ...context, input: terminalFor.stdin as PassThrough, output: terminalFor.stderr as Writable }),
  };
});

const { liveTradePrompt, terminalPrompts, withPromptColor } = await import("../src/prompts.js");

const STYLE = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`);
const QUESTION = "Place this trade with real money? (y/N)";
const LINES = ["REAL MONEY · Account ROT90000002", "  Stake 10.00 USD · Payout 19.55 USD · 5 ticks", QUESTION];

function terminal() {
  let written = "";
  const output = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      written += chunk.toString();
      callback();
    },
  });
  const input = new PassThrough();
  terminalFor.stdin = input;
  terminalFor.stderr = output;
  return { input, output, raw: () => written };
}

function card() {
  return { lines: LINES, onChange: () => () => {}, answer: vi.fn() };
}

describe("real-money confirmation color", () => {
  test("[CLS-002] the live card and question carry no color or style code when color is off, even answered", async () => {
    const { input, output, raw } = terminal();
    const answer = liveTradePrompt({ card: card(), color: false }, { input, output, signal: new AbortController().signal });
    await vi.waitFor(() => expect(raw()).toContain(QUESTION));
    input.write("y\r");
    await expect(answer).resolves.toBe("y");
    expect(raw()).toContain("✔");
    expect(raw()).not.toMatch(STYLE);
  });

  test("[CLS-002] the live card keeps inquirer's styling when color is on", async () => {
    const { input, output, raw } = terminal();
    const answer = liveTradePrompt({ card: card() }, { input, output, signal: new AbortController().signal });
    await vi.waitFor(() => expect(raw()).toContain(QUESTION));
    input.write("y\r");
    await answer;
    expect(raw()).toMatch(STYLE);
  });

  test("[CLS-002] the one-line question carries no color or style code when color is off", async () => {
    const { input, raw } = terminal();
    const answer = terminalPrompts.confirmTrade(QUESTION, undefined, false);
    await vi.waitFor(() => expect(raw()).toContain(QUESTION));
    input.write("y\r");
    await expect(answer).resolves.toBe("y");
    expect(raw()).toContain("✔");
    expect(raw()).not.toMatch(STYLE);
  });

  test("[CLS-002] the one-line question keeps inquirer's styling when color is on", async () => {
    const { input, raw } = terminal();
    const answer = terminalPrompts.confirmTrade(QUESTION);
    await vi.waitFor(() => expect(raw()).toContain(QUESTION));
    input.write("y\r");
    await answer;
    expect(raw()).toMatch(STYLE);
  });

  test("[CLS-002] withPromptColor passes color false down only when color is off", async () => {
    const calls: (boolean | undefined)[] = [];
    const prompts = {
      confirmTrade: async (_message: string, _signal?: AbortSignal, color?: boolean) => (calls.push(color), "y"),
      confirmTradeLive: async (_card: unknown, _signal: AbortSignal, color?: boolean) => (calls.push(color), "y"),
    };
    expect(withPromptColor(prompts, true)).toBe(prompts);
    const plain = withPromptColor(prompts, false);
    await plain.confirmTrade("Sure?");
    await plain.confirmTradeLive(card(), new AbortController().signal);
    expect(calls).toEqual([false, false]);
  });
});
