// The four MCP tools (architecture §12, piece 4.1). ALL READ-ONLY, and none of them can start a login or open a window:
// the only things a tool is given are the scheduler's `snapshot()` / `refresh()` (a headless fetch, server cooldown respected, bounded
// at 75 s) and the history reader. It has no provider, edge, login slot or browser (security.guard.test.ts checks that
// this file names none of them).
//
//   usage_snapshot       { accountId?, source?, detail?: 'summary' | 'full' }   summary = text lines + compact JSON
//   usage_refresh        { accountId? }                                         refresh now, then the summary
//   usage_login_status   {}                                                     who needs a login (the owner does it)
//   usage_history        { accountId, source, hours? (1-720) }                  rows { t, w, cr, rs, st }
//
// Output is SourceSnapshot fields only: every string in it was produced by a parser (charset and length capped) or is a
// fixed phrase from this file. Error and refusal texts are fixed phrases too, never an error message. As a last
// backstop every reply is checked for identity-like content (uuid, email, URL, credential shape) and withheld if any.

import {createReplyWriter} from './replyFiles.js'
import type {ReplyWriter} from './replyFiles.js'
import {shortReply} from './model/shortReply.js'
import { forecastText, bothOutText, currentAccountEmptyText } from './model/forecastText.js'
import { historyKeys } from './model/pace.js'
import { weeklyOnly } from './model/weekly.js'
import type { ToolDefinition, ToolHandler, ToolResult } from '@usage-monitor/shared/toolServer.js'
import { hasIdentityLikeContent } from './identityGuard.js'
import { notesOneLine } from './accounts/notes.js'
import { isAccountId } from './config.js'
import type { AccountSnapshot, ActiveKind, ErrorCategory, SourceKind, SourceSnapshot, UsageSnapshot, UsageWindow } from './model/snapshot.js'
import type { RefreshEntry, Scheduler } from './scheduler/scheduler.js'
import type { History, HistoryRow } from './store/history.js'

export interface UsageToolDeps {
  scheduler: Pick<Scheduler, 'snapshot' | 'refresh'>
  history: Pick<History, 'read'>
  writeReply?: ReplyWriter
  now?: () => Date
}

/** The words every echo of an account's notes carries: they are the owner's advice, and nothing in the monitor enforces them. */
export const NOTES_ADVICE = 'advice from the owner, not enforced'

/** "Notes (advice from the owner, not enforced) for Account owner (account-2): ...": one line per account that has notes; null when it has none. Plain text. */
export function notesLine(account: Pick<AccountSnapshot, 'id' | 'label' | 'notes'>): string | null {
  return typeof account.notes === 'string' && account.notes.length > 0 ? `Notes (${NOTES_ADVICE}) for ${account.label} (${account.id}): ${notesOneLine(account.notes)}` : null
}

export const LOGIN_NOTE = 'Logins are done by the owner on the hub\'s Account usage page › Log in.'
export const MAX_HISTORY_HOURS = 720
export const DEFAULT_HISTORY_HOURS = 24
/** A 720 h answer would otherwise be ~8600 rows per source: thin it evenly (first and last row are always kept). */
export const MAX_HISTORY_ROWS = 500

/** A refusal with a fixed, printable message (the kit prints `Error: <message>`). */
class ToolInputError extends Error {}

const FAILED = 'the monitor could not complete the request'

// ── fixed vocabulary ────────────────────────────────────────────────────────────────────────────────────────────

const CATEGORY_TEXT: Record<ErrorCategory, string> = {
  'bot-challenge': 'the site showed a bot challenge',
  'not-authenticated': 'not signed in',
  'no-usable-org': 'no usable organization',
  'rate-limited': 'rate limited by the site',
  'target-unreachable': 'site unreachable',
  timeout: 'timed out',
  parse: 'unexpected response shape',
  http: 'server error',
  other: 'request failed'
}

