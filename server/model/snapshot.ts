import type {PlanMap,PlanRefs} from './plans.js'
// Snapshot types (architecture §7.2, post-spike). Types only: the parsers build every value field by field, and the
// strings that reach these fields have passed the charset and length caps of §7.3 (see adapters/sanitize.ts).

import type { AuthState } from '../browser/browser-auth.js'
import type { WindowPace } from './pace.js'
import type { ProviderPace } from './providerPace.js'
import type { BothOut } from './bothOut.js'
import type { NextResets } from './nextResets.js'
import type { ChromeUpdateNotice } from './chromeUpdate.js'

export type SourceKind = 'claude' | 'codex'
export type SourceStatus = 'ok' | 'high' | 'limit-hit' | 'needs-login' | 'stale' | 'error'
export type ErrorCategory =
  | 'bot-challenge' | 'not-authenticated' | 'no-usable-org' | 'rate-limited'
  | 'target-unreachable' | 'timeout' | 'parse' | 'http' | 'other'

export type WindowKind =
  | 'session' | 'weekly' | 'weekly-scoped'          // claude limits[] kinds session / weekly_all / weekly_scoped
  | 'weekly-opus' | 'weekly-sonnet'                  // claude seven_day_opus / seven_day_sonnet when non-null
  | 'codex-primary' | 'codex-secondary' | 'other'

export interface UsageWindow {
  kind: WindowKind
  label: string                  // "Session", "Weekly", "Fable", "Codex weekly", "Codex 5h", or the raw kind (<= 40 chars)
  scope: string | null           // claude limits[].scope (enum, <= 40 chars); null when absent
  usedPercent: number | null     // 0-100, may exceed 100; never rescaled
  resetsAt: string | null        // ISO-8601 UTC; null = idle (claude session not started)
  windowSeconds: number | null   // codex limit_window_seconds
  severity: string | null        // claude limits[].severity (enum, <= 24 chars)
  active: boolean | null         // claude limits[].is_active
  /** Consumption speed and projection from the history (set by the scheduler, never by a parser); null/absent = none. */
  pace?: WindowPace | null
}

export type ResetStatus = 'available' | 'redeemed' | 'expired' | 'other'

export interface ResetItem {      // one claude grant or one codex reset credit
  type: string | null            // claude grant.type / codex reset_type ("full", ...)
  label: string | null           // claude grant.label (<= 80 chars); null for codex
  status: ResetStatus
  count: number                  // claude resets_left; codex 1
  total: number | null           // claude resets_total; codex null
  grantedAt: string | null       // claude starts_at / codex granted_at
  expiresAt: string | null       // claude ends_at / codex expires_at
  redeemedAt: string | null      // codex redeemed_at
  usableNow: boolean | null      // claude usable_now
  clears: string[]               // claude clears[] (enum labels, e.g. five_hour, seven_day), else []
}

export interface LimitResets {
  available: number              // claude sum of resets_left of usable grants; codex available_count
  applicableNow: number | null   // codex applicable_available_count
  items: ResetItem[]             // claude: grants; codex: credits[] with status available
  history30d: ResetItem[] | null // codex only: every credits[] item granted in the last 30 days (Usage > History tab)
  eligible: boolean | null       // claude cedar_ember.eligible
  atLimit: boolean | null        // claude cedar_ember.at_limit
  cooldownUntil: string | null   // claude cedar_ember.cooldown_until
  asOf: string                   // when this section was last parsed OK
}

export interface CreditTranche {
  grantedMinor: number
  remainingMinor: number
  grantedAt: string | null
  expiresAt: string | null
  scopeKind: string | null
}

export interface Credits {
  balance: number | null         // claude balance.credits.amount_minor / 10^exponent (falls back to balance_credits);
                                 // codex Number(credits.balance), a decimal STRING
  unit: 'usd' | 'credits' | string   // claude currency lower-cased; codex 'credits'
  unlimited: boolean | null      // codex
  hasCredits: boolean | null     // codex
  overageLimitReached: boolean | null  // codex
  nextExpiresAt: string | null   // claude next_expires_at
  autoReload: boolean | null     // claude auto_reload_settings present (null field = off) [assumed field location]
  tranches: CreditTranche[]      // claude; [] for codex
  approxMessages: { local: [number, number] | null; cloud: [number, number] | null } | null  // codex, only 2-number arrays
  asOf: string
}

