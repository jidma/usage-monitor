// The 7-day forecast (W2.150 spec rev 3 §4-§6): per-account rows, the provider "out" in the best order with and without weekly
// limit resets, "no out below", renews unused, and Claude+Codex both out. PURE. Port of planner-prototype.py.
// No caps, no stops: every account is a normal account. Notes are never read. No recommendation leaves this module except the
// `popupOnly` block, which only the page's Suggested plan popup reads (the MCP tool strips it).
//
// TWO ORDERS (W2.163) - keep them apart:
//   1. CARD order = IN-USE FIRST: the account in use on this computer (`inUseId`) is drained first, until it is empty or reaches its own
//      reset; the others then follow soonest-refill-first (least waste). With no account in use it is plain least-waste. Everything the
//      card and `usage_snapshot` show (out, spare, renews unused, the week rows, both-out, byPair, noOutBelow) uses this order.
//   2. PLAN order = LEAST-WASTE, ignoring who is in use: ONLY the Suggested plan popup ("Use now: X") reads it, from `popupOnly`.
import type {AccountSnapshot, SourceKind} from './snapshot.js'
import {defaultPlanMap, planOf} from './plans.js'
import type {PlanMap} from './plans.js'
import {weeklyWindow} from './weekly.js'
import {r1} from './paceRules.js'

const H = 3600
export const WEEK = 7 * 24 * H
const MIN_INTERVAL_S = 60
const SAME_RESET_S = 60
const EPS = 1e-6
const VALID = ['ok', 'high', 'limit-hit']

export const iso = (t: number): string => new Date(Math.floor(t) * 1000).toISOString().slice(0, 19) + 'Z'

/** Whether one limit-reset item refills the weekly quota (Claude: clears seven_day; Codex: type codexRateLimits). */
export const isWeeklyReset = (kind: SourceKind, i: {type: string | null; clears: readonly string[]}): boolean => (kind === 'claude' ? i.clears.includes('seven_day') : i.type === 'codexRateLimits')
/** How many available weekly limit resets a source has (the history's `rw`); null when the source has no limit-reset block. */
export function weeklyLimitResetCount(s: {source: SourceKind; limitResets: {items: readonly {status: string; count: number; type: string | null; clears: readonly string[]}[]} | null}): number | null {
  if (!s.limitResets) return null
  return s.limitResets.items.filter((i) => i.status === 'available' && isWeeklyReset(s.source, i)).reduce((n, i) => n + Math.max(1, Number.isFinite(i.count) ? i.count : 1), 0)
}

export interface FAccount {
  id: string; label: string; kind: SourceKind; plan: string; mult: number
  used: number; left: number; full: number
  /** Epoch seconds of the next refill; null = week not started or unknown. */
  reset: number | null
  started: boolean
  window: number
  rolling: boolean
  fetched: number
  assumedRefilled: boolean
  /** Expiry (epoch s) of each unexpired weekly-capable limit reset. */
  weekly: number[]
  other: number
}
export interface LeftOut { accountId: string; label: string; reason: 'needs-login' | 'error' | 'stale' | 'no-reading' | 'unknown-plan' }
export interface ForecastInput { accounts: FAccount[]; leftOut: LeftOut[] }

