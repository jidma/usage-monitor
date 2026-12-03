import {defaultPlanMap} from '../model/plans.js'
import type {PlanMap,PlanRefs} from '../model/plans.js'
// The scheduler (architecture §8): one chained loop, accounts strictly one after the other, cold launches only.
//
//  - Cycles are chained after completion and never overlap. The next wake serves the earliest source due; healthy
//    sources keep intervalSec ± jitterSec cadence. The first cycle starts 5-60 s after `start()`.
//  - Transient failures retry in 30/60/120 seconds; rate-limit/challenge starts at 60. Retry-After is a hard minimum.
//    Healthy sources retain their normal cadence; manual Refresh bypasses local delays but respects server cooldown.
//  - Manual `refresh()` joins the chain and is bounded at 75 s (a slow refresh returns partial results).
//  - An account whose login window is open is skipped. THE SCHEDULER NEVER OPENS A VISIBLE WINDOW: it has no way to ask
//    for one (the fetcher it calls is the cold, headless path), and a needs-login source is simply not attempted.
//  - Deadlines: 60 s per account (including the launch), 5 min per cycle (no new account starts after that).
//
// Time, timers and randomness are injected, so a test drives hours in microseconds.

import type { FetchDiagnostic } from '../model/fetchDiagnostic.js'
import { DEFAULT_RETRY_AFTER_MS } from '@usage-monitor/shared/browser/browser-failure.js'
import { deriveStatus, accountStatus } from '../model/status.js'
import type { StatusSettings } from '../model/status.js'
import type {
  AccountSnapshot, ClaudeDetails, CodexDetails, Credits, ErrorCategory, LimitResets, SourceKind, SourceSnapshot,
  UsageSnapshot, UsageWindow
} from '../model/snapshot.js'
import type { ActiveTracker, ActiveView, ReportedIdentity } from '../accounts/activeTracker.js'
import type { AuthState } from '../browser/browser-auth.js'
import type { Logger } from '@usage-monitor/shared/browser/logger.js'
import type { SnapshotStore } from '../store/snapshotStore.js'
import { nextResetsOf } from '../model/nextResets.js'
import { providerPaces } from '../model/providerPace.js'
import { SERIES_ROWS_H } from '../model/paceSeries.js'
import { bothOutOf } from '../model/bothOut.js'
import type { ProviderHistory } from '../model/providerPace.js'
import { weeklyOnly } from '../model/weekly.js'
import { chromeMajor, chromeNotice, observeFetch, observeVersion } from '../model/chromeUpdate.js'
import { buildHistoryRow } from '../store/history.js'
import type { History } from '../store/history.js'

// ── injected collaborators ──────────────────────────────────────────────────────────────────────────────────────

export interface Clock {
  now(): Date
  setTimeout(fn: () => void, ms: number): unknown
  clearTimeout(handle: unknown): void
  /** [0, 1) */
  random(): number
}