export interface ClaudeDetails {
  breakdown: { key: string; label: string; percent: number }[] | null   // seven_day_breakdown.rows (<= 12 rows, labels <= 40)
  breakdownAsOf: string | null
  scopedShares: { limitIndex: number; usedPercentOfWeekly: number | null; allowancePercentOfWeekly: number | null }[]
  extraUsage: { enabled: boolean | null; monthlyLimit: number | null; usedCredits: number | null; utilization: number | null;
                currency: string | null; spendLimitReached: boolean | null; userDisabled: boolean | null } | null
  spend: { usedMinor: number | null; exponent: number | null; currency: string | null; limitMinor: number | null;
           percent: number | null; enabled: boolean | null } | null
  orgCount: number | null
}

export interface CodexDetails {
  allowed: boolean | null
  limitReached: boolean | null
  limitReachedType: string | null      // rate_limit_reached_type (enum <= 40)
  spendControlReached: boolean | null
  extraWindows: UsageWindow[]          // code_review_rate_limit / additional_rate_limits IF they carry a window shape
}

export interface SourceSnapshot {
  accountId: string
  source: SourceKind
  status: SourceStatus
  auth: AuthState
  loginInProgress: boolean
  plan: string | null                  // exact selected-org Claude tier (legacy cedar fallback); exact Codex planType
  windows: UsageWindow[]
  limitResets: LimitResets | null
  credits: Credits | null
  claude?: ClaudeDetails
  codex?: CodexDetails
  fetchedAt: string | null             // last successful parse of the REQUIRED document
  attemptedAt: string | null
  /** Hard HTTP 429 deadline, retained separately from transient backoff across restarts. */
  retryAfterAt?: string | null
  nextAttemptAt: string | null
  lastError: { category: ErrorCategory; at: string; detail: string; networkCode?: string } | null
  warnings: string[]                   // fixed vocabulary, e.g. "credits unavailable", "resets unavailable"
}

// "In use on this computer" (marker design): which monitored account Claude Code / Codex on the owner's Mac use right now. Booleans, a state
// word and OUR OWN account id only: never a site id, an email or a hash.
export interface ActiveFlags { claudeCode: boolean; codex: boolean }   // codex is always false for an account without the codex source
export type ActiveState = 'matched' | 'unmonitored' | 'ambiguous' | 'unknown' | 'off'
export interface ActiveKind {
  state: ActiveState
  accountId: string | null
  /** Only on 'unknown': the Mac's login WAS read but cannot be placed while some accounts are signed out here. */
  reason?: 'unplaced'
  /** Restored marker has not yet been re-confirmed in this process. */
  restored?: true
}
export interface MonitorActive { claudeCode: ActiveKind; codex: ActiveKind; checkedAt: string | null }

export interface AccountSnapshot {
  planRefs?:PlanRefs
  id: string
  label: string
  /** the owner's usage notes for this account: plain text, advice for agents, never enforced; null = none (absent on an older monitor). */
  notes?: string | null
  status: SourceStatus
  sources: SourceSnapshot[]
  activeOnThisMac: ActiveFlags
}

export interface UsageSnapshot {
  generatedAt: string
  monitor: {
    planMap?:PlanMap
    version: string; intervalSec: number
    chromeVersion: string | null       // major.minor only
    lastCycle: { startedAt: string; finishedAt: string; durationMs: number } | null
    nextCycleAt: string | null
    login: { accountId: string; startedAt: string } | null
    /** Which account Claude Code / Codex on this computer use (replaces the reserved activeAccountId). */
    activeOnThisMac: MonitorActive
    /** W2.163: who uses the watched Codex login when it is not this computer's own ~/.codex ("other tools"); null/absent = the Mac's own CLI. */
    codexInUseBy?: string | null
    /** Per service, the accounts in the order their weekly window resets next (see model/nextResets.ts). */
    nextResets: NextResets
    providerPace?: Record<SourceKind, ProviderPace>
    /** Claude and Codex both out at the same time (W2.150); null/absent when a provider has no forecast. */
    bothOut?: BothOut | null
    /** Set while a Chrome update has signed two or more Claude cards out and they are not signed in again (W2.134); null/absent = none. */
    chromeUpdate?: ChromeUpdateNotice | null
  }
  accounts: AccountSnapshot[]
}
