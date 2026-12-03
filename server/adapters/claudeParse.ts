// claude.ai parser (architecture §7.3). PURE over `unknown`: every output field is built explicitly, input is never
// spread, a wrong type becomes null, and unknown / reserved keys are ignored.
//
// Inputs are the allowlisted top-level keys of the two documents the in-page batch returns (§11):
//   usage   = GET /api/organizations/{org}/usage?cedar_ember=true&skip_spend=true   (REQUIRED document)
//   credits = GET /api/organizations/{org}/prepaid/credits                          (a SECTION)
// HTTP-level outcomes (401/403/429/5xx, challenges) are classified by the batch, not here.

import type { ClaudeDetails, CreditTranche, Credits, LimitResets, ResetItem, UsageWindow, WindowKind } from '../model/snapshot.js'
import { MAX_ENUM, MAX_GRANT_LABEL, MAX_LABEL, bool, count, enumList, isObj, iso, num, prop, text } from './sanitize.js'
import type { Obj } from './sanitize.js'

export interface ClaudeParseContext {
  now: Date
  /** Number of organizations the page saw (recorded in details); null if unknown. */
  orgCount: number | null
}

export interface ClaudeParsed {
  plan: string | null
  windows: UsageWindow[]
  /** null = `cedar_ember` absent or null: no resets data (not an error). */
  limitResets: LimitResets | null
  /** undefined = the credits section was missing or unreadable: the caller keeps its last good value (warning added). */
  credits: Credits | null | undefined
  claude: ClaudeDetails
  warnings: string[]
}

export type ClaudeParseResult = { ok: true; value: ClaudeParsed } | { ok: false; category: 'parse' }

const KIND_MAP: Record<string, { kind: WindowKind; label: string }> = {
  session: { kind: 'session', label: 'Session' },
  weekly_all: { kind: 'weekly', label: 'Weekly' },
  weekly_scoped: { kind: 'weekly-scoped', label: 'Scoped weekly' }
}

/**
 * The scope of a limit: a plain string (older shape), or the live shape `{ model: { display_name } }` (3.1 review P3 #4);
 * either goes through text(). Anything else is null. `kind` stays the identifier of a window; the scope is only its label.
 */
function scopeText(scope: unknown): string | null {
  if (typeof scope === 'string') return text(scope, MAX_LABEL)
  return text(prop(prop(scope, 'model'), 'display_name'), MAX_LABEL)
}

function window(kind: WindowKind, label: string, o: Obj, percentKey: 'percent' | 'utilization'): UsageWindow {
  return {
    kind,
    label,
    scope: scopeText(prop(o, 'scope')),
    usedPercent: num(prop(o, percentKey)),
    resetsAt: iso(prop(o, 'resets_at')),
    windowSeconds: null,
    severity: text(prop(o, 'severity'), MAX_ENUM),
    active: bool(prop(o, 'is_active'))
  }
}

function windowsFromLimits(limits: unknown[]): UsageWindow[] {
  const out: UsageWindow[] = []
  for (const item of limits.slice(0, 20)) {
    if (!isObj(item)) continue
    const rawKind = typeof item.kind === 'string' ? item.kind : null
    if (rawKind === 'session' || rawKind === 'five_hour') continue
    const mapped = rawKind !== null && Object.hasOwn(KIND_MAP, rawKind) ? KIND_MAP[rawKind] : null
    out.push(mapped ? window(mapped.kind, mapped.label, item, 'percent') : window('other', text(rawKind, MAX_LABEL) ?? 'Other', item, 'percent'))
  }
  // Fable = the weekly_scoped limit, identified by KIND, never by scope (its value is unknown and may be null).
  const scoped = out.filter((w) => w.kind === 'weekly-scoped')
  for (const w of scoped) {
    w.label = scoped.length === 1 && (w.scope === null || /fable/i.test(w.scope)) ? 'Fable' : (w.scope ?? 'Scoped weekly')
  }
  return out
}

function windowsFallback(usage: Obj): UsageWindow[] {
  const out: UsageWindow[] = []
  const seven = prop(usage, 'seven_day')

  if (isObj(seven)) out.push(window('weekly', 'Weekly', seven, 'utilization'))
  return out
}

