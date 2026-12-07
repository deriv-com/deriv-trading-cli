import { PassThrough, Writable } from "node:stream";
import { stripVTControlCharacters } from "node:util";
import { describe, expect, test, vi } from "vitest";

const inquirer = vi.hoisted(() => ({
  input: vi.fn(async () => "y"),
}));

vi.mock("@inquirer/prompts", () => inquirer);

const { liveTradePrompt, terminalPrompts } = await import("../src/prompts.js");

describe("terminalPrompts.confirmTrade", () => {
  test("[TSAF-002] asks the trade question as free text on stderr, with no default answer", async () => {
    await expect(terminalPrompts.confirmTrade("Sell contract 1 on REAL account ROT90000002? (y/N)")).resolves.toBe("y");
    const [config, context] = inquirer.input.mock.calls[0] as unknown as [Record<string, unknown>, Record<string, unknown>];
    expect(config).toEqual({ message: "Sell contract 1 on REAL account ROT90000002? (y/N)" });
    expect(context).toEqual({ output: process.stderr });
  });
});

describe("liveTradePrompt", () => {
  const QUESTION = "Place this trade with real money? (y/N)";
  const first = ["REAL MONEY · Account ROT90000002", "  Stake 10.00 USD · Payout 19.55 USD · 5 ticks", QUESTION];
  const second = ["REAL MONEY · Account ROT90000002", "  Stake 10.05 USD · Payout 19.60 USD · 5 ticks", QUESTION];

  function liveCard(lines: readonly string[]) {
    const listeners = new Set<(lines: readonly string[]) => void>();
    return {
      card: {
        lines,
        onChange: (listener: (lines: readonly string[]) => void) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
        answer: vi.fn(),
      },
      push: (next: readonly string[]) => listeners.forEach((listener) => listener(next)),
      listeners,
    };
  }

  function terminal() {
    let written = "";
    const output = new Writable({
      write(chunk: Buffer, _encoding, callback) {
        written += chunk.toString();
        callback();
      },
    });
    return { input: new PassThrough(), output, text: () => stripVTControlCharacters(written) };
  }

  test("[TRD-014] shows the card with the question last, redraws on a change and resolves with the typed text on Enter", async () => {
    const { card, push, listeners } = liveCard(first);
    const { input, output, text } = terminal();
    const answer = liveTradePrompt({ card }, { input, output, signal: new AbortController().signal });
    await vi.waitFor(() => expect(text()).toContain(QUESTION));
    expect(text()).toContain("  Stake 10.00 USD · Payout 19.55 USD · 5 ticks");
    expect(text().indexOf("REAL MONEY")).toBeLessThan(text().indexOf(QUESTION));
    push(second);
    await vi.waitFor(() => expect(text()).toContain("  Stake 10.05 USD · Payout 19.60 USD · 5 ticks"));
    input.write("y\r");
    await expect(answer).resolves.toBe("y");
    expect(listeners.size).toBe(0);
  });

  test("[TRD-014] Enter calls the card's answer before the prompt resolves", async () => {
    const { card } = liveCard(first);
    const { input, output, text } = terminal();
    const order: string[] = [];
    card.answer.mockImplementation(() => void order.push("answer"));
    const answer = liveTradePrompt({ card }, { input, output, signal: new AbortController().signal });
    void answer.then(() => order.push("resolved"));
    await vi.waitFor(() => expect(text()).toContain(QUESTION));
    input.write("y");
    await vi.waitFor(() => expect(text()).toContain(`${QUESTION} y`));
    expect(card.answer).not.toHaveBeenCalled();
    input.write("\r");
    await expect(answer).resolves.toBe("y");
    expect(order).toEqual(["answer", "resolved"]);
  });

  test("[TRD-014] an aborted signal rejects with AbortPromptError", async () => {
    const { card } = liveCard(first);
    const { input, output } = terminal();
    const controller = new AbortController();
    const answer = liveTradePrompt({ card }, { input, output, signal: controller.signal });
    controller.abort();
    await expect(answer).rejects.toMatchObject({ name: "AbortPromptError" });
  });

  describe("a card that can't be answered", () => {
    const SELL_QUESTION = "Sell this contract with real money? (y/N)";
    const HELD = "Sell is available once your contract is worth more than your stake.";
    const held = ["REAL MONEY · Account ROT90000002", "  Profit or loss: -0.57 USD", HELD];
    const sellable = ["REAL MONEY · Account ROT90000002", "  You get: about 9.47 USD (market price) · Profit or loss: -0.53 USD", SELL_QUESTION];

    function heldCard() {
      const live = liveCard(held);
      const card = Object.assign(live.card, { answerable: false });
      return {
        ...live,
        card,
        push: (next: readonly string[], answerable: boolean) => {
          card.answerable = answerable;
          live.push(next);
        },
      };
    }

    test("[TRD-020] shows every line plainly, with no question, and ignores typed text and Enter", async () => {
      const { card } = heldCard();
      const { input, output, text } = terminal();
      let settled = false;
      const answer = liveTradePrompt({ card }, { input, output, signal: new AbortController().signal });
      void answer.then(
        () => (settled = true),
        () => (settled = true),
      );
      await vi.waitFor(() => expect(text()).toContain(HELD));
      expect(text()).not.toContain("?");
      input.write("y\r");
      input.write("\r");
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(settled).toBe(false);
      expect(card.answer).not.toHaveBeenCalled();
      expect(text()).not.toMatch(new RegExp(`${HELD.replace(/\./g, "\\.")} y`));
    });

    test("[TRD-020] the question comes back empty on an answerable update, and y then answers", async () => {
      const { card, push } = heldCard();
      const { input, output, text } = terminal();
      const answer = liveTradePrompt({ card }, { input, output, signal: new AbortController().signal });
      await vi.waitFor(() => expect(text()).toContain(HELD));
      input.write("y");
      push(sellable, true);
      await vi.waitFor(() => expect(text()).toContain(SELL_QUESTION));
      const shown = text();
      expect(shown.slice(shown.lastIndexOf(SELL_QUESTION) + SELL_QUESTION.length).trim()).toBe("");
      input.write("y\r");
      await expect(answer).resolves.toBe("y");
      expect(card.answer).toHaveBeenCalledTimes(1);
    });

    test("[TRD-020] text typed before the question hides is dropped", async () => {
      const live = liveCard(sellable);
      const card = Object.assign(live.card, { answerable: true });
      const { input, output, text } = terminal();
      const answer = liveTradePrompt({ card }, { input, output, signal: new AbortController().signal });
      await vi.waitFor(() => expect(text()).toContain(SELL_QUESTION));
      input.write("n");
      await vi.waitFor(() => expect(text()).toContain(`${SELL_QUESTION} n`));
      card.answerable = false;
      live.push(held);
      await vi.waitFor(() => expect(text()).toContain(HELD));
      card.answerable = true;
      live.push(sellable);
      await vi.waitFor(() => expect(text().lastIndexOf(SELL_QUESTION)).toBeGreaterThan(text().lastIndexOf(HELD)));
      input.write("y\r");
      await expect(answer).resolves.toBe("y");
    });

    test("[TRD-020] an update that hides the question renders once, with no question line", async () => {
      const live = liveCard(sellable);
      const card = Object.assign(live.card, { answerable: true });
      const { input, output, text } = terminal();
      const answer = liveTradePrompt({ card }, { input, output, signal: new AbortController().signal });
      await vi.waitFor(() => expect(text()).toContain(SELL_QUESTION));
      card.answerable = false;
      live.push(held);
      await vi.waitFor(() => expect(text()).toContain(HELD));
      expect(text().split(HELD)).toHaveLength(2);
      expect(text()).not.toMatch(new RegExp(`\\? ${HELD.replace(/\./g, "\\.")}`));
      input.write("\x03");
      await expect(answer).rejects.toMatchObject({ name: "ExitPromptError" });
    });

    test("[TRD-020] Ctrl+C while the question is hidden rejects with ExitPromptError", async () => {
      const { card } = heldCard();
      const { input, output, text } = terminal();
      const answer = liveTradePrompt({ card }, { input, output, signal: new AbortController().signal });
      await vi.waitFor(() => expect(text()).toContain(HELD));
      input.write("\x03");
      await expect(answer).rejects.toMatchObject({ name: "ExitPromptError" });
    });
  });

  test("[TRD-014] Ctrl+C rejects with ExitPromptError", async () => {
    const { card } = liveCard(first);
    const { input, output, text } = terminal();
    const answer = liveTradePrompt({ card }, { input, output, signal: new AbortController().signal });
    await vi.waitFor(() => expect(text()).toContain(QUESTION));
    input.write("\x03");
    await expect(answer).rejects.toMatchObject({ name: "ExitPromptError" });
  });
});
