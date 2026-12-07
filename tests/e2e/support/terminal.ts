import { spawn } from "node:child_process";
import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { CLI_PATH, CLI_TIMEOUT_MS, cliEnv, exitOf, REPO_ROOT } from "./cli.js";

/** `words` as one POSIX shell command line, each word single-quoted. */
export function shellWords(words: readonly string[]): string {
  return words.map((word) => `'${word.replaceAll("'", "'\\''")}'`).join(" ");
}

const ESC = String.fromCharCode(0x1b);
const BEL = String.fromCharCode(0x07);
/** Terminal escape sequences (CSI, OSC and two-character escapes) and carriage returns. */
const CONTROL_CODES = new RegExp(`${ESC}\\[[0-?]*[ -/]*[@-~]|${ESC}\\][^${BEL}${ESC}]*(?:${BEL}|${ESC}\\\\)|${ESC}[ -~]|\\r`, "g");

/** `text` without terminal control codes, so a card's lines can be matched. */
export function stripControlCodes(text: string): string {
  return text.replace(CONTROL_CODES, "");
}

/** util-linux `script`'s arguments to run `command` in a pseudo-terminal, quietly, exiting with its exit code and keeping no log. */
export function scriptArgs(command: string): string[] {
  return ["-q", "-e", "-c", command, "/dev/null"];
}

export interface CardOptions {
  configHome: string;
  /** What to type, followed by Enter, once the card's question shows. */
  answer: "yes" | "no";
  /** The card's question line. */
  question: RegExp;
  timeoutMs?: number;
}

/** The exit code (`null` when killed for its time limit), whether the question showed, the terminal's text without control codes, and stdout. */
export interface CardResult {
  code: number | null;
  asked: boolean;
  card: string;
  stdout: string;
}

/**
 * Runs `node dist/cli.js ...args` under `script`, so stdin and stderr are a terminal and a real-account card shows, answers its
 * question once it shows, and resolves the result; stdout goes to a file in the config folder, so it stays JSON. Nothing is written anywhere else.
 */
export async function runCard(args: string[], { configHome, answer, question, timeoutMs = CLI_TIMEOUT_MS }: CardOptions): Promise<CardResult> {
  const stdoutFile = join(configHome, "card-stdout.json");
  const command = `${shellWords([process.execPath, CLI_PATH, ...args])} > ${shellWords([stdoutFile])}`;
  const child = spawn("script", scriptArgs(command), { cwd: REPO_ROOT, env: cliEnv(process.env, configHome), stdio: ["pipe", "pipe", "ignore"] });
  let output = "";
  let asked = false;
  child.stdin.on("error", () => undefined);
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    output += chunk;
    if (!asked && question.test(stripControlCodes(output))) {
      asked = true;
      child.stdin.write(`${answer}\r`);
    }
  });
  const code = await exitOf(child, timeoutMs);
  child.stdin.destroy();
  const stdout = await readFile(stdoutFile, "utf8").catch(() => "");
  await rm(stdoutFile, { force: true });
  return { code, asked, card: stripControlCodes(output), stdout };
}