type RefreshReason = NonNullable<RefreshEntry['reason']>
const REASON_TEXT: Record<Exclude<RefreshReason, ErrorCategory>, string> = {
  floor: 'fresh (fetched < 60 s ago)',
  backoff: 'waiting for the retry delay',
  'not-signed-in': 'needs login (the owner signs in from the hub dashboard)',
  'login-in-progress': 'login in progress',
  pending: 'still running; check usage_snapshot shortly'
}

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/
const iso = (v: unknown): string | null => (typeof v === 'string' && ISO.test(v) ? v : null)

function reasonText(entry: RefreshEntry): string {
  const reason = entry.reason
  if (reason === undefined) return entry.ok ? 'refreshed' : CATEGORY_TEXT.other
  if (reason === 'floor') return entry.ok ? REASON_TEXT.floor : 'not refreshed (last attempt < 60 s ago)'
  if (reason === 'backoff') {
    const at = iso(entry.nextAttemptAt)
    return at ? `waiting until ${at}` : REASON_TEXT.backoff
  }
  if (Object.hasOwn(REASON_TEXT, reason)) return REASON_TEXT[reason as keyof typeof REASON_TEXT]
  if (Object.hasOwn(CATEGORY_TEXT, reason)) return CATEGORY_TEXT[reason as ErrorCategory]
  return CATEGORY_TEXT.other // an unknown reason is never echoed
}

// ── rendering ───────────────────────────────────────────────────────────────────────────────────────────────────

function age(at: string | null, now: Date): string {
  const t = at === null ? NaN : Date.parse(at)
  if (!Number.isFinite(t)) return 'never fetched'
  const s = Math.max(0, Math.round((now.getTime() - t) / 1000))
  if (s < 90) return `fetched ${s} s ago`
  if (s < 5400) return `fetched ${Math.round(s / 60)} min ago`
  if (s < 172_800) return `fetched ${Math.round(s / 3600)} h ago`
  return `fetched ${Math.round(s / 86_400)} days ago`
}

const pct = (n: number): string => `${Math.round(n * 10) / 10}%`

function windowText(w: UsageWindow): string {
  const used = w.usedPercent === null ? 'n/a' : `${pct(w.usedPercent)} used`
  const when = w.resetsAt ? `, resets ${w.resetsAt}` : w.kind === 'session' ? ', not started' : ''
  return `${w.label} ${used}${when}`
}

/** One text line for one source. Built from capped fields and fixed phrases only. */
export function sourceLine(account: AccountSnapshot, s: SourceSnapshot, now: Date): string {
  const parts: string[] = [`${account.label} (${account.id}) ${s.source}: ${s.status}`]
  // "in use on this computer": the Claude Code login belongs to the claude source's line, the Codex login to the codex source's
  if (s.source === 'claude' && account.activeOnThisMac?.claudeCode) parts.push('[in use: Claude Code]')
  if (s.source === 'codex' && account.activeOnThisMac?.codex) parts.push('[in use: Codex]')
  if (s.auth === 'login-in-progress') parts.push('login in progress')
  else if (s.status === 'needs-login') parts.push('needs login')
  if (s.plan) parts.push(`plan ${s.plan}`)
  if (s.windows.length > 0) parts.push(weeklyOnly(s).windows.map(windowText).join('; '))
  if (s.limitResets) {
    const next = s.limitResets.items.map((i) => i.expiresAt).filter((x): x is string => x !== null).sort()[0]
    parts.push(`limit resets ${s.limitResets.available} available${next ? `, next expires ${next}` : ''}`)
  }
  if (s.credits) {
    const c = s.credits
    parts.push(c.unlimited === true ? 'credits unlimited' : c.balance === null ? 'credits n/a' : `credits ${Math.round(c.balance * 100) / 100} ${c.unit}`)
  }
  if (s.lastError) parts.push(`last error: ${s.lastError.detail}`)
  if (s.nextAttemptAt) parts.push(`next attempt ${s.nextAttemptAt}`)
  parts.push(age(s.fetchedAt, now))
  return parts.join(' | ')
}

