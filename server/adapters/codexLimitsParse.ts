// Parsers for the two `codex app-server` answers the monitor uses (W2.83). PURE over `unknown`, built field by field through the
// sanitize helpers (never spreading input); every string passes the charset and length caps first.

import type { ParsedSource } from '../scheduler/scheduler.js'
import type { ResetItem, ResetStatus, UsageWindow } from '../model/snapshot.js'
import { MAX_ENUM, MAX_LABEL, bool, epochSecondsToIso, isObj, num, prop, text } from './sanitize.js'
import type { Obj } from './sanitize.js'

const ACCOUNT_ID = /^[A-Za-z0-9_-]{8,64}$/

function windowLabel(seconds: number | null): string {
  if (seconds === 604800) return 'Codex weekly'
  if (seconds !== null && seconds > 0) {
    const hours = seconds / 3600
    return `Codex ${Number.isInteger(hours) ? hours : Math.round(hours * 10) / 10}h`
  }
  return 'Codex'
}

function window(w: unknown, kind: UsageWindow['kind'], label?: string): UsageWindow | null {
  if (!isObj(w)) return null
  const used = num(prop(w, 'usedPercent'))
  if (used === null) return null
  const minutes = num(prop(w, 'windowDurationMins'))
  const windowSeconds = minutes === null ? null : minutes * 60
  if (windowSeconds === 18000) return null // the retired five-hour limit is never shown
  return { kind, label: label ?? windowLabel(windowSeconds), scope: null, usedPercent: used, resetsAt: epochSecondsToIso(prop(w, 'resetsAt')), windowSeconds, severity: null, active: null }
}

function resetStatus(v: unknown): ResetStatus {
  return v === 'available' || v === 'redeemed' || v === 'expired' ? v : 'other'
}

/** The `account/rateLimits/read` answer as the monitor's own shape. null = not the shape of an answer. PURE. */
export function parseRateLimits(result: unknown, now: Date): ParsedSource | null {
  if (!isObj(result)) return null
  const byId = prop(result, 'rateLimitsByLimitId')
  const main: unknown = (isObj(byId) ? prop(byId, 'codex') : undefined) ?? prop(result, 'rateLimits')
  if (!isObj(main)) return null
  const windows: UsageWindow[] = []
  const primary = window(prop(main, 'primary'), 'codex-primary')
  const secondary = window(prop(main, 'secondary'), 'codex-secondary')
  if (primary) windows.push(primary)
  if (secondary) windows.push(secondary)
  if (windows.length === 0) return null // no figure at all: not an answer worth showing
  const extra: UsageWindow[] = []
  if (isObj(byId)) {
    for (const [id, snap] of Object.entries(byId).slice(0, 8)) {
      if (id === 'codex' || !isObj(snap)) continue
      const label = text(prop(snap, 'limitName'), MAX_LABEL) ?? text(id, MAX_LABEL) ?? 'Additional'
      for (const k of ['primary', 'secondary']) {
        const w = window(prop(snap, k), 'other', label)
        if (w) extra.push(w)
      }
    }
  }
  const warnings: string[] = []
  const summary = prop(result, 'rateLimitResetCredits')
  let limitResets: ParsedSource['limitResets'] = null
  if (isObj(summary)) {
    const available = num(prop(summary, 'availableCount'))
    const rows = prop(summary, 'credits')
    const items: ResetItem[] = Array.isArray(rows)
      ? rows.slice(0, 200).filter(isObj).map((c: Obj): ResetItem => ({
          type: text(prop(c, 'resetType'), MAX_ENUM), label: null, status: resetStatus(prop(c, 'status')), count: 1, total: null,
          grantedAt: epochSecondsToIso(prop(c, 'grantedAt')), expiresAt: epochSecondsToIso(prop(c, 'expiresAt')), redeemedAt: null, usableNow: null, clears: []
        })).filter((i) => i.status === 'available')
      : []
    if (available !== null) limitResets = { available, applicableNow: null, items, history30d: null, eligible: null, atLimit: null, cooldownUntil: null, asOf: now.toISOString() }
  }
  if (limitResets === null) warnings.push('resets unavailable')
  const c = prop(main, 'credits')
  let balance: number | null = null
  const hasCredits = bool(prop(c, 'hasCredits'))
  if (isObj(c) && hasCredits !== false) {
    const raw = prop(c, 'balance')
    if (typeof raw === 'string' && /^-?\d{1,12}(\.\d{1,12})?$/.test(raw.trim())) balance = Number(raw.trim())
    else if (raw !== null && raw !== undefined) warnings.push('credits unreadable')
  }
  const reached = text(prop(main, 'rateLimitReachedType'), MAX_LABEL)
  return {
    plan: text(prop(main, 'planType'), MAX_LABEL),
    windows,
    limitResets,
    credits: { balance, unit: 'credits', unlimited: bool(prop(c, 'unlimited')), hasCredits, overageLimitReached: null, nextExpiresAt: null, autoReload: null, tranches: [], approxMessages: null, asOf: now.toISOString() },
    codex: { allowed: bool(prop(result, 'ordinaryUsageAllowed')), limitReached: reached !== null, limitReachedType: reached, spendControlReached: bool(prop(main, 'spendControlReached')), extraWindows: extra },
    warnings
  }
}

/** The ChatGPT account id out of `account/read`. null = no ChatGPT login (signed out, API key) or no usable id. PURE. */
export function accountIdOf(result: unknown): { state: 'login'; accountId: string } | { state: 'no-login' } | { state: 'unknown' } {
  if (!isObj(result)) return { state: 'unknown' }
  const account = prop(result, 'account')
  if (account === null || account === undefined) return { state: 'no-login' }
  if (!isObj(account) || prop(account, 'type') !== 'chatgpt') return { state: 'no-login' }
  const id = prop(prop(result, 'workspaceRouting'), 'chatgptAccountId')
  return typeof id === 'string' && ACCOUNT_ID.test(id) ? { state: 'login', accountId: id } : { state: 'unknown' }
}

