// deriveStatus (architecture §7.4). PURE. Order matters: the first matching rule wins.

import type { AuthState } from '../browser/browser-auth.js'
import type { CodexDetails, SourceSnapshot, SourceStatus, UsageWindow } from './snapshot.js'

export interface StatusSettings {
  /** Refresh interval in seconds; a source older than 3 intervals is stale. */
  intervalSec: number
  /** A window at or above this percentage is `high` (default 80). */
  highPercent: number
}

export const DEFAULT_STATUS_SETTINGS: StatusSettings = { intervalSec: 300, highPercent: 80 }

/** The part of a SourceSnapshot the decision reads. `claude.cedar_ember.at_limit` is deliberately NOT an input. */
export interface StatusInput {
  auth: AuthState
  fetchedAt: string | null
  lastError: SourceSnapshot['lastError']
  windows: readonly Pick<UsageWindow, 'usedPercent'>[]
  codex?: Pick<CodexDetails, 'limitReached' | 'allowed'>
}

const NEEDS_LOGIN: readonly AuthState[] = ['login-required', 'expired', 'login-in-progress']

export function deriveStatus(source: StatusInput, now: Date, settings: StatusSettings = DEFAULT_STATUS_SETTINGS): SourceStatus {
  if (NEEDS_LOGIN.includes(source.auth)) return 'needs-login'

  if (source.fetchedAt === null) return source.lastError ? 'error' : 'stale'
  const fetched = Date.parse(source.fetchedAt)
  if (!Number.isFinite(fetched)) return source.lastError ? 'error' : 'stale'
  if (now.getTime() - fetched > 3 * settings.intervalSec * 1000) return 'stale'

  const percents = source.windows.map((w) => w.usedPercent).filter((p): p is number => typeof p === 'number')
  if (percents.some((p) => p >= 100) || source.codex?.limitReached === true || source.codex?.allowed === false) return 'limit-hit'
  if (percents.some((p) => p >= settings.highPercent)) return 'high'
  return 'ok'
}

/** Worst first: needs-login > error > stale > limit-hit > high > ok. An account with no sources is `stale`. */
const SEVERITY: readonly SourceStatus[] = ['needs-login', 'error', 'stale', 'limit-hit', 'high', 'ok']

export function accountStatus(statuses: readonly SourceStatus[]): SourceStatus {
  if (statuses.length === 0) return 'stale'
  return SEVERITY.find((s) => statuses.includes(s)) ?? 'ok'
}