/** The common fields of a source (summary mode): no claude/codex details, reset items, 30-day history or tranches. */
function compactSource(s: SourceSnapshot) {
  const r = s.limitResets
  const c = s.credits
  return {
    accountId: s.accountId, source: s.source, status: s.status, auth: s.auth, loginInProgress: s.loginInProgress, plan: s.plan,
    windows: s.windows.map((w) => ({ kind: w.kind, label: w.label, scope: w.scope, usedPercent: w.usedPercent, resetsAt: w.resetsAt, windowSeconds: w.windowSeconds, severity: w.severity, active: w.active })),
    limitResets: r === null ? null : {
      available: r.available, applicableNow: r.applicableNow, nextExpiresAt: r.items.map((i) => i.expiresAt).filter((x): x is string => x !== null).sort()[0] ?? null,
      eligible: r.eligible, atLimit: r.atLimit, cooldownUntil: r.cooldownUntil, asOf: r.asOf
    },
    credits: c === null ? null : { balance: c.balance, unit: c.unit, unlimited: c.unlimited, hasCredits: c.hasCredits, overageLimitReached: c.overageLimitReached, nextExpiresAt: c.nextExpiresAt, asOf: c.asOf },
    fetchedAt: s.fetchedAt, attemptedAt: s.attemptedAt, nextAttemptAt: s.nextAttemptAt, lastError: s.lastError, warnings: s.warnings
  }
}

type Detail = 'summary' | 'full'

/** The both-out line, then one forecast line per provider (W2.150). No recommendation anywhere. */
function forecastLines(snap: UsageSnapshot, source: SourceKind | undefined): string[] {
  const p = snap.monitor.providerPace
  if (!p) return []
  const both = p.claude.forecast?.leftNow.accounts && p.codex.forecast?.leftNow.accounts ? snap.monitor.bothOut : null
  return [
    ...(both && source === undefined ? [bothOutText(both, p.claude, p.codex)] : []),
    ...(['claude', 'codex'] as const).filter((k) => source === undefined || source === k).flatMap((k) => (p[k] ? [forecastText(k, p[k]), ...[currentAccountEmptyText(k, p[k])].filter((s): s is string => s !== null)] : []))
  ]
}

/**
 * What agents may see of the provider pace (W2.150 rev 4 §4): everything except the week view (who is in use when) and the plan-popup
 * data (use now, limit-reset targets). Agents get the situation and the forecast, never a recommendation.
 */
export function mcpProviderPace(pace: UsageSnapshot['monitor']['providerPace']): UsageSnapshot['monitor']['providerPace'] {
  if (!pace) return pace
  return Object.fromEntries((['claude', 'codex'] as const).map((k) => {
    const p = pace[k]
    // W2.164: the hourly 7-day series is for the page; agents get the small per-day pace.
    const {paceHistory, ...base} = p
    const paceByDay = paceHistory?.byDay
    const forecast = base.forecast
    if (!forecast) return [k, {...base, ...(paceByDay ? {paceByDay} : {})}]
    const byHorizon = Object.fromEntries(Object.entries(forecast.byHorizon).map(([h, f]) => {
      if (!f) return [h, f]
      const { weekView: _w, popupOnly: _p, ...rest } = f
      return [h, rest]
    }))
    return [k, { ...base, ...(paceByDay ? { paceByDay } : {}), forecast: { ...forecast, byHorizon } }]
  })) as UsageSnapshot['monitor']['providerPace']
}

function monitorBlock(snap: UsageSnapshot) {
  const m = snap.monitor
  return { intervalSec: m.intervalSec, chromeVersion: m.chromeVersion, lastCycle: m.lastCycle, nextCycleAt: m.nextCycleAt, loginInProgress: m.login !== null, activeOnThisMac: m.activeOnThisMac, nextResets: m.nextResets, providerPace: mcpProviderPace(m.providerPace), ...(m.bothOut === undefined ? {} : { bothOut: m.bothOut }), chromeUpdate: m.chromeUpdate ?? null, planMap:m.planMap?{...m.planMap,plans:m.planMap.plans.map(({source,...row})=>row)}:undefined }
}

