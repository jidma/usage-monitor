// Copied from project-mcp-hub apps/hub/src/main/lib/browser-lease.ts @ 2728fcc9868af706cdb28d78c5349e2c410f1b6e; changes: none (verbatim, header line added)
// Browser-session concurrency PRIMITIVES — PURE (no I/O / no timers), deterministic, unit-testable
// with the manual-resolve-promise idiom (B2-001).
//
// One persistent profile = ONE Chromium context at a time (architecture v1.2 §6). Switching
// login↔operate RELAUNCHES the context, so a transition must NOT tear the context down while
// operations hold live pages. The model (chosen over a readers-writer lock — simpler, no starvation):
//
//  - TransitionBarrier — operations run concurrently (different keys), but a TRANSITION
//    (open_login / clear_session) first BLOCKS new operations (they reject-fast as "login-in-progress"
//    rather than queue behind a login the user may never finish), then DRAINS the in-flight ones,
//    then runs exclusively. Transitions serialize against each other (FIFO). The barrier ALWAYS
//    releases in finally, so a thrown/aborted transition can never wedge the provider.
//  - KeyedSerializer — per-key FIFO so two same-key operations can't race one page (fixes v1's
//    same-key race); different keys run concurrently.

/** Thrown by `runOp` when a transition is in progress; the provider maps it to a blocked result. */
export class OperationBlockedError extends Error {
  constructor() {
    super('a browser-session transition (login/clear) is in progress')
    this.name = 'OperationBlockedError'
  }
}

/**
 * Thrown by the edge when a mediated op exceeds its wall-clock deadline (B3-007). The edge tears the leased
 * page down on timeout, so the barrier ALWAYS decrements and a hung op can't wedge a following login/clear;
 * the provider maps this to a typed operation failure.
 */
export class OperationTimeoutError extends Error {
  constructor(readonly deadlineMs: number) {
    super(`a browser operation exceeded its ${deadlineMs}ms deadline`)
    this.name = 'OperationTimeoutError'
  }
}

export interface TransitionBarrier {
  /** True while a transition holds the barrier (new ops are refused). */
  isTransitioning(): boolean
  /** Count of operations currently in flight (a transition waits for this to reach 0). */
  inFlight(): number
  /**
   * Run an operation. Rejects synchronously-eagerly with OperationBlockedError if a transition is in
   * progress; otherwise counts in/out around `fn` (always decrements in finally).
   */
  runOp<T>(fn: () => Promise<T>): Promise<T>
  /**
   * Run a transition EXCLUSIVELY: serialize behind any other transition, then block new ops + drain
   * in-flight ops to 0, then run `fn`. Always releases (transitioning→false) in finally.
   */
  transition<T>(fn: () => Promise<T>): Promise<T>
}

export function createTransitionBarrier(): TransitionBarrier {
  let transitioning = false
  let count = 0
  let drained: Promise<void> = Promise.resolve()
  let resolveDrain: (() => void) | null = null
  // FIFO chain so transitions serialize against each other.
  let transitionChain: Promise<unknown> = Promise.resolve()

  function settleDrainIfIdle(): void {
    if (count === 0 && resolveDrain) {
      const r = resolveDrain
      resolveDrain = null
      r()
    }
  }

  async function runOp<T>(fn: () => Promise<T>): Promise<T> {
    if (transitioning) throw new OperationBlockedError()
    count++
    try {
      return await fn()
    } finally {
      count--
      settleDrainIfIdle()
    }
  }

  function transition<T>(fn: () => Promise<T>): Promise<T> {
    const run = transitionChain.then(async () => {
      transitioning = true // refuse new ops immediately
      if (count > 0) {
        drained = new Promise<void>((res) => {
          resolveDrain = res
        })
        await drained // wait for in-flight ops to finish their page lifecycle
      }
      try {
        return await fn()
      } finally {
        transitioning = false
      }
    })
    transitionChain = run.then(
      () => undefined,
      () => undefined
    )
    return run
  }

  return {
    isTransitioning: () => transitioning,
    inFlight: () => count,
    runOp,
    transition
  }
}

export interface KeyedSerializer {
  /** Run `fn` exclusively per `key` (same key = FIFO serial; different keys = concurrent). */
  runExclusive<T>(key: string, fn: () => Promise<T>): Promise<T>
  /** Number of keys with an active/queued chain (for diagnostics/leak checks). */
  activeKeys(): number
}

export function createKeyedSerializer(): KeyedSerializer {
  const chains = new Map<string, Promise<unknown>>()

  function runExclusive<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = chains.get(key) ?? Promise.resolve()
    const run = prev.then(fn, fn)
    const tail = run.then(
      () => undefined,
      () => undefined
    )
    chains.set(key, tail)
    // Drop the key once this is the last queued work for it (avoid unbounded Map growth).
    void tail.then(() => {
      if (chains.get(key) === tail) chains.delete(key)
    })
    return run
  }

  return { runExclusive, activeKeys: () => chains.size }
}
