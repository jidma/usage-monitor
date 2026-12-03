// Time limits for awaits on a browser that may hang (a loaded Mac, a stuck Chrome). A wait with no limit is how a cancelled
// switch kept its "sign-in window open" flag for minutes (W2.23.16): every await on the browser in the launch, close, page and
// switch paths goes through one of these. Real timers only; tests use short limits.

/** The awaited work did not finish within its limit. */
export class TimeLimitError extends Error {
  constructor(readonly limitMs: number) {
    super(`no answer within ${limitMs}ms`)
    this.name = 'TimeLimitError'
  }
}

/** The wait was ended by an abort signal. */
export class AbortedError extends Error {
  constructor() {
    super('aborted')
    this.name = 'AbortedError'
  }
}

/**
 * Resolve with `work`, or reject with TimeLimitError after `ms`, or with AbortedError as soon as `signal` aborts. The work itself is
 * not stopped (a promise cannot be); a late result or failure is swallowed so it is never an unhandled rejection. `onLate` receives a
 * late SUCCESS (to release what it holds, e.g. close a browser context that arrived after the caller gave up).
 */
export function withTimeLimit<T>(work: Promise<T>, ms: number, signal?: AbortSignal, onLate?: (value: T) => void): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let over = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const done = (): void => {
      over = true
      if (timer) clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
    }
    const onAbort = (): void => {
      if (over) return
      done()
      reject(new AbortedError())
    }
    if (signal?.aborted) {
      work.then(onLate, () => undefined)
      reject(new AbortedError())
      return
    }
    timer = setTimeout(() => {
      if (over) return
      done()
      reject(new TimeLimitError(ms))
    }, Math.max(1, ms))
    signal?.addEventListener('abort', onAbort, { once: true })
    work.then(
      (value) => {
        if (over) {
          try { onLate?.(value) } catch { /* ignore */ }
          return
        }
        done()
        resolve(value)
      },
      (error: unknown) => {
        if (over) return
        done()
        reject(error)
      }
    )
  })
}

/** Wait for `work` at most `ms` and never throw: true when it finished (even by failing), false when the limit passed. */
export async function settleWithin(work: Promise<unknown>, ms: number): Promise<boolean> {
  try {
    await withTimeLimit(work, ms)
    return true
  } catch (e) {
    return !(e instanceof TimeLimitError)
  }
}