/** "Claude Code: Max 2" / "an account not monitored here" / "an account that isn't signed in here yet" / "unclear (matches more than one account)" / "unknown" / "not checked". */
function activeKindText(k: ActiveKind, labelOf: (id: string) => string | null): string {
  if (k.state === 'matched') return (k.accountId && labelOf(k.accountId)) || 'unknown'
  if (k.state === 'unmonitored') return 'an account not monitored here'
  if (k.state === 'ambiguous') return 'unclear (matches more than one account)'
  if (k.state === 'off') return 'not checked'
  if (k.reason === 'unplaced') return "an account that isn't signed in here yet"
  return 'unknown'
}

/** The summary's first line, or null when the marker is off for both tools. */
export function activeHeader(snap: UsageSnapshot): string | null {
  const a = snap.monitor.activeOnThisMac
  if (!a || (a.claudeCode.state === 'off' && a.codex.state === 'off')) return null
  const labelOf = (id: string): string | null => snap.accounts.find((x) => x.id === id)?.label ?? null
  return `In use on this computer — Claude Code: ${activeKindText(a.claudeCode, labelOf)} · Codex: ${activeKindText(a.codex, labelOf)}`
}

/** "Claude next resets: the owner (2026-10-13 19:00 UTC) → Account owner (sign in)": one line per service that has accounts; null when none. */
export function nextResetsLines(snap: UsageSnapshot): string[] {
  const out: string[] = []
  for (const [service, name] of [['claude', 'Claude'], ['codex', 'Codex']] as const) {
    const list = snap.monitor.nextResets?.[service] ?? []
    if (list.length === 0) continue
    const parts = list.map((e) => `${e.label} (${e.resetsAt !== null ? `${e.resetsAt.slice(0, 16).replace('T', ' ')} UTC` : e.needsLogin ? 'sign in' : 'no reset time'})`)
    out.push(`${name} next resets: ${parts.join(' → ')}`)
  }
  return out
}

function view(snap: UsageSnapshot, accountId: string | undefined, source: SourceKind | undefined, detail: Detail) {
  const accounts = snap.accounts
    .filter((a) => accountId === undefined || a.id === accountId)
    .map((a) => ({ a, sources: a.sources.filter((s) => source === undefined || s.source === source).map(weeklyOnly) }))
    .filter((x) => x.sources.length > 0)
  return {
    generatedAt: snap.generatedAt,
    monitor: monitorBlock(snap),
    accounts: accounts.map(({ a, sources }) => ({
      id: a.id, label: a.label, ...(a.planRefs===undefined?{}:{planRefs:a.planRefs}), notes: a.notes ?? null, status: a.status, activeOnThisMac: a.activeOnThisMac, sources: sources.map((s) => (detail === 'full' ? s : compactSource(s)))
    })),
    // one line per source, then the account's notes line (when it has notes)
    lines: accounts.flatMap(({ a, sources }) => [...sources.map((s) => sourceLine(a, s, new Date(snap.generatedAt))), ...(notesLine(a) ? [notesLine(a) as string] : [])]),
    ...(accounts.some(({ a }) => notesLine(a) !== null) ? { notesNote: `"notes" are ${NOTES_ADVICE}: plain text, never enforced by the monitor.` } : {})
  }
}

const ok = (text: string): ToolResult => ({ content: [{ type: 'text', text }] })

export const WITHHELD = 'Error: output withheld (unexpected identity-like content); tell the owner'

const guarded = (text: string): ToolResult => ok(hasIdentityLikeContent(text) ? WITHHELD : text)

const compact = (value: unknown): string => JSON.stringify(value)

// ── argument validation ─────────────────────────────────────────────────────────────────────────────────────────

type Args = Record<string, unknown>

function only(args: Args, allowed: readonly string[]): void {
  for (const k of Object.keys(args)) if (!allowed.includes(k)) throw new ToolInputError(`unexpected argument; allowed: ${allowed.join(', ') || 'none'}`)
}

