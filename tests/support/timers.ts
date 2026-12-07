import { vi } from "vitest";

export interface TrackedTimers {
  /** How many timers of the tracked delays are still waiting. */
  live(): number;
  /** Every tracked delay started so far, in order, including timers that have fired or been cleared. */
  delays(): number[];
  /** Runs the oldest waiting tracked timer now, after `beforeRun` has been called with its delay. */
  fire(beforeRun?: (ms: number) => void): void;
  restore(): void;
}

export interface TrackTimersOptions {
  /** Keeps the tracked timers from ever firing on their own, so only `fire()` runs them. */
  hold?: boolean;
}

const NEVER_MS = 0x7fffffff;

type Start = (...args: unknown[]) => NodeJS.Timeout;
type Stop = (id: unknown) => void;
interface Waiting {
  ms: number;
  handler: (...args: unknown[]) => void;
  args: unknown[];
}

/** Tracks the timers started with any of `delays` milliseconds that have neither fired nor been cleared, so a leaked CLI timer shows up. */
export function trackTimers(...delays: number[]): TrackedTimers;
export function trackTimers(options: TrackTimersOptions, ...delays: number[]): TrackedTimers;
export function trackTimers(first?: TrackTimersOptions | number, ...rest: number[]): TrackedTimers {
  const options: TrackTimersOptions = typeof first === "object" ? first : {};
  const delays = typeof first === "number" ? [first, ...rest] : rest;
  const hold = options.hold === true;
  const waiting = new Map<unknown, Waiting>();
  const scheduled: number[] = [];
  const start = globalThis.setTimeout as unknown as Start;
  const stop = globalThis.clearTimeout as unknown as Stop;
  const started = vi.spyOn(globalThis, "setTimeout").mockImplementation(((handler: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
    if (ms === undefined || !delays.includes(ms)) return start(handler, ms, ...args);
    scheduled.push(ms);
    const id = hold
      ? start(() => {}, NEVER_MS)
      : start(
          (...fired: unknown[]) => {
            waiting.delete(id);
            handler(...fired);
          },
          ms,
          ...args,
        );
    if (hold) id.unref();
    waiting.set(id, { ms, handler, args });
    return id;
  }) as unknown as typeof setTimeout);
  const cleared = vi.spyOn(globalThis, "clearTimeout").mockImplementation(((id: unknown) => {
    waiting.delete(id);
    stop(id);
  }) as unknown as typeof clearTimeout);
  return {
    live: () => waiting.size,
    delays: () => [...scheduled],
    fire: (beforeRun) => {
      const oldest = waiting.entries().next();
      if (oldest.done) throw new Error("No tracked timer is waiting.");
      const [id, { ms, handler, args }] = oldest.value;
      waiting.delete(id);
      stop(id);
      beforeRun?.(ms);
      handler(...args);
    },
    restore: () => {
      if (hold) {
        for (const id of waiting.keys()) stop(id);
        waiting.clear();
      }
      started.mockRestore();
      cleared.mockRestore();
    },
  };
}