function extraWeekly(usage: Obj): UsageWindow[] {
  const out: UsageWindow[] = []
  for (const [key, kind, label] of [['seven_day_opus', 'weekly-opus', 'Opus weekly'], ['seven_day_sonnet', 'weekly-sonnet', 'Sonnet weekly']] as const) {
    const o = prop(usage, key)
    if (isObj(o) && num(prop(o, 'utilization')) !== null) out.push(window(kind, label, o, 'utilization'))
  }
  return out
}

function parseResets(cedar: unknown, now: Date): LimitResets | null {
  if (!isObj(cedar)) return null
  const grants = prop(cedar, 'grants')
  const items: ResetItem[] = []
  let available = 0
  for (const g of Array.isArray(grants) ? grants.slice(0, 20) : []) {
    if (!isObj(g)) continue
    const left = count(prop(g, 'resets_left')) ?? 0
    const usable = bool(prop(g, 'usable_now'))
    items.push({
      type: text(prop(g, 'type'), MAX_ENUM),
      label: text(prop(g, 'label'), MAX_GRANT_LABEL),
      status: left > 0 ? 'available' : 'redeemed',
      count: left,
      total: count(prop(g, 'resets_total')),
      grantedAt: iso(prop(g, 'starts_at')),
      expiresAt: iso(prop(g, 'ends_at')),
      redeemedAt: null,
      usableNow: usable,
      clears: enumList(prop(g, 'clears'))
    })
    if (usable !== false) available += left
  }
  return {
    available,
    applicableNow: null,
    items,
    history30d: null,
    eligible: bool(prop(cedar, 'eligible')),
    atLimit: bool(prop(cedar, 'at_limit')),
    cooldownUntil: iso(prop(cedar, 'cooldown_until')),
    asOf: now.toISOString()
  }
}

function parseCredits(doc: unknown, now: Date): Credits | undefined {
  if (!isObj(doc)) return undefined
  const credits = prop(prop(doc, 'balance'), 'credits')
  const minor = count(prop(credits, 'amount_minor'))
  const exponent = count(prop(credits, 'exponent'))
  const balance = minor !== null && exponent !== null && exponent <= 6 ? minor / 10 ** exponent : num(prop(doc, 'balance_credits'))
  const tranches: CreditTranche[] = []
  const rawTranches = prop(doc, 'tranches')
  for (const t of Array.isArray(rawTranches) ? rawTranches.slice(0, 50) : []) {
    const granted = num(prop(t, 'granted_amount_minor_units'))
    const remaining = num(prop(t, 'remaining_amount_minor_units'))
    if (granted === null || remaining === null) continue
    tranches.push({
      grantedMinor: granted,
      remainingMinor: remaining,
      grantedAt: iso(prop(t, 'granted_at')),
      expiresAt: iso(prop(t, 'expires_at')),
      scopeKind: text(prop(prop(t, 'scope'), 'kind'), MAX_ENUM)
    })
  }
  const currency = text(prop(doc, 'currency'), MAX_ENUM)
  return {
    balance,
    unit: currency ? currency.toLowerCase() : 'credits',
    unlimited: null,
    hasCredits: null,
    overageLimitReached: null,
    nextExpiresAt: iso(prop(doc, 'next_expires_at')),
    autoReload: Object.hasOwn(doc, 'auto_reload_settings') ? doc.auto_reload_settings !== null && doc.auto_reload_settings !== undefined : null,
    tranches,
    approxMessages: null,
    asOf: now.toISOString()
  }
}