/** The forecast inputs of one provider from the monitor's account snapshots (§2). */
export function forecastInput(accounts: readonly AccountSnapshot[], kind: SourceKind, now: number, intervalSec: number, planMap: PlanMap = defaultPlanMap()): ForecastInput {
  const out: FAccount[] = [], leftOut: LeftOut[] = []
  for (const a of accounts) for (const s of a.sources.filter((x) => x.source === kind)) {
    const w = weeklyWindow(s), plan = planOf(a.planRefs, kind, planMap, s.plan)
    const fetched = s.fetchedAt === null ? NaN : Date.parse(s.fetchedAt) / 1000
    const mult = plan?.usageMultiplier
    let reason: LeftOut['reason'] | null = null
    if (s.status === 'stale' && s.auth === 'authenticated' && !s.lastError) reason = 'stale'
    else if (!VALID.includes(s.status) || s.auth !== 'authenticated' || s.lastError) reason = s.status === 'needs-login' ? 'needs-login' : 'error'
    else if (!w || w.usedPercent === null) reason = 'no-reading'
    else if (!Number.isFinite(fetched) || now - fetched > intervalSec * 3) reason = 'stale'
    else if (mult == null || !(mult > 0)) reason = 'unknown-plan'
    if (reason) { leftOut.push({accountId: a.id, label: a.label, reason}); continue }
    const window = Number(w!.windowSeconds ?? WEEK)
    let reset = w!.resetsAt ? Date.parse(w!.resetsAt) / 1000 : null
    let used = Number(w!.usedPercent)
    // Codex weeks roll: at 0% the reported reset is "reading time + window" and slides with every reading: the week has not started.
    let notStarted = kind === 'codex' && used === 0 && reset !== null && Math.abs(reset - fetched - window) <= 120
    let assumedRefilled = false
    if (reset !== null && !notStarted && reset <= now) { // reset passed, not re-read yet: refilled by the clock
      assumedRefilled = true; used = 0
      if (kind === 'codex') { notStarted = true; reset = null } else while (reset <= now) reset += window
    }
    const avail = (s.limitResets?.items ?? []).filter((i) => i.status === 'available')
    const weekly = avail.filter((i) => i.expiresAt && Date.parse(i.expiresAt) / 1000 > now && isWeeklyReset(kind, i))
      .map((i) => Date.parse(i.expiresAt!) / 1000).sort((x, y) => x - y)
    out.push({id: a.id, label: a.label, kind, plan: plan!.name, mult: mult!, used, left: (100 - Math.min(100, Math.max(0, used))) * mult!, full: 100 * mult!,
      reset: notStarted ? null : reset, started: !notStarted, window, rolling: kind === 'codex', fetched, assumedRefilled, weekly, other: avail.length - weekly.length})
  }
  return {accounts: out, leftOut}
}

// ── the simulation (rev 3 §5, rev 4 §3 week view) ───────────────────────────────────────────────────────────────────

export interface Unused { accountId: string; label: string; points: number; at: string }
interface InUse { _from: number; _to: number; pointsUsed: number; leftAtStart: number; leftAtEnd: number; limitReset: boolean }
interface Refill { _at: number; _unusedPoints: number; at: string; unusedPoints: number; refillsToPoints: number; afterLimitReset: boolean }
interface SimState extends FAccount {
  fromReset: boolean; inuse: InUse[]; refills: Refill[]; states: [string, number, number][]; weekStartsAt: number | null; refilledAt: number | null
}
export interface SimResult {
  out: [number, number][]
  unused: Unused[]
  resetLeft: (Unused)[]
  applied: {accountId: string; label: string; at: string; expiresAt: string}[]
  accounts: SimState[]
  end: number
}

/** The provider in order: always draw from the account with points whose refill comes soonest (rev 3 §5.2, least waste). With `inUseId`
 * (W2.163) that account is drawn first, until it is empty or reaches its own reset; then the soonest-refill-first order resumes. */
