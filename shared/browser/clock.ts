// Copied (subset) from project-mcp-hub apps/hub/src/main/lib/clock.ts @ 2728fcc9868af706cdb28d78c5349e2c410f1b6e
// changes: ONLY `systemMonotonicClock`, `Stopwatch`/`startStopwatch` and `Deadline`/`startDeadline` are kept (their
// bodies are verbatim); the branded `MonotonicMs`/`WallClockMs` types from project's shared/wall-clock are replaced by
// plain numbers (`MonotonicClock = () => number`); the long essay header is dropped; `wallClockIso` is added as a
// one-liner for the logger and store (the only place `Date` is read for a STAMP). Durations use the monotonic clock,
// stamps use `wallClockIso`; never subtract two stamps (the rule of the original file).

/** A monotonic reading in milliseconds (project brands this type; here it is a plain number). */
export type MonotonicClock = () => number

/** The real monotonic clock. `performance.now()` is CLOCK_MONOTONIC, not the wall clock. */
export const systemMonotonicClock: MonotonicClock = () => performance.now()

/** A duration in progress. Hand it around; ask it how long, as often as you like. */
export interface Stopwatch {
  /** Whole milliseconds since it started (or was last restarted), FLOORED so it can never over-report. */
  elapsedMs(): number
  /** Start measuring again from now. */
  restart(): void
}

/** Begin measuring. The clock is injectable so a suite drives an hour in microseconds; the default is the real one. */
export function startStopwatch(clock: MonotonicClock = systemMonotonicClock): Stopwatch {
  let from = clock()
  return {
    elapsedMs: () => Math.floor(clock() - from),
    restart: () => {
      from = clock()
    }
  }
}

/** A budget being spent. The other half of a stopwatch: not "how long so far" but "how much is left". */
export interface Deadline {
  /** Milliseconds left before the budget is spent. Never negative: an overrun is 0, not a negative wait. */
  remainingMs(): number
  /** True once the budget has actually been spent, on the clock that measures it. */
  expired(): boolean
}

/** Start spending `budgetMs`, from now, on a monotonic clock. */
export function startDeadline(budgetMs: number, clock: MonotonicClock = systemMonotonicClock): Deadline {
  const spent = startStopwatch(clock)
  const budget = Math.max(0, budgetMs)
  return {
    remainingMs: () => Math.max(0, budget - spent.elapsedMs()),
    expired: () => spent.elapsedMs() >= budget
  }
}

/** The wall clock as ISO-8601 UTC, for a stamp that is stored or read by another process. */
export function wallClockIso(): string {
  return new Date().toISOString()
}
