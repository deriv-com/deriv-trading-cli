import { check } from "./check.js";

/** The smallest stake, in USD, for each contract type the E2E trades use: one edit when a minimum changes. */
export const STAKES = {
  /** Rise/Fall (`CALL`/`PUT`) and the other options, automation runs included. */
  options: "0.35",
  /** Multipliers (`MULTUP`/`MULTDOWN`). */
  multipliers: "1",
} as const;

/** A refusal that says a stake is below the account's minimum. */
const MINIMUM_STAKE = /\bstake\b[^\n]*\b(?:minimum|at least)\b|\b(?:minimum|at least)\b[^\n]*\bstake\b/i;

/** Fails with `<label>: the minimum stake is accepted` when a run that bought or started nothing says its stake is below the minimum. */
export function checkStake(label: string, code: number | null, stderr: string): void {
  check(label, "the minimum stake is accepted", code === 0 || !MINIMUM_STAKE.test(stderr));
}