export function simulate(accts: readonly FAccount[], now: number, rate: number, withResets: boolean, horizon: {end: number; includeEndRefills?: boolean} = {end: now + WEEK}, inUseId: string | null = null): SimResult {
  const A: SimState[] = accts.map((a) => ({...a, weekly: [...a.weekly], fromReset: false, inuse: [], refills: [], states: [], weekStartsAt: null, refilledAt: null}))
  const end = horizon.end
  let t = now
  const out: [number, number][] = [], unused: Unused[] = [], resetLeft: Unused[] = [], applied: SimResult['applied'] = []
  let outStart: number | null = null
  let priority: string | null = inUseId !== null && A.some((a) => a.id === inUseId) ? inUseId : null // the in-use account, until it is empty or refilled
  const order = (a: SimState): [number, string] => [a.started && a.reset !== null ? a.reset : Infinity, a.id]
  const cmp = (x: [number, string], y: [number, string]): number => (x[0] !== y[0] ? (x[0] < y[0] ? -1 : 1) : x[1] < y[1] ? -1 : x[1] > y[1] ? 1 : 0)
  const mark = (a: SimState, state: string, f: number, to: number): void => {
    if (to - f < EPS) return
    const last = a.states[a.states.length - 1]
    if (last && last[0] === state && Math.abs(last[2] - f) < EPS) last[2] = to
    else a.states.push([state, f, to])
  }
  const idleState = (a: SimState): string => (a.left <= EPS ? 'empty' : 'waiting')
  for (let guard = 0; (t < end - EPS || (horizon.includeEndRefills && t <= end + EPS)) && guard < 20000; guard++) {
    for (const a of A) {
      while (a.started && a.reset !== null && a.reset <= t + EPS) {
        a.refills.push({_at: a.reset, _unusedPoints: a.left, at: iso(a.reset), unusedPoints: r1(a.left), refillsToPoints: a.full, afterLimitReset: a.fromReset})
        if (a.left > 0.5) (a.fromReset ? resetLeft : unused).push({accountId: a.id, label: a.label, points: r1(a.left), at: iso(a.reset)})
        a.left = a.full; a.fromReset = false; a.refilledAt = t
        if (a.id === priority) priority = null // reached its own reset: the in-use account is a normal account again
        if (a.rolling) { a.started = false; a.reset = null } else a.reset += a.window // Codex: the next week starts at first use
      }
    }
    if (priority !== null && A.find((a) => a.id === priority)!.left <= EPS) priority = null // empty: no longer first (also after a limit reset)
    if (t >= end - EPS) break
    let cand = A.filter((a) => a.left > EPS)
    if (!cand.length && withResets) {
      const opts = A.flatMap((a) => a.weekly.filter((e) => e > t).map((e) => ({a, e})))
      if (opts.length) {
        // the account whose natural refill is furthest away (ties: the reset that expires first, then the account id)
        const best = opts.reduce((b, x) => {
          const kb = order(b.a)[0], kx = order(x.a)[0]
          if (kx !== kb) return kx > kb ? x : b
          if (x.e !== b.e) return x.e < b.e ? x : b
          return x.a.id > b.a.id ? x : b
        })
        const a = best.a
        a.weekly.splice(a.weekly.indexOf(best.e), 1)
        a.left = a.full; a.fromReset = true
        if (a.rolling) { a.started = true; a.reset = t + a.window } // observed: a Codex limit reset restarts the 7 days
        applied.push({accountId: a.id, label: a.label, at: iso(t), expiresAt: iso(best.e)})
        cand = [a]
      }
    }
    let nxt = Math.min(end, ...A.filter((a) => a.started && a.reset !== null && a.reset > t + EPS).map((a) => a.reset!))
    if (!cand.length) { if (outStart === null) outStart = t; for (const a of A) mark(a, 'empty', t, nxt); t = nxt; continue }
    if (outStart !== null) { if (t - outStart >= MIN_INTERVAL_S) out.push([outStart, t]); outStart = null }
    if (rate <= 0) { for (const a of A) mark(a, idleState(a), t, nxt); t = nxt; continue }
    let pick = cand.reduce((b, x) => (cmp(order(x), order(b)) < 0 ? x : b))
    if (priority !== null) { const p = cand.find((a) => a.id === priority); if (p) pick = p; else priority = null } // in-use first; empty = no longer first
    if (!pick.started) { pick.started = true; pick.reset = t + pick.window; pick.weekStartsAt = t; nxt = Math.min(nxt, pick.reset) }
    const dryAt = t + pick.left / rate * H, dries = dryAt <= nxt // the step ends because this account runs dry: its points are exactly 0 (no float stall)
    if (dries) nxt = dryAt
    const left0 = pick.left, use = dries ? left0 : rate * (nxt - t) / H
    pick.left = dries ? 0 : Math.max(0, left0 - use)
    for (const a of A) if (a !== pick) mark(a, idleState(a), t, nxt)
    mark(pick, 'in-use', t, nxt)
    const U = pick.inuse, last = U[U.length - 1]
    const sameWeek = pick.refilledAt === null || Math.abs(pick.refilledAt - t) > EPS
    if (last && Math.abs(last._to - t) < EPS && last.limitReset === pick.fromReset && sameWeek) { last._to = nxt; last.pointsUsed += use; last.leftAtEnd = pick.left }
    else U.push({_from: t, _to: nxt, pointsUsed: use, leftAtStart: left0, leftAtEnd: pick.left, limitReset: pick.fromReset})
    t = nxt
  }
  if (outStart !== null && end - outStart >= MIN_INTERVAL_S) out.push([outStart, end])
  return {out, unused, resetLeft, applied, accounts: A, end}
}