function accountArg(args: Args, snap: UsageSnapshot, required: boolean): string | undefined {
  const v = args.accountId
  if (v === undefined || v === null) {
    if (required) throw new ToolInputError('accountId is required')
    return undefined
  }
  if (!isAccountId(v)) throw new ToolInputError('accountId must be 1-32 characters of a-z, 0-9 and dash')
  if (!snap.accounts.some((a) => a.id === v)) throw new ToolInputError(`unknown account; known accounts: ${snap.accounts.map((a) => a.id).join(', ')}`)
  return v
}

function sourceArg(args: Args, required: boolean): SourceKind | undefined {
  const v = args.source
  if (v === undefined || v === null) {
    if (required) throw new ToolInputError('source is required: claude or codex')
    return undefined
  }
  if (v !== 'claude' && v !== 'codex') throw new ToolInputError('source must be "claude" or "codex"')
  return v
}

function detailArg(args: Args): Detail {
  const v = args.detail
  if (v === undefined || v === null) return 'summary'
  if (v !== 'summary' && v !== 'full') throw new ToolInputError('detail must be "summary" or "full"')
  return v
}

function hoursArg(args: Args): number {
  const v = args.hours
  if (v === undefined || v === null) return DEFAULT_HISTORY_HOURS
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 1) throw new ToolInputError(`hours must be a number from 1 to ${MAX_HISTORY_HOURS}`)
  return Math.min(Math.floor(v), MAX_HISTORY_HOURS)
}

/** Evenly thin a list to at most `max` items, always keeping the first and the last. */
export function thin<T>(rows: readonly T[], max: number): T[] {
  if (rows.length <= max) return [...rows]
  const out: T[] = []
  for (let i = 0; i < max; i++) out.push(rows[Math.round((i * (rows.length - 1)) / (max - 1))])
  return out
}

// ── the tools ───────────────────────────────────────────────────────────────────────────────────────────────────

const READ_ONLY = 'Read-only for accounts: it never logs in, switches accounts or changes account state.'

function def(name: string, description: string, properties: Record<string, unknown>, required: string[] = []): ToolDefinition {
  return { name, description, inputSchema: { type: 'object', properties, ...(required.length > 0 ? { required } : {}), additionalProperties: false } }
}

const accountProp = { type: 'string', description: 'Account id, e.g. "account-1" (lower-case letters, digits, dash). Omit for all accounts.' }
const sourceProp = { type: 'string', enum: ['claude', 'codex'], description: 'Which service. Omit for both.' }

/** Run a tool body: a ToolInputError becomes its fixed message, anything else the fixed failure phrase. */
async function run(body: () => ToolResult | Promise<ToolResult>): Promise<ToolResult> {
  try {
    return await body()
  } catch (e) {
    return ok(`Error: ${e instanceof ToolInputError ? e.message : FAILED}`)
  }
}

