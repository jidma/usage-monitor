// Plain Chrome Switch runs inside the account provider lease. The user handles the page; the
// after-switch account check (the monitor's own "in use on this computer" marker). No login, token or keychain access here.

import type { ActiveTracker } from '../accounts/activeTracker.js'
import type { BrowserProvider } from '../browser/browser-provider.js'
import type { Logger } from '@usage-monitor/shared/browser/logger.js'
import { AbortedError } from '../browser/timeLimit.js'
import { SwitchBrowserError } from './browserError.js'
import type { ActiveCheck, SwitchBrowser, SwitchService } from './cliLogin.js'

export function createSwitchBrowser(deps: {
  providerFor(accountId: string): Pick<BrowserProvider, 'runSwitchSession'> | undefined
  now?: () => number
  sleep?: (ms: number) => Promise<void>
  logger?: Logger
}): SwitchBrowser {
  return {
    async run(input) {
      const provider = deps.providerFor(input.accountId)
      if (!provider) throw new SwitchBrowserError('busy', 'unknown account')
      try {
        return await provider.runSwitchSession(async (session) => {
          const window = await session.open(input.url)
          input.report('needs-you')
          await window.closed
          return 'window-closed' as const
        }, { signal: input.signal })
      } catch (e) {
        if (e instanceof SwitchBrowserError) throw e
        if (e instanceof AbortedError) throw new SwitchBrowserError('cancelled', 'cancelled')
        // The lease could not be taken: the browser is busy with a login window or another session (a retry fixes it), or the monitor is
        // stopping. Nothing was clicked here, and the link is NOT offered: Chrome was not the problem.
        deps.logger?.warn('switch browser session failed', { errorName: e instanceof Error ? e.name : typeof e })
        throw new SwitchBrowserError('busy', 'the account browser is busy')
      }
    }
  }
}

/** After a successful sign-in: re-read the Mac's login and say whether it is the account that was asked for. */
export function createActiveCheck(active: Pick<ActiveTracker, 'refreshLocal' | 'view'>): (service: SwitchService, accountId: string) => Promise<ActiveCheck> {
  return async (service, accountId) => {
    await active.refreshLocal()
    const v = active.view()
    const key = service === 'claude' ? 'claudeCode' : 'codex'
    if (v.perAccount[accountId]?.[key] === true) return 'match'
    const m = v.monitor[key]
    if (m.state === 'matched' && m.accountId !== accountId) return 'other'
    if (m.state === 'unmonitored' || m.state === 'ambiguous') return 'other'
    return 'unknown'
  }
}