/** Waste at expiry of balances held now or received in the first six days. A balance received in
 * the last day belongs to the next week. Rolling weeks still start on first use. Observe at most 14 days. */
export function renewalWaste(accts: readonly FAccount[], now: number, rate: number, inUseId: string | null = null): {unused: Unused[]; points: number; coversUntil: string; capped: boolean} {
  const acquisitionCutoff = now + 6 * 24 * H, cap = now + 2 * WEEK
  const sim = simulate(accts, now, rate, false, {end: cap, includeEndRefills: true}, inUseId)
  const unused: Unused[] = []
  let points = 0, coversUntil = now, capped = false
  for (const a of sim.accounts) {
    let acquiredAt = now, until = now
    for (const r of a.refills) {
      if (acquiredAt > acquisitionCutoff + EPS) break
      points += r._unusedPoints
      if (r._unusedPoints > EPS) unused.push({accountId: a.id, label: a.label, points: r._unusedPoints, at: r.at})
      until = r._at
      acquiredAt = r._at
    }
    if (acquiredAt <= acquisitionCutoff + EPS) { until = cap; capped = true }
    coversUntil = Math.max(coversUntil, until)
  }
  unused.sort((a, b) => cmpStr(a.at, b.at) || cmpStr(a.accountId, b.accountId))
  return {unused, points, coversUntil: iso(coversUntil), capped}
}

// ── the week view (rev 4 §3) ─────────────────────────────────────────────────────────────────────────────────────────

export interface InUseJson { from: string; to: string; hours: number; pointsUsed: number; leftAtStart: number; leftAtEnd: number; endsBy: 'empty' | 'refill' | 'horizon' | 'switch'; limitReset?: boolean }
export interface WeekRow {
  order: number; accountId: string; label: string; /** True on the account in use on this computer (card order only; always false in the plan's rows). */ inUseNow: boolean; usedPercent: number; leftPoints: number; fullPoints: number
  refillAt: string | null; weekNotStarted: boolean; weekStartsAt: string | null; assumedRefilled: boolean
  inUse: InUseJson[]
  refills: {at: string; unusedPoints: number; refillsToPoints: number; afterLimitReset?: boolean}[]
  states: {state: 'in-use' | 'waiting' | 'empty'; from: string; to: string}[]
  firstInUseAt: string | null; firstEmptyAt: string | null
}
/** The rows of a simulation, numbered in display order: the in-use account (`inUseId`) first, the others by their first use. */
export function weekRows(sim: SimResult, accts: readonly FAccount[], flags = false, inUseId: string | null = null): WeekRow[] {
  const end = sim.end
  const rows = accts.map((a0): WeekRow => {
    const a = sim.accounts.find((x) => x.id === a0.id)!
    const refillTs = a.refills.map((r) => Date.parse(r.at) / 1000)
    const inUse = a.inuse.map((u): InUseJson => {
      const endsBy = Math.abs(u._to - end) < 1 ? 'horizon' : u.leftAtEnd <= EPS ? 'empty' : refillTs.some((x) => Math.abs(u._to - x) < 1) ? 'refill' : 'switch'
      return {from: iso(u._from), to: iso(u._to), hours: r1((u._to - u._from) / H), pointsUsed: r1(u.pointsUsed), leftAtStart: r1(u.leftAtStart), leftAtEnd: r1(u.leftAtEnd), endsBy, ...(flags ? {limitReset: u.limitReset} : {})}
    })
    const states = a.states.filter(([, f, to]) => to - f >= 1).map(([state, f, to]) => ({state: state as 'in-use' | 'waiting' | 'empty', from: iso(f), to: iso(to)}))
    return {
      order: 0, accountId: a0.id, label: a0.label, inUseNow: inUseId !== null && a0.id === inUseId, usedPercent: a0.used, leftPoints: r1(a0.left), fullPoints: a0.full,
      refillAt: a0.started && a0.reset ? iso(a0.reset) : null, weekNotStarted: !a0.started, weekStartsAt: a.weekStartsAt !== null ? iso(a.weekStartsAt) : null, assumedRefilled: a0.assumedRefilled,
      inUse, refills: a.refills.map((r) => ({at: r.at, unusedPoints: r.unusedPoints, refillsToPoints: r.refillsToPoints, ...(flags ? {afterLimitReset: r.afterLimitReset} : {})})),
      states, firstInUseAt: inUse[0]?.from ?? null, firstEmptyAt: states.find((s) => s.state === 'empty')?.from ?? null
    }
  })
  const far = '9999'
  rows.sort((x, y) => Number(y.inUseNow) - Number(x.inUseNow) || cmpStr(x.firstInUseAt ?? far, y.firstInUseAt ?? far) || cmpStr(x.refillAt ?? far, y.refillAt ?? far) || cmpStr(x.accountId, y.accountId))
  rows.forEach((r, i) => { r.order = i + 1 })
  return rows
}
const cmpStr = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0)