export function createUsageTools(deps: UsageToolDeps): ToolHandler[] {
  const now = deps.now ?? (() => new Date())
  const writeReply = deps.writeReply ?? createReplyWriter()
  const short = async (full: string, snap: UsageSnapshot, accountId?: string, source?: SourceKind, extra?: string): Promise<ToolResult> => {
    const inline = shortReply(snap, accountId, source, extra)
    // Guard before writing: a rejected reply must never be persisted, even if its short view looks innocuous.
    if (hasIdentityLikeContent(full) || hasIdentityLikeContent(inline)) return ok(WITHHELD)
    const file = await writeReply(full)
    return ok(`${inline}\nFull reply: ${file}`)
  }

  const snapshotTool: ToolHandler = {
    definition: def(
      'usage_snapshot',
      `Current usage of the monitored Claude and Codex accounts (and which monitored account the Claude Code and Codex logins on the owner's Mac use right now; read-only, agents cannot change it): status (ok, high, limit-hit, needs-login, stale, error), weekly usage windows with reset times; provider pace (base-plan points per hour used across the provider's accounts over the last 1 h, 6 h, 12 h, 24 h, each with a grade: ok, unreliable, no use or unknown), a 7-day forecast per provider (when every account would be at 100% with and without weekly limit resets, no-out-below paces, points that renew unused, the pace at which Claude and Codex would both be out) with the situation only and NO recommendation, limit resets available, credits, plan and how old the data is, plus the owner's optional notes for an account (advice from the owner, not enforced: plain text, e.g. which account to prefer or avoid). Replies give a short inline summary and end with Full reply: <host path> (private file retained for 24 h, up to 200 files). The file preserves the complete text and JSON. detail "summary" (default) selects common fields in that file; "full" adds the details (usage by product, reset items, 30-day reset history, credit tranches). Deprecated, kept for one release: monitor.providerPace.<kind>.estimate, .pool and .shares.*.poolPercentPerHour (the old pool and current-account estimates). ${READ_ONLY}`,
      { accountId: accountProp, source: sourceProp, detail: { type: 'string', enum: ['summary', 'full'], description: 'summary (default) or full' } }
    ),
    execute: (args) => run(() => {
      only(args, ['accountId', 'source', 'detail'])
      const snap = deps.scheduler.snapshot()
      const accountId = accountArg(args, snap, false)
      const source = sourceArg(args, false)
      const v = view(snap, accountId, source, detailArg(args))
      if (v.accounts.length === 0) throw new ToolInputError('that account has no such source')
      const { lines, ...json } = v
      const header = [activeHeader(snap), ...nextResetsLines(snap), ...forecastLines(snap, source)].filter((x): x is string => x !== null).join('\n')
      return short(`${header ? `${header}\n` : ''}${lines.join('\n')}\n\n${compact(json)}`, snap, accountId, source)
    })
  }

  const refreshTool: ToolHandler = {
    definition: def(
      'usage_refresh',
      `Fetch fresh usage now (a headless fetch of the usage pages; it can take up to about a minute and is bounded at 75 s) and return a short updated summary with Full reply: <host path> for all text and JSON. Refresh retries immediately, including after a local retry delay; an active HTTP429 server cooldown is reported with its next attempt time. Accounts that need a login are skipped unless an account or source is explicitly selected; a selected refresh can check whether a manual sign-in has restored access. Only the owner logs in, from the hub dashboard. Read-only for the accounts: it fetches usage but never logs in, switches accounts or changes anything.`,
      { accountId: accountProp }
    ),
    execute: (args) => run(async () => {
      only(args, ['accountId'])
      const accountId = accountArg(args, deps.scheduler.snapshot(), false)
      const entries = await deps.scheduler.refresh(accountId)
      const snap = deps.scheduler.snapshot()
      const refreshed = entries.map((e) => {
        const s = snap.accounts.find((a) => a.id === e.accountId)?.sources.find((x) => x.source === e.source)
        return {
          accountId: e.accountId, source: e.source, ok: e.ok,
          ...(e.reason !== undefined && (Object.hasOwn(REASON_TEXT, e.reason) || Object.hasOwn(CATEGORY_TEXT, e.reason)) ? { reason: e.reason } : {}),
          message: reasonText(e),
          ...(e.reason === 'floor' && s?.fetchedAt ? { fetchedAt: s.fetchedAt } : {}),
          ...(e.reason === 'backoff' && iso(e.nextAttemptAt) ? { nextAttemptAt: iso(e.nextAttemptAt) } : {})
        }
      })
      const lines = refreshed.map((r) => `${r.accountId} ${r.source}: ${r.message}${r.fetchedAt ? ` (fetchedAt ${r.fetchedAt})` : ''}`)
      const v = view(snap, accountId, undefined, 'summary')
      const { lines: summary, ...json } = v
      const provider = forecastLines(snap, undefined)
      summary.unshift(...provider)
      return short(`${lines.join('\n')}\n\n${summary.join('\n')}\n\n${compact({ refreshed, snapshot: json })}`, snap, accountId, undefined, `Refresh: ${refreshed.filter(r => r.ok).length}/${refreshed.length} succeeded; details in full reply.`)
    })
  }

  const loginTool: ToolHandler = {
    definition: def('usage_login_status', `Which accounts and sources are signed in, need a login, or have a login window open right now, with the owner's notes for an account when it has some (${NOTES_ADVICE}). ${LOGIN_NOTE} This tool cannot start a login. ${READ_ONLY}`, {}),
    execute: (args) => run(() => {
      only(args, [])
      const snap = deps.scheduler.snapshot()
      const sources = snap.accounts.flatMap((a) => a.sources.map((s) => ({ accountId: a.id, source: s.source, auth: s.auth, loginInProgress: s.loginInProgress })))
      const lines = sources.map((s) => `${s.accountId} ${s.source}: ${s.auth}${s.loginInProgress ? ' (login window open)' : ''}`)
      // The notes of every account that has some (the owner's advice for whoever uses the account: e.g. "re-login needs Account owner's phone").
      const withNotes = snap.accounts.filter((a) => notesLine(a) !== null)
      const noteLines = withNotes.map((a) => notesLine(a) as string)
      const accounts = withNotes.map((a) => ({ accountId: a.id, label: a.label, notes: a.notes as string }))
      return guarded(`${lines.join('\n')}${noteLines.length > 0 ? `\n\n${noteLines.join('\n')}` : ''}\n\n${LOGIN_NOTE}\n\n${compact({ sources, ...(accounts.length > 0 ? { accounts, notesNote: `"notes" are ${NOTES_ADVICE}: plain text, never enforced by the monitor.` } : {}), note: LOGIN_NOTE })}`)
    })
  }

  const historyTool: ToolHandler = {
    definition: def(
      'usage_history',
      `Usage history of one account's source over the last N hours (1-${MAX_HISTORY_HOURS}, default ${DEFAULT_HISTORY_HOURS}), oldest first. Short inline summary; Full reply: <host path> holds all text and JSON. Rows: t (time), w (percent used per window kind), cr (credit balance), rs (limit resets available), st (status). Long ranges are thinned to at most ${MAX_HISTORY_ROWS} rows. ${READ_ONLY}`,
      { accountId: accountProp, source: { ...sourceProp, description: 'claude or codex' }, hours: { type: 'integer', minimum: 1, maximum: MAX_HISTORY_HOURS, description: `Hours back from now (default ${DEFAULT_HISTORY_HOURS}, at most ${MAX_HISTORY_HOURS}).` } },
      ['accountId', 'source']
    ),
    execute: (args) => run(async () => {
      only(args, ['accountId', 'source', 'hours'])
      const snap = deps.scheduler.snapshot()
      const accountId = accountArg(args, snap, true) as string
      const source = sourceArg(args, true) as SourceKind
      if (!snap.accounts.find((a) => a.id === accountId)?.sources.some((s) => s.source === source)) throw new ToolInputError('that account has no such source')
      const hours = hoursArg(args)
      const all: HistoryRow[] = await deps.history.read(accountId, source, hours, now())
      const sourceView=weeklyOnly(snap.accounts.find(a=>a.id===accountId)!.sources.find(s=>s.source===source)!)
      const keys=new Set(historyKeys(sourceView.windows).filter((k):k is string=>k!==null))
      const rows = thin(all, MAX_HISTORY_ROWS).map((r) => ({ t: r.t, w: Object.fromEntries(Object.entries(r.w).filter(([k])=>keys.has(k))), cr: r.cr, rs: r.rs, st: r.st }))
      const text = `${accountId} ${source}: ${all.length} rows in the last ${hours} h${rows.length < all.length ? ` (thinned to ${rows.length})` : ''}`
      return short(`${text}\n\n${compact({ accountId, source, hours, total: all.length, thinned: rows.length < all.length, rows })}`, snap, accountId, source, text)
    })
  }

  return [snapshotTool, refreshTool, loginTool, historyTool]
}

