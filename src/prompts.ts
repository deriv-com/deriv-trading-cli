import { createPrompt, isEnterKey, makeTheme, useEffect, useKeypress, usePrefix, useState } from "@inquirer/core";
import { input } from "@inquirer/prompts";

/** A real-money card whose lines change while its question waits; the last line is the question. */
export interface LiveCard {
  lines: readonly string[];
  /** False while the last line is a plain line, not a question: keys but Ctrl+C are ignored. Read on each change; missing means true. */
  answerable?: boolean;
  /** Calls `listener` with the new lines on each change; returns a function that stops it. */
  onChange(listener: (lines: readonly string[]) => void): () => void;
  /** Called when the user presses Enter; the card stops changing. */
  answer(): void;
}

/** The questions the CLI asks in a terminal; Ctrl+C rejects with an error named `ExitPromptError`. */
export interface Prompts {
  /** Asks the real-account trade question until the user answers or `signal` aborts. */
  confirmTrade(message: string, signal?: AbortSignal): Promise<string>;
  /** Asks a live card's question, redrawing the card on each change; `signal` closes it with an `AbortPromptError`. */
  confirmTradeLive(card: LiveCard, signal: AbortSignal): Promise<string>;
}

/** A free-text question under a card that is redrawn whenever the card changes; while the card isn't answerable, it is shown with no question. */
export const liveTradePrompt = createPrompt<string, { card: LiveCard }>(({ card }, done) => {
  const theme = makeTheme();
  const [status, setStatus] = useState("idle");
  const [{ lines, answerable }, setShown] = useState({ lines: card.lines, answerable: card.answerable !== false });
  const [value, setValue] = useState("");
  const prefix = usePrefix({ status, theme });
  useEffect(() => card.onChange((next) => setShown({ lines: next, answerable: card.answerable !== false })), []);
  useEffect(
    (rl) => {
      if (answerable) return;
      rl.clearLine(0);
      setValue("");
    },
    [answerable],
  );
  useKeypress((key, rl) => {
    if (status !== "idle") return;
    if (!answerable) {
      rl.clearLine(0);
      return;
    }
    if (isEnterKey(key)) {
      card.answer();
      setStatus("done");
      done(value);
    } else {
      setValue(rl.line);
    }
  });
  if (!answerable) return lines.join("\n");
  const question = `${prefix} ${theme.style.message(lines.at(-1) ?? "", status)} ${status === "done" ? theme.style.answer(value) : value}`;
  return [...lines.slice(0, -1), question].join("\n");
});

export const terminalPrompts: Prompts = {
  confirmTrade: (message, signal) => input({ message }, { output: process.stderr, ...(signal !== undefined && { signal }) }),
  confirmTradeLive: (card, signal) => liveTradePrompt({ card }, { output: process.stderr, signal }),
};