export const systemClock: Clock = {
  now: () => new Date(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
  random: () => Math.random()
}

/** What a successful fetch of one source hands the scheduler (the parser output plus the remembered org index). */
export interface ParsedSource {
  plan: string | null
  windows: UsageWindow[]
  limitResets: LimitResets | null
  /** undefined = the credits section was unavailable: keep the last good value. */
  credits: Credits | null | undefined
  claude?: ClaudeDetails
  codex?: CodexDetails
  warnings: string[]
}

export type SourceOutcome =
  | { ok: true; retryAfterMs?: number; parsed: ParsedSource; /** claude: the organization index that answered, never the uuid */ orgIndex?: number | null; /** hashes for the "in use on this computer" marker (never ids) */ identity?: ReportedIdentity }
  | { ok: false; category: ErrorCategory; retryAfterMs?: number; networkCode?: string; diagnostic?: FetchDiagnostic; /** Nothing to fetch right now (no login for this account yet, or the CLI feature is unavailable): the source just stays as it was, goes stale with age, and is tried again at the normal cadence. No error, no backoff, no log line here. */ quiet?: 'no-login' | 'unavailable' }

export interface AccountFetcher {
  /**
   * Fetch the due sources of ONE account, cold: launch, one batch per source, close. HEADLESS ONLY (it has no login
   * path). Resolves an outcome per requested source; it must not throw (a throw is treated as `other`).
   * `rememberedOrgIndex` is the claude organization to try first.
   */
  fetch(accountId: string, sources: readonly SourceKind[], hints: { rememberedOrgIndex: number | null }): Promise<Partial<Record<SourceKind, SourceOutcome>>>
  /** Best-effort: tear down whatever a fetch left behind after the scheduler gave up waiting for it. */
  abort?(accountId: string): Promise<void>
}

export interface AccountConfig {
  planRefs?: PlanRefs
  id: string
  label: string
  sources: readonly SourceKind[]
  /** Plain-text usage notes (advice for agents; never read by the scheduler). */
  notes?: string
}

export interface SchedulerSettings extends StatusSettings {
  planMap?: PlanMap
  /** ± seconds added to the interval (default 30). */
  jitterSec: number
}

export interface SchedulerDeps {
  accounts: readonly AccountConfig[]
  settings: SchedulerSettings
  fetcher: AccountFetcher
  store: SnapshotStore
  history: History
  clock: Clock
  logger?: Logger
  /** Is a login window open for this account? Such an account is skipped (and reported as login-in-progress). */
  loginActive?: (accountId: string) => boolean
  /** The login window that is open, for the snapshot's `monitor.login`. */
  loginInfo?: () => { accountId: string; startedAt: string } | null
  version?: string
  chromeVersion?: () => string | null
  /** The Chrome version a fetch runs with, read without launching anything (the installed app's version file); null = unknown. */
  fetchChromeVersion?: () => string | null
  /** Who uses the watched Codex login when it is not this computer's own `~/.codex` (e.g. "other tools"); null = the Mac's own CLI. Shown on the page. */
  codexInUseBy?: string | null
  /** The "in use on this computer" marker (optional: without it every flag is false and the states are 'off'). */
  active?: Pick<ActiveTracker, 'recordSite' | 'forgetAccount' | 'refreshLocal' | 'view'>
}

// ── constants (architecture §8) ─────────────────────────────────────────────────────────────────────────────────

export const FIRST_CYCLE_MIN_MS = 5_000
export const FIRST_CYCLE_MAX_MS = 60_000
export const BACKOFF_BASE_S = 30
export const BACKOFF_SLOW_BASE_S = 60 // bot-challenge, rate-limited
export const BACKOFF_CAP_S = 120
export const BACKOFF_JITTER = 0.1
export const MANUAL_BOUND_MS = 75_000
export const ACCOUNT_DEADLINE_MS = 60_000
export const CYCLE_CAP_MS = 300_000

/** Fixed vocabulary for `lastError.detail`: never a body, URL or header. */
const DETAIL: Record<ErrorCategory, string> = {
  'bot-challenge': 'challenge page',
  'not-authenticated': 'not signed in',
  'no-usable-org': 'no usable organization',
  'rate-limited': 'rate limited',
  'target-unreachable': 'site unreachable',
  timeout: 'timed out',
  parse: 'unexpected response shape',
  http: 'server error',
  other: 'request failed'
}

/** Backoff delay in ms after `failures` consecutive failures of the given category (jitter applied by the caller). */
export function backoffMs(failures: number, category: ErrorCategory): number {
  const base = category === 'bot-challenge' || category === 'rate-limited' ? BACKOFF_SLOW_BASE_S : BACKOFF_BASE_S
  return Math.min(base * 2 ** Math.max(0, failures - 1), BACKOFF_CAP_S) * 1000
}

// ── public surface ──────────────────────────────────────────────────────────────────────────────────────────────

export interface RefreshEntry {
  accountId: string
  source: SourceKind
  ok: boolean
  reason?: 'floor' | 'backoff' | 'not-signed-in' | 'login-in-progress' | 'pending' | ErrorCategory
  /** For reason 'backoff': the earliest time the source may be fetched again (ISO-8601 UTC). */
  nextAttemptAt?: string
}

export interface Scheduler {
  start(): void
  stop(): Promise<void>
  /** Manual refresh of everything, one account, or one source. Joins the chain; bounded at 75 s. */
  refresh(accountId?: string, source?: SourceKind): Promise<RefreshEntry[]>
  /** Live: start scheduling a new account (its sources begin as unknown, i.e. needs-login). Throws if the id exists. */
  addAccount(account: AccountConfig): void
  /** Live: rename, and/or change the sources. A removed source stops being fetched and is dropped from the snapshot. */
  updateAccount(id: string, patch: { label?: string; sources?: readonly SourceKind[]; /** null removes the notes */ notes?: string | null; planRefs?:PlanRefs }): void
  /** Live: stop scheduling an account; it leaves the snapshot and the store at once. A cycle that is running skips it. */
  removeAccount(id: string): void
  /** Is a fetch of this account running right now? */
  isFetching(accountId: string): boolean
  /** A login for the account finished: record each source's resulting auth and let the next cycle fetch it at once. */
  loginFinished(accountId: string, result: Partial<Record<SourceKind, 'authenticated' | 'login-required' | 'unknown'>>): void
  /** The current snapshot, computed live (statuses age without a fetch). */
  snapshot(): UsageSnapshot
  /** Run one automatic cycle now (tests, and the first run). Resolves when it ends. */
  runCycleNow(): Promise<void>
  /** When the next automatic cycle is due (ISO), or null while one is running / stopped. */
  nextCycleAt(): string | null
}

interface SourceState {
  auth: AuthState
  failures: number
  nextEligibleMs: number | null // local retry time
  nextScheduledMs: number | null // healthy-source cadence
  serverRetryAtMs: number | null // HTTP 429 minimum, also respected by manual Refresh
  lastCategory: ErrorCategory | null
  /** Loaded from disk and not yet confirmed by a fetch in this process: shown as stale. */
  unconfirmed: boolean
  /** Which INSTANCE of this source this is: a source switched off and on again is a new one (late results of the old one are dropped). */
  generation: number
}

const keyOf = (a: string, s: SourceKind): string => `${a}:${s}`
const OFF = { claudeCode: { state: 'off' as const, accountId: null }, codex: { state: 'off' as const, accountId: null }, checkedAt: null }

export function createScheduler(deps: SchedulerDeps): Scheduler {
  const { clock, store, history, fetcher, settings, logger } = deps
  // The scheduler OWNS its account list (live changes: addAccount / updateAccount). Entries are replaced, never mutated, so a
  // cycle that is already running keeps the consistent object it started the account with.
  const accounts: AccountConfig[] = deps.accounts.map((a) => ({ ...a, sources: [...a.sources] }))
  const accountIds = new Set(accounts.map((a) => a.id))
  const state = new Map<string, SourceState>()
  let generations = 0
  const addSourceState = (accountId: string, source: SourceKind): void => {
    const existing = store.get(accountId, source)
    const storedMinimum = typeof existing?.retryAfterAt === 'string' ? Date.parse(existing.retryAfterAt) : NaN
    const serverRetryAtMs = Number.isFinite(storedMinimum) && storedMinimum > clock.now().getTime() ? storedMinimum : null
    state.set(keyOf(accountId, source), { auth: 'unknown', failures: 0, nextEligibleMs: serverRetryAtMs, nextScheduledMs: serverRetryAtMs, serverRetryAtMs, lastCategory: null, unconfirmed: existing !== undefined, generation: ++generations })
  }
  for (const a of accounts) for (const s of a.sources) addSourceState(a.id, s)

  // Keep raw history for synchronous snapshots. Every provider/account is evaluated at the same snapshot cutoff;
  // the cached rows apply only to the fetched reading they accompany.
  const paces = new Map<string, ProviderHistory>()
  async function refreshPace(accountId: string, source: SourceKind): Promise<void> {
    const snap = store.get(accountId, source)
    if (!snap || snap.windows.length === 0) return
    const now = clock.now()
    const rows = await history.read(accountId, source, SERIES_ROWS_H, now) // 7 days + the 6 h window: the pace tabs use the last 24 h of it, the 7-day chart all of it
    if (!state.has(keyOf(accountId, source))) return // removed while reading
    paces.set(keyOf(accountId, source), { fetchedAt: snap.fetchedAt, rows })
  }

  let started = false
  let fetchingAccount: string | null = null // the account whose fetch is running right now (cycles never overlap: at most one)
  let timer: unknown = null
  let nextAt: number | null = null
  let running: Promise<void> | null = null
  let lastCycle: UsageSnapshot['monitor']['lastCycle'] = null
  // Where the next cycle starts in the account list: after a cycle cut short by the 5-minute cap, the accounts it
  // skipped go first, so a slow account cannot starve the ones behind it.
  let startIndex = 0
  // Manual requests waiting for the running cycle to end: coalesced into ONE follow-up run.
  let queuedManual: { promise: Promise<RefreshEntry[]>; keys: Set<string> | 'all'; retryAuthKeys: Set<string>; resolve: (e: RefreshEntry[]) => void } | null = null

  // ── helpers ──
  const ms = (): number => clock.now().getTime()
  const iso = (t: number): string => new Date(t).toISOString()
  const jittered = (value: number, fraction: number): number => Math.round(value * (1 + (clock.random() * 2 - 1) * fraction))

  function normalDelayMs(): number {
    return Math.max(1000, Math.round(settings.intervalSec * 1000 + (clock.random() * 2 - 1) * settings.jitterSec * 1000))
  }

  function nextDelayMs(): number {
    let earliest = ms() + normalDelayMs()
    for (const account of accounts) {
      if (deps.loginActive?.(account.id)) continue // a paused profile must not cause an overdue-retry spin
      for (const source of account.sources) {
        const st = state.get(keyOf(account.id, source))
        if (!st || st.auth === 'login-required' || st.auth === 'expired') continue
        const due = st.lastCategory === null ? st.nextScheduledMs : st.nextEligibleMs
        earliest = Math.min(earliest, due ?? ms())
      }
    }
    return Math.max(1000, earliest - ms())
  }

  function schedule(delay: number): void {
    if (!started) return
    if (timer !== null) clock.clearTimeout(timer)
    nextAt = ms() + delay
    timer = clock.setTimeout(() => {
      timer = null
      nextAt = null
      void runCycle({ manual: null })
    }, delay)
  }

  function blank(accountId: string, source: SourceKind): SourceSnapshot {
    return {
      accountId, source, status: 'stale', auth: 'unknown', loginInProgress: false, plan: null, windows: [], limitResets: null,
      credits: null, fetchedAt: null, attemptedAt: null, nextAttemptAt: null, lastError: null, warnings: []
    }
  }

  function isDue(accountId: string, source: SourceKind, manual: boolean, manualSelected: boolean, retryAuth: boolean): boolean | RefreshEntry['reason'] {
    const st = state.get(keyOf(accountId, source))
    if (!st) return false
    if ((st.auth === 'login-required' || st.auth === 'expired') && !retryAuth) return 'not-signed-in'
    if (st.serverRetryAtMs !== null && ms() < st.serverRetryAtMs) return manual && manualSelected ? 'backoff' : false
    if (manual) {
      if (!manualSelected) return false
      return true // an explicit Refresh bypasses local floor and transient backoff
    }
    const due = st.lastCategory === null ? st.nextScheduledMs : st.nextEligibleMs
    return due === null || ms() >= due
  }

  // W2.134: the Chrome version of a Claude fetch. Only the probe result we already have is used (nothing is fetched or launched).
  function trackChrome(accountId: string, outcome: SourceOutcome, wasSignedIn: boolean, at: Date): void {
    const signedOutNow = !outcome.ok && outcome.category === 'not-authenticated'
    if (!outcome.ok && !signedOutNow) return // a timeout or challenge says nothing about the sign-in
    const major = chromeMajor(deps.fetchChromeVersion?.() ?? deps.chromeVersion?.() ?? null)
    if (major === null) return
    const claudeIds = accounts.filter((a) => a.sources.includes('claude')).map((a) => a.id)
    let track = observeVersion(store.getChrome(), major, claudeIds, at.toISOString())
    track = observeFetch(track, accountId, signedOutNow && wasSignedIn)
    store.setChrome(track)
  }

  function record(accountId: string, source: SourceKind, outcome: SourceOutcome): void {
    const st = state.get(keyOf(accountId, source))
    if (!st) return
    const at = clock.now()
    const old = store.get(accountId, source) ?? blank(accountId, source)
    const wasUnconfirmed = st.unconfirmed
    st.unconfirmed = false
    if (source === 'claude') trackChrome(accountId, outcome, st.auth === 'authenticated' || (st.auth === 'unknown' && old.fetchedAt !== null), at)
    if (outcome.ok) {
      const p = outcome.parsed
      const keepResets = p.warnings.includes('resets unavailable') && old.limitResets !== null
      st.auth = 'authenticated'
      st.failures = 0
      st.nextEligibleMs = null
      st.serverRetryAtMs = outcome.retryAfterMs === undefined ? null : at.getTime() + outcome.retryAfterMs
      st.nextScheduledMs = Math.max(at.getTime() + normalDelayMs(), st.serverRetryAtMs ?? 0)
      st.lastCategory = null
      if (source === 'claude' && outcome.orgIndex !== undefined) store.setOrgIndex(accountId, outcome.orgIndex)
      if (outcome.identity) deps.active?.recordSite(accountId, source, outcome.identity)
      const snapshot: SourceSnapshot = {
        accountId, source, status: 'ok', auth: 'authenticated', loginInProgress: false, plan: p.plan, windows: p.windows,
        limitResets: keepResets ? old.limitResets : p.limitResets,
        credits: p.credits === undefined ? old.credits : p.credits, // a failed section keeps its last good value
        ...(p.claude ? { claude: p.claude } : {}), ...(p.codex ? { codex: p.codex } : {}),
        fetchedAt: at.toISOString(), attemptedAt: at.toISOString(), nextAttemptAt: st.serverRetryAtMs === null ? null : iso(st.serverRetryAtMs), retryAfterAt: st.serverRetryAtMs === null ? null : iso(st.serverRetryAtMs), lastError: null, warnings: [...p.warnings]
      }
      snapshot.status = deriveStatus(snapshot, at, settings)
      store.set(snapshot)
      const row = buildHistoryRow(snapshot)
      const appended = row ? history.append(row).catch((e: unknown) => logger?.warn('history append failed', { errorName: e instanceof Error ? e.name : 'unknown' })) : Promise.resolve()
      void appended.then(() => refreshPace(accountId, source)).catch(() => undefined)
      logger?.info('source fetched', { accountId, source, status: snapshot.status })
      return
    }
    if (outcome.quiet) {
      // Not a failure: no counter, no error on the card, no alarm. The source ages into 'stale' by itself.
      st.failures = 0
      st.lastCategory = null
      st.nextEligibleMs = null
      st.nextScheduledMs = Math.max(at.getTime() + normalDelayMs(), st.serverRetryAtMs ?? 0)
      st.unconfirmed = wasUnconfirmed // a value restored from disk and still not re-fetched stays shown as stale
      return
    }
    // failure: keep the last good values, record the error, back off
    st.lastCategory = outcome.category
    if (outcome.category === 'not-authenticated') {
      st.auth = st.auth === 'authenticated' || old.fetchedAt !== null ? 'expired' : 'login-required'
      st.failures = 0
      st.nextEligibleMs = null // no automatic attempts until a login succeeds
      st.serverRetryAtMs = null
    } else {
      st.failures += 1
      const minimum = outcome.retryAfterMs ?? (outcome.category === 'rate-limited' ? DEFAULT_RETRY_AFTER_MS : null)
      st.serverRetryAtMs = minimum === null ? null : at.getTime() + minimum
      st.nextEligibleMs = Math.max(at.getTime() + Math.min(BACKOFF_CAP_S * 1000, jittered(backoffMs(st.failures, outcome.category), BACKOFF_JITTER)), st.serverRetryAtMs ?? 0)
    }
    const snapshot: SourceSnapshot = {
      ...old, auth: st.auth, attemptedAt: at.toISOString(),
      nextAttemptAt: st.nextEligibleMs === null ? null : iso(st.nextEligibleMs),
      retryAfterAt: st.serverRetryAtMs === null ? null : iso(st.serverRetryAtMs),
      lastError: { category: outcome.category, at: at.toISOString(), detail: DETAIL[outcome.category], ...(outcome.networkCode ? { networkCode: outcome.networkCode } : {}) }
    }
    snapshot.status = deriveStatus(snapshot, at, settings)
    store.set(snapshot)
    logger?.warn('source failed', { accountId, source, category: outcome.category, failures: st.failures, ...(outcome.networkCode ? { networkCode: outcome.networkCode } : {}), ...outcome.diagnostic })
  }

  // ── one cycle ──
  interface CycleOptions { manual: { accounts: string[] | null; keys: Set<string> | 'all'; retryAuthKeys?: Set<string>; entries: Map<string, RefreshEntry> } | null }

  async function runAccount(accountId: string, sources: SourceKind[]): Promise<Partial<Record<SourceKind, SourceOutcome>>> {
    const hints = { rememberedOrgIndex: store.getOrgIndex(accountId) }
    let handle: unknown = null
    let timedOut = false
    const deadline = new Promise<'timeout'>((resolve) => {
      handle = clock.setTimeout(() => { timedOut = true; resolve('timeout') }, ACCOUNT_DEADLINE_MS)
    })
    const work = fetcher.fetch(accountId, sources, hints).catch((): Partial<Record<SourceKind, SourceOutcome>> => ({}))
    try {
      const result = await Promise.race([work, deadline])
      if (result === 'timeout') {
        await fetcher.abort?.(accountId).catch(() => undefined) // best effort; the cold context is closed by the fetcher's own finally
        return Object.fromEntries(sources.map((s) => [s, { ok: false, category: 'timeout' } as SourceOutcome]))
      }
      return result
    } finally {
      if (!timedOut) clock.clearTimeout(handle)
    }
  }

  async function runCycle(options: CycleOptions): Promise<void> {
    if (running) return running // never two cycles: join the running one
    const startedAt = clock.now()
    const cycle = (async () => {
      try {
        // The list this cycle works through is fixed when it starts: an account added meanwhile waits for the next cycle,
        // and one removed meanwhile is skipped (checked below), so indices never shift under the loop.
        void deps.active?.refreshLocal().catch(() => undefined) // the local login may have changed since the last poll
        const cycleAccounts = [...accounts]
        const n = cycleAccounts.length
        startIndex %= Math.max(1, n)
        let next = startIndex
        for (let i = 0; i < n; i++) {
          const account = cycleAccounts[(startIndex + i) % n]
          if (!accountIds.has(account.id)) continue // removed while this cycle was running
          if (ms() - startedAt.getTime() >= CYCLE_CAP_MS) {
            next = (startIndex + i) % n
            logger?.warn('cycle cap reached; remaining accounts skipped')
            break
          }
          next = startIndex
          if (options.manual?.accounts && !options.manual.accounts.includes(account.id)) continue
          if (deps.loginActive?.(account.id)) {
            for (const s of account.sources) options.manual?.entries.set(keyOf(account.id, s), { accountId: account.id, source: s, ok: false, reason: 'login-in-progress' })
            logger?.info('account skipped: login in progress', { accountId: account.id })
            continue
          }
          const due: SourceKind[] = []
          for (const s of account.sources) {
            const manualSelected = options.manual !== null && (options.manual.keys === 'all' || options.manual.keys.has(keyOf(account.id, s)))
            const d = isDue(account.id, s, options.manual !== null, manualSelected, options.manual?.retryAuthKeys?.has(keyOf(account.id, s)) === true)
            if (d === true) due.push(s)
            else if (typeof d === 'string' && manualSelected) {
              const st = state.get(keyOf(account.id, s))
              options.manual?.entries.set(keyOf(account.id, s), {
                accountId: account.id, source: s, ok: false, reason: d,
                ...(d === 'backoff' && st?.serverRetryAtMs != null ? { nextAttemptAt: iso(st.serverRetryAtMs) } : {})
              })
            }
          }
          if (due.length === 0) continue
          const startedGeneration = new Map(due.map((s) => [s, state.get(keyOf(account.id, s))?.generation]))
          fetchingAccount = account.id
          let outcomes: Partial<Record<SourceKind, SourceOutcome>>
          try {
            outcomes = await runAccount(account.id, due)
          } finally {
            fetchingAccount = null
          }
          for (const s of due) {
            // A result of an OLDER instance of this source (switched off and on again while the fetch ran) is dropped, not
            // recorded into the new one, which starts from unknown.
            if (state.get(keyOf(account.id, s))?.generation !== startedGeneration.get(s)) continue
            const outcome = outcomes[s] ?? ({ ok: false, category: 'other' } as SourceOutcome)
            record(account.id, s, outcome)
            options.manual?.entries.set(keyOf(account.id, s), outcome.ok ? { accountId: account.id, source: s, ok: true } : { accountId: account.id, source: s, ok: false, reason: outcome.quiet === 'no-login' ? 'not-signed-in' : outcome.category })
          }
        }
        startIndex = next
        if (deps.active) store.setActive(deps.active.view()) // the saved state carries the latest marker even when nobody asked for a snapshot
        await store.save(clock.now()).catch((e: unknown) => logger?.error('state save failed', { errorName: e instanceof Error ? e.name : 'unknown' }))
        await history.prune(clock.now()).catch(() => undefined)
      } finally {
        const finished = clock.now()
        lastCycle = { startedAt: startedAt.toISOString(), finishedAt: finished.toISOString(), durationMs: finished.getTime() - startedAt.getTime() }
        running = null
        // Chain: the next automatic cycle is measured from the END of this one. A queued manual run goes first.
        if (queuedManual) void runQueuedManual()
        else schedule(nextDelayMs())
      }
    })()
    running = cycle
    return cycle
  }

  async function runQueuedManual(): Promise<void> {
    const q = queuedManual
    queuedManual = null
    if (!q) return
    const entries = new Map<string, RefreshEntry>()
    await runCycle({ manual: { accounts: null, keys: q.keys, retryAuthKeys: q.retryAuthKeys, entries } })
    q.resolve([...entries.values()])
  }

  // ── public ──
  async function refresh(accountId?: string, source?: SourceKind): Promise<RefreshEntry[]> {
    if (accountId !== undefined && !accountIds.has(accountId)) return []
    const wanted: string[] = []
    for (const a of accounts) {
      if (accountId !== undefined && a.id !== accountId) continue
      for (const s of a.sources) if (source === undefined || s === source) wanted.push(keyOf(a.id, s))
    }
    const keys = new Set(wanted)
    const entries = new Map<string, RefreshEntry>()
    const pending = (): RefreshEntry[] =>
      wanted.map((k) => entries.get(k) ?? { accountId: k.split(':')[0], source: k.split(':')[1] as SourceKind, ok: false, reason: 'pending' as const })

    let done: Promise<RefreshEntry[]>
    if (running) {
      // Coalesce: every refresh requested while a cycle runs shares ONE follow-up run.
      if (!queuedManual) {
        let resolve!: (e: RefreshEntry[]) => void
        const promise = new Promise<RefreshEntry[]>((r) => (resolve = r))
        queuedManual = { promise, keys: new Set<string>(), retryAuthKeys: new Set<string>(), resolve }
      }
      if (queuedManual.keys !== 'all') for (const k of keys) queuedManual.keys.add(k)
      if (accountId !== undefined || source !== undefined) for (const k of keys) queuedManual.retryAuthKeys.add(k)
      const shared = queuedManual.promise
      done = shared.then((all) => all.filter((e) => keys.has(keyOf(e.accountId, e.source))).concat(
        wanted.filter((k) => !all.some((e) => keyOf(e.accountId, e.source) === k)).map((k) => ({ accountId: k.split(':')[0], source: k.split(':')[1] as SourceKind, ok: false, reason: 'pending' as const }))
      ))
    } else {
      if (timer !== null) { clock.clearTimeout(timer); timer = null; nextAt = null } // the manual run replaces the pending automatic one
      const run = runCycle({ manual: { accounts: accountId === undefined ? null : [accountId], keys, retryAuthKeys: accountId !== undefined || source !== undefined ? keys : undefined, entries } })
      done = run.then(() => [...entries.values()])
    }
    // Bounded at 75 s: a slow refresh returns what has finished; the rest is reported as pending.
    let bound: unknown = null
    const limit = new Promise<RefreshEntry[]>((resolve) => { bound = clock.setTimeout(() => resolve(pending()), MANUAL_BOUND_MS) })
    try {
      return await Promise.race([done, limit])
    } finally {
      clock.clearTimeout(bound)
    }
  }

  function loginFinished(accountId: string, result: Partial<Record<SourceKind, 'authenticated' | 'login-required' | 'unknown'>>): void {
    for (const [s, auth] of Object.entries(result) as [SourceKind, 'authenticated' | 'login-required' | 'unknown'][]) {
      const st = state.get(keyOf(accountId, s))
      if (!st) continue
      st.auth = auth
      st.failures = 0
      st.nextEligibleMs = st.serverRetryAtMs // due at the next cycle, except an active server cooldown
      st.nextScheduledMs = st.serverRetryAtMs
    }
  }

  function snapshot(): UsageSnapshot {
    const at = clock.now()
    const activeView: ActiveView = deps.active?.view() ?? { perAccount: {}, monitor: OFF }
    store.setActive(activeView)
    const views: AccountSnapshot[] = accounts.map((a) => {
      const login = deps.loginActive?.(a.id) === true
      const sources = a.sources.map((s) => {
        const st = state.get(keyOf(a.id, s))
        const stored = weeklyOnly(store.get(a.id, s) ?? blank(a.id, s))
        const auth: AuthState = login ? 'login-in-progress' : (st?.auth ?? stored.auth)
        const view: SourceSnapshot = { ...stored, auth, loginInProgress: login }
        let status = deriveStatus(view, at, settings)
        if (st?.unconfirmed && status !== 'needs-login') status = 'stale' // restored from disk, not yet re-fetched
        return { ...view, status }
      })
      return { id: a.id, label: a.label, ...(a.planRefs===undefined?{}:{planRefs:{...a.planRefs}}), notes: a.notes ?? null, status: accountStatus(sources.map((x) => x.status)), sources, activeOnThisMac: activeView.perAccount[a.id] ?? { claudeCode: false, codex: false } }
    })
    const providerPace = providerPaces(views, activeView.monitor, paces, at, settings.intervalSec, settings.planMap ?? defaultPlanMap())
    return {
      generatedAt: at.toISOString(),
      monitor: {
        planMap:settings.planMap??defaultPlanMap(), version: deps.version ?? '0.1.0', intervalSec: settings.intervalSec, chromeVersion: deps.chromeVersion?.() ?? null,
        lastCycle, nextCycleAt: nextAt === null ? null : iso(nextAt), login: deps.loginInfo?.() ?? null,
        activeOnThisMac: activeView.monitor,
        codexInUseBy: deps.codexInUseBy ?? null,
        nextResets: nextResetsOf(views),
        chromeUpdate: chromeNotice(store.getChrome(), (id) => {
          const st = state.get(keyOf(id, 'claude'))
          return accountIds.has(id) && st !== undefined && st.auth !== 'authenticated'
        }),
        providerPace,
        bothOut: bothOutOf(providerPace.claude, providerPace.codex)
      },
      accounts: views
    }
  }

  function addAccount(account: AccountConfig): void {
    if (accountIds.has(account.id)) throw new Error('account already exists')
    const entry: AccountConfig = { ...account, sources: [...account.sources] }
    for (const s of entry.sources) addSourceState(entry.id, s)
    accountIds.add(entry.id)
    accounts.push(entry) // a running cycle fixed its length when it started: it never sees the newcomer half way
  }

  function updateAccount(id: string, patch: { label?: string; sources?: readonly SourceKind[]; /** null removes the notes */ notes?: string | null; planRefs?:PlanRefs }): void {
    const index = accounts.findIndex((a) => a.id === id)
    if (index < 0) throw new Error('unknown account')
    const old = accounts[index]
    const sources = patch.sources ? [...patch.sources] : old.sources
    if (sources.length === 0) throw new Error('an account needs at least one source')
    for (const s of old.sources) {
      if (!sources.includes(s)) {
        // A source that is switched off stops being fetched, shown or kept. A fetch of it that is already running is
        // ignored when it finishes (record() finds no state).
        state.delete(keyOf(id, s))
        paces.delete(keyOf(id, s))
        store.remove(id, s)
        deps.active?.forgetAccount(id, s)
      }
    }
    for (const s of sources) if (!state.has(keyOf(id, s))) addSourceState(id, s) // starts as unknown -> needs-login
    const { notes: oldNotes, ...rest } = old
    const notes = patch.notes === undefined ? oldNotes : (patch.notes ?? undefined)
    accounts[index] = { ...rest, label: patch.label ?? old.label, sources, ...(patch.planRefs===undefined?{}:{planRefs:{...patch.planRefs}}), ...(notes === undefined ? {} : { notes }) } // replaced, never mutated
  }

  function removeAccount(id: string): void {
    const index = accounts.findIndex((a) => a.id === id)
    if (index < 0) throw new Error('unknown account')
    for (const s of accounts[index].sources) {
      state.delete(keyOf(id, s))
      paces.delete(keyOf(id, s))
      store.remove(id, s)
    }
    store.forgetAccount(id)
    deps.active?.forgetAccount(id)
    accountIds.delete(id)
    accounts.splice(index, 1)
  }

  return {
    start() {
      if (started) return
      started = true
      for (const a of accounts) for (const s of a.sources) void refreshPace(a.id, s).catch(() => undefined)
      schedule(FIRST_CYCLE_MIN_MS + clock.random() * (FIRST_CYCLE_MAX_MS - FIRST_CYCLE_MIN_MS))
    },
    async stop() {
      started = false
      if (timer !== null) { clock.clearTimeout(timer); timer = null }
      nextAt = null
      if (running) await running.catch(() => undefined)
    },
    refresh,
    addAccount,
    updateAccount,
    removeAccount,
    isFetching: (id) => fetchingAccount === id,
    loginFinished,
    snapshot,
    runCycleNow: () => runCycle({ manual: null }),
    nextCycleAt: () => (nextAt === null ? null : iso(nextAt))
  }
}
