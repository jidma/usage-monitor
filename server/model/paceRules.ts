// The provider pace, rules S1-S5 (W2.150 spec rev 3 §3). PURE: history rows in, numbers out. Port of planner-prototype.py.
// Pace of a provider = base-plan points per hour used across ALL its accounts in the lookback window, over the time the readings
// really cover. A pace is only a figure when it is measured well enough; otherwise its grade says why not.
import type {HistoryRow} from '../store/history.js'

export const SECOND = 1000
export const MAX_STEP_S = 15 * 60       // a step between two readings longer than this is a "gap step"
export const COVER_KNOWN = 0.5          // an account needs this share of the window covered to have a rate at all
export const COVER_OK = 0.8             // ... and this share for the provider pace to be "ok"
export const MAX_UNCERTAINTY = 0.2      // one 1% step per account that moved, divided by the points seen
export const SAME_RESET_S = 60
const EPS = 1e-6
const VALID = ['ok', 'high', 'limit-hit']
const H = 3600

export type PaceGrade = 'ok' | 'low' | 'idle' | 'none'

/** Python-style rounding (half to even), so the numbers equal the reference model's. */
export function roundTo(x: number, digits: number): number {
  const m = 10 ** digits, y = x * m, f = Math.floor(y), d = y - f
  if (Math.abs(d - 0.5) < 1e-9) return (f % 2 === 0 ? f : f + 1) / m
  return Math.round(y) / m
}
export const r1 = (x: number): number => roundTo(x, 1)
export const r3 = (x: number): number => roundTo(x, 3)

/** One account source in a provider's pace: every configured account with a known multiplier, fresh or not. */
export interface PaceAccount { id: string; label: string; kind: 'claude' | 'codex'; mult: number; key: string; windowSeconds: number | null }

interface Reading { t: number; row: HistoryRow }
/** Valid readings of one account source up to now (epoch seconds), oldest first, one per timestamp (the last row wins). */
export function readingsOf(rows: readonly HistoryRow[], a: PaceAccount, now: number): Reading[] {
  const seen = new Map<number, HistoryRow>()
  for (const r of rows) {
    if (r.a !== a.id || r.s !== a.kind || !VALID.includes(r.st)) continue
    const v = r.w?.[a.key]
    if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) continue
    if (r.d && a.key in r.d && r.d[a.key] !== a.windowSeconds) continue // another window length: not this window
    const t = Date.parse(r.t) / SECOND
    if (Number.isFinite(t) && t <= now) seen.set(t, r)
  }
  return [...seen.keys()].sort((x, y) => x - y).map((t) => ({t, row: seen.get(t)!}))
}

export type StepKind = 'gain' | 'reset' | 'limit-reset' | 'correction' | 'unknown'
/** Percent points known to be used between two consecutive readings, and how we know (S1-S5). null = unknown step. */
export function classifyStep(old: HistoryRow, next: HistoryRow, key: string): {g: number | null; kind: StepKind} {
  const vo = old.w[key], vn = next.w[key]
  const roHas = !!old.r && key in old.r, rnHas = !!next.r && key in next.r
  if (roHas !== rnHas) return {g: null, kind: 'unknown'}                              // S1
  if (roHas) {
    const ro = old.r![key], rn = next.r![key]
    if (ro !== rn) {
      if (ro === null || rn === null || ro === undefined || rn === undefined) return {g: null, kind: 'unknown'}
      const a = Date.parse(ro) / SECOND, b = Date.parse(rn) / SECOND
      if (!Number.isFinite(a) || !Number.isFinite(b)) return {g: null, kind: 'unknown'}
      if (b - a > SAME_RESET_S) return {g: vn, kind: 'reset'}                          // S2: the window restarted
      if (a - b > SAME_RESET_S) return {g: null, kind: 'unknown'}                      // S1: moved earlier
    }
  }
  if (vn >= vo) return {g: vn - vo, kind: 'gain'}                                      // S3
  // S4: a limit reset was used when the weekly limit resets available went down (`rw`; older rows only have `rs`, which counts every reset)
  const bothRw = typeof old.rw === 'number' && typeof next.rw === 'number'
  const rso = bothRw ? old.rw : old.rs, rsn = bothRw ? next.rw : next.rs
  if (typeof rso === 'number' && typeof rsn === 'number' && rsn < rso) return {g: vn, kind: 'limit-reset'} // S4
  return {g: 0, kind: 'correction'}                                                    // S5
}