/** The highest constant pace with no out interval in the 7 days, rounded down to 0.1 (rev 3 §5.4). Does not depend on the measured pace. */
export function noOutBelow(accts: readonly FAccount[], now: number, withResets: boolean, inUseId: string | null = null): number {
  let lo = 0, hi = 100000
  for (let i = 0; i < 60; i++) { const m = (lo + hi) / 2; if (simulate(accts, now, m, withResets, undefined, inUseId).out.length) hi = m; else lo = m }
  return Math.floor(lo * 10) / 10
}

export interface Interval { from: string; to: string; hours: number }
export const intervalsOf = (g: readonly [number, number][]): Interval[] => g.map(([a, b]) => ({from: iso(a), to: iso(b), hours: r1((b - a) / H)}))
export function intersect(g1: readonly [number, number][], g2: readonly [number, number][]): [number, number][] {
  const res: [number, number][] = []
  for (const [a0, a1] of g1) for (const [b0, b1] of g2) { const s = Math.max(a0, b0), e = Math.min(a1, b1); if (e - s >= MIN_INTERVAL_S) res.push([s, e]) }
  return res.sort((x, y) => x[0] - y[0])
}

export interface ForecastAccountJson {
  accountId: string; label: string; plan: string; multiplier: number; usedPercent: number; leftPoints: number; fullPoints: number
  refillAt: string | null; weekNotStarted: boolean; assumedRefilled: boolean; readingAgeSec: number
  weeklyLimitResetExpiresAt: string[]; otherResets: number
}
export const accountsJson = (accts: readonly FAccount[], now: number): ForecastAccountJson[] => accts.map((a) => ({
  accountId: a.id, label: a.label, plan: a.plan, multiplier: a.mult, usedPercent: a.used, leftPoints: r1(a.left), fullPoints: a.full,
  refillAt: a.started && a.reset ? iso(a.reset) : null, weekNotStarted: !a.started, assumedRefilled: a.assumedRefilled, readingAgeSec: Math.round(now - a.fetched),
  weeklyLimitResetExpiresAt: a.weekly.map(iso), otherResets: a.other
}))

export interface ForecastAt {
  rate: number
  /** Positive = hours out in 7 days; negative = extra work hours that fit below the no-out pace. Null at zero pace. */
  outMinusSpareHours: number | null
  /** CARD order (in-use first when an account is in use). The page's week view; the MCP tool removes `weekView` and `popupOnly` before output (rev 4 §4). */
  weekView?: {order: 'in-use-first' | 'soonest-refill-first'; limitResets: 'not-applied'; assumptionText: string; rows: WeekRow[]}
  /** CARD order: out, spare, renews unused. */
  withoutResets: {out: Interval[]; outHours: number; renewsUnused: Unused[]; renewsUnusedTotal: number; renewsUnusedCoversUntil: string; renewsUnusedCapped: boolean}
  withResets: {out: Interval[]; outHours: number; resetsUsed: number}
  /** PLAN order = least waste, whoever is in use. ONLY the Suggested plan popup reads this block (stripped from the MCP reply). */
  popupOnly?: {
    order: 'least-waste'
    useNow: {accountId: string; label: string; until: string; points: number} | null
    /** The plan's own out and rows, with no limit resets: they decide whether the plan needs limit resets and list its steps. */
    out: Interval[]
    weekView: WeekRow[]
    withResets: {out: Interval[]; outHours: number}
    limitResetsApplied: SimResult['applied']
    weekViewWithResets: WeekRow[] | null
    renewsUnusedWithResets: Unused[]
    limitResetPointsLeft: Unused[]
  }
}

