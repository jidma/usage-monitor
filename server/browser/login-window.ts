// Observe only the lifetime of plain account Chrome. No page, CDP or Playwright access.
import type { LoginOutcome } from '@usage-monitor/shared/browser/browser-target.js'
import type { PlainWindow } from './plainChrome.js'
import { withTimeLimit } from './timeLimit.js'

export interface LoginSignals { finish(): void; cancel(): void }

export async function runLoginWindow(
  open: (signal: AbortSignal) => Promise<PlainWindow>,
  deadlineMs: number,
  onSignals: (signals: LoginSignals | null) => void
): Promise<LoginOutcome> {
  const controller = new AbortController()
  let settle!: (outcome: LoginOutcome) => void
  let ended = false
  const outcome = new Promise<LoginOutcome>((resolve) => { settle = resolve })
  const end = (value: LoginOutcome): void => {
    if (ended) return
    ended = true
    settle(value)
    controller.abort()
  }
  const timer = setTimeout(() => end('failed'), Math.max(1, deadlineMs))
  onSignals({ finish: () => end('reached'), cancel: () => end('failed') })
  let window: PlainWindow | undefined
  try {
    window = await withTimeLimit(open(controller.signal), deadlineMs, controller.signal)
    void window.closed.then(() => end('reached'))
    return await outcome
  } catch {
    end('failed')
    return await outcome
  } finally {
    clearTimeout(timer)
    controller.abort()
    try {
      if (window) { try { await window.close() } finally { await window.closed } }
    } finally { onSignals(null) }
  }
}