function parseDetails(usage: Obj, orgCount: number | null): ClaudeDetails {
  const rows = prop(prop(usage, 'seven_day_breakdown'), 'rows')
  const breakdown: { key: string; label: string; percent: number }[] = []
  for (const r of Array.isArray(rows) ? rows.slice(0, 12) : []) {
    const percent = num(prop(r, 'percent'))
    if (percent === null) continue
    breakdown.push({ key: text(prop(r, 'key'), MAX_ENUM) ?? 'other', label: text(prop(r, 'display_name'), MAX_LABEL) ?? 'Other', percent })
  }
  const shares = prop(usage, 'weekly_scoped_shares')
  const extra = prop(usage, 'extra_usage')
  const spend = prop(usage, 'spend')
  const used = prop(spend, 'used')
  const limit = prop(spend, 'limit')
  return {
    breakdown: Array.isArray(rows) ? breakdown : null,
    breakdownAsOf: iso(prop(prop(usage, 'seven_day_breakdown'), 'as_of')),
    scopedShares: (Array.isArray(shares) ? shares.slice(0, 12) : []).flatMap((s) => {
      const index = count(prop(s, 'limit_index'))
      return index === null ? [] : [{ limitIndex: index, usedPercentOfWeekly: num(prop(s, 'used_percent_of_weekly')), allowancePercentOfWeekly: num(prop(s, 'allowance_percent_of_weekly')) }]
    }),
    extraUsage: isObj(extra)
      ? {
          enabled: bool(prop(extra, 'is_enabled')),
          monthlyLimit: num(prop(extra, 'monthly_limit')),
          usedCredits: num(prop(extra, 'used_credits')),
          utilization: num(prop(extra, 'utilization')),
          currency: text(prop(extra, 'currency'), MAX_ENUM),
          spendLimitReached: bool(prop(extra, 'spend_limit_reached')),
          userDisabled: bool(prop(extra, 'user_disabled'))
        }
      : null,
    spend: isObj(spend)
      ? {
          usedMinor: num(prop(used, 'amount_minor')),
          exponent: count(prop(used, 'exponent')),
          currency: text(prop(used, 'currency'), MAX_ENUM),
          limitMinor: isObj(limit) ? num(prop(limit, 'amount_minor')) : num(limit),
          percent: num(prop(spend, 'percent')),
          enabled: bool(prop(spend, 'enabled'))
        }
      : null,
    orgCount: orgCount !== null && count(orgCount) !== null ? orgCount : null
  }
}

/**
 * Parse the claude usage document (required) and the credits document (a section).
 * `ok:false, category:'parse'` when the usage document lacks a `limits` array and recognized weekly/legacy usage objects.
 */
export function parseClaude(usage: unknown, credits: unknown, ctx: ClaudeParseContext): ClaudeParseResult {
  if (!isObj(usage)) return { ok: false, category: 'parse' }
  const limits = prop(usage, 'limits')
  if (!Array.isArray(limits) && !isObj(prop(usage, 'seven_day')) && !isObj(prop(usage, 'five_hour'))) return { ok: false, category: 'parse' }

  // Windows come from limits[] when present; with no usable limits[] entry fall back to seven_day; five_hour is ignored.
  let windows = Array.isArray(limits) ? windowsFromLimits(limits) : []
  if (windows.length === 0) windows = windowsFallback(usage)
  windows = windows.concat(extraWeekly(usage))

  const warnings: string[] = []
  const parsedCredits = credits === undefined ? undefined : parseCredits(credits, ctx.now)
  if (parsedCredits === undefined) warnings.push('credits unavailable')

  const cedar = prop(usage, 'cedar_ember')
  const details=parseDetails(usage, ctx.orgCount)
  if(Array.isArray(limits))details.scopedShares=details.scopedShares.flatMap(share=>{
    const item=limits[share.limitIndex]
    if(!isObj(item)||item.kind==='session'||item.kind==='five_hour')return[]
    const removed=limits.slice(0,share.limitIndex).filter(v=>isObj(v)&&(v.kind==='session'||v.kind==='five_hour')).length
    return[{limitIndex:share.limitIndex-removed,usedPercentOfWeekly:share.usedPercentOfWeekly,allowancePercentOfWeekly:share.allowancePercentOfWeekly}]
  })
  return {
    ok: true,
    value: {
      plan: text(prop(usage, 'rateLimitTier'), MAX_LABEL) ?? text(prop(prop(cedar, 'event_props'), 'tier'), MAX_LABEL),
      windows,
      limitResets: parseResets(cedar, ctx.now),
      credits: parsedCredits,
      claude: details,
      warnings
    }
  }
}