/** Least-waste wording (no account in use: unchanged since W2.150). */
export const ASSUMPTION = "Forecast, not a plan. Assumes the pace stays at {rate} pts/h and accounts are used soonest-refill-first. Another order moves these bars and can only bring 'out' earlier. Limit resets and your notes are not applied."
/** In-use-first wording (W2.163). Another order is not necessarily earlier: least waste can be later, so the "only earlier" claim is dropped. */
export const ASSUMPTION_IN_USE = "Forecast, not a plan. Assumes the pace stays at {rate} pts/h and the account in use is drained first, then soonest-refill-first. Another order moves these bars; the Suggested plan shows the least-waste order. Limit resets and your notes are not applied."

/** `inUseId`: the account in use on this computer that the CARD drains first (null = none, or not in the forecast: plain least waste). */
export function forecastAt(accts: readonly FAccount[], now: number, rate: number, inUseId: string | null = null, noOutPace = noOutBelow(accts, now, false, inUseId)): ForecastAt {
  const inUse = inUseId !== null && accts.some((a) => a.id === inUseId) ? inUseId : null
  // CARD order: in use first.
  const wo = simulate(accts, now, rate, false, undefined, inUse), wi = simulate(accts, now, rate, true, undefined, inUse)
  const rows = weekRows(wo, accts, false, inUse)
  // PLAN order: least waste. With no account in use it IS the card order, so the simulations are shared.
  const po = inUse === null ? wo : simulate(accts, now, rate, false), pi = inUse === null ? wi : simulate(accts, now, rate, true)
  const planRows = inUse === null ? rows : weekRows(po, accts)
  const first = planRows.find((r) => r.inUse.length && Date.parse(r.inUse[0].from) / 1000 - now < 1)
  // Keep the existing duration calculation precise so a real short interval cannot become JSON -0.
  const total = (g: [number, number][]): number => g.reduce((s, [a, b]) => s + (b - a), 0) / H
  const waste = renewalWaste(accts, now, rate, inUse)
  // noOutPace is rounded down to 0.1; clamp its sub-step gap rather than inventing an out at a safe pace.
  const headroom = rate > 0 ? Math.max(0, (noOutPace - rate) * (WEEK / H) / rate) : 0
  return {
    rate,
    outMinusSpareHours: rate > 0 ? (wo.out.length ? total(wo.out) : headroom === 0 ? 0 : -headroom) : null,
    weekView: {order: inUse === null ? 'soonest-refill-first' : 'in-use-first', limitResets: 'not-applied', assumptionText: (inUse === null ? ASSUMPTION : ASSUMPTION_IN_USE).replace('{rate}', rate.toFixed(1)), rows},
    withoutResets: {out: intervalsOf(wo.out), outHours: total(wo.out), renewsUnused: waste.unused, renewsUnusedTotal: waste.points, renewsUnusedCoversUntil: waste.coversUntil, renewsUnusedCapped: waste.capped},
    withResets: {out: intervalsOf(wi.out), outHours: total(wi.out), resetsUsed: wi.applied.length},
    popupOnly: {
      order: 'least-waste',
      useNow: first ? {accountId: first.accountId, label: first.label, until: first.inUse[0].to, points: first.inUse[0].pointsUsed} : null,
      out: intervalsOf(po.out), weekView: planRows, withResets: {out: intervalsOf(pi.out), outHours: total(pi.out)},
      limitResetsApplied: pi.applied, weekViewWithResets: pi.applied.length ? weekRows(pi, accts, true) : null,
      renewsUnusedWithResets: pi.unused, limitResetPointsLeft: pi.resetLeft
    }
  }
}