export interface AccountPace { points: number; covered: number; share: number; notes: Record<string, number> }
/** One account's percent points in the window and the time the readings cover (§3.2). */
export function accountPace(rows: readonly HistoryRow[], a: PaceAccount, hours: number, now: number): AccountPace {
  const start = now - hours * H, rd = readingsOf(rows, a, now)
  let pts = 0, cov = 0
  const notes: Record<string, number> = {}
  const bump = (k: string): void => { notes[k] = (notes[k] ?? 0) + 1 }
  for (let i = 1; i < rd.length; i++) {
    const t0 = rd[i - 1].t, t1 = rd[i].t
    if (t1 <= start) continue
    const {g, kind} = classifyStep(rd[i - 1].row, rd[i].row, a.key)
    if (g === null) { bump(kind); continue }
    const length = t1 - t0
    if (length <= MAX_STEP_S) { const part = t1 - Math.max(t0, start); pts += g * part / length; cov += part }
    else if (t0 >= start) { pts += g; cov += length; bump('gap-inside') }
    else { bump('gap-at-start'); continue }
    if (kind !== 'gain') bump(kind)
  }
  return {points: pts, covered: cov, share: cov / (hours * H), notes}
}

export interface PaceQuality {
  hours: number
  rate: number | null
  grade: PaceGrade
  why: string | null
  range: [number, number] | null
  uncertainty: number | null
  pointsSeen: number
  stepPoints: number
  minCoverage: number
  notMeasured: string[]
}

/** The provider's pace and grade over one window (§3.3). `accts` = every configured account of the provider with a known multiplier. */
export function providerPaceOver(rows: readonly HistoryRow[], accts: readonly PaceAccount[], inUseId: string | null, hours: number, now: number, missingMultiplier: boolean): PaceQuality {
  const per = new Map(accts.map((a) => [a.id + ':' + a.kind, accountPace(rows, a, hours, now)]))
  const get = (a: PaceAccount): AccountPace => per.get(a.id + ':' + a.kind)!
  const counted = accts.filter((a) => get(a).share >= COVER_KNOWN)
  const partly = counted.filter((a) => get(a).share < COVER_OK)
  const notMeasured = accts.filter((a) => get(a).share < COVER_KNOWN)
  const lostUse = notMeasured.filter((a) => get(a).points > EPS)
  const inUseCounted = inUseId === null || counted.some((a) => a.id === inUseId)
  const rate = counted.length ? counted.reduce((s, a) => s + a.mult * get(a).points / (get(a).covered / H), 0) : null
  const seen = counted.reduce((s, a) => s + a.mult * get(a).points, 0)
  const step = counted.filter((a) => get(a).points > EPS).reduce((s, a) => s + a.mult, 0)
  const unc = seen > EPS ? step / seen : null
  let grade: PaceGrade, why: string | null = null
  if (missingMultiplier) { grade = 'none'; why = 'a plan multiplier is unknown' }
  else if (!counted.length) { grade = 'none'; why = 'no account has enough readings in this window' }
  else if (!inUseCounted) { grade = 'none'; why = 'the account in use has too few readings in this window' }
  else if (partly.length || lostUse.length) { grade = 'low'; why = 'readings cover too little of the window: ' + [...partly, ...lostUse].map((a) => a.label).join(', ') }
  else if (seen <= EPS) { grade = 'idle'; why = 'no use seen' }
  else if (unc! > MAX_UNCERTAINTY) { grade = 'low'; why = 'too few 1% steps seen' }
  else grade = 'ok'
  const none = rate === null || grade === 'none'
  return {
    hours, rate: none ? null : (r3(rate!) === 0 && rate! > 0 ? rate! : r3(rate!)), grade, why, pointsSeen: r1(seen), stepPoints: step,
    uncertainty: unc === null ? null : r3(unc),
    range: none || unc === null ? null : [r1(rate! * Math.max(0, 1 - unc)), r1(rate! * (1 + unc))],
    minCoverage: r3(counted.length ? Math.min(...counted.map((a) => get(a).share)) : 0),
    notMeasured: notMeasured.map((a) => a.label)
  }
}

export const PACE_WINDOWS: readonly {h: '1h' | '6h' | '12h' | '24h'; hours: number}[] = [{h: '1h', hours: 1}, {h: '6h', hours: 6}, {h: '12h', hours: 12}, {h: '24h', hours: 24}]
