// The provider pace over the last 7 days as a series (W2.164): one point per hour, each point = the provider's pace over the 6 h that end
// there. PURE: history rows in, a series out. Every point is the SAME figure the "6 h" pace tab would have shown at that moment (rules S1-S5
// in paceRules.ts, via providerPaceOver), so account switches, resets, limit resets and reading gaps behave exactly as they do there. The page
// draws it and computes nothing.
//
// A point whose 6 h window has no usable readings has `rate: null` (grade 'none'): the page BREAKS the line there, it never interpolates.
// Points graded 'low' (too few 1% steps, partly covered) keep their figure and the page draws them fainter.
import type {HistoryRow} from '../store/history.js'
import {MAX_STEP_S, classifyStep, providerPaceOver, readingsOf} from './paceRules.js'
import type {PaceAccount, PaceGrade} from './paceRules.js'

const H = 3600
export const SERIES_DAYS = 7
export const SERIES_WINDOW_H = 6
export const SERIES_STEP_H = 1
/** History rows needed: the 7 days, the 6 h window of the first point, and one hour of slack. */
export const SERIES_ROWS_H = SERIES_DAYS * 24 + SERIES_WINDOW_H + 1

export interface PacePoint { t: string; rate: number | null; grade: PaceGrade }
export interface PaceMarker { t: string; kind: 'refill' | 'limit-reset'; accountId: string; label: string }
/** The provider's pace over one UTC day (the 24 h window ending at the next midnight; today: since midnight), for the agents' full reply. */
export interface PaceDay { day: string; hours: number; rate: number | null; grade: PaceGrade }
export interface PaceHistory {
  asOf: string
  from: string
  to: string
  stepHours: number
  windowHours: number
  /** ISO times (like the rest of the page object), oldest first; hourly, and a last point at `to`. */
  points: PacePoint[]
  markers: PaceMarker[]
  byDay: PaceDay[]
}

interface Timed { t: number; row: HistoryRow }
/** Rows with t in [lo, hi] (epoch s) from a time-sorted array. */
function slice(sorted: readonly Timed[], lo: number, hi: number): HistoryRow[] {
  let a = 0, b = sorted.length
  while (a < b) { const m = (a + b) >> 1; if (sorted[m].t < lo) a = m + 1; else b = m }
  const out: HistoryRow[] = []
  for (let i = a; i < sorted.length && sorted[i].t <= hi; i++) out.push(sorted[i].row)
  return out
}

export function paceHistoryOver(rows: readonly HistoryRow[], accts: readonly PaceAccount[], now: number, missingMultiplier: boolean): PaceHistory {
  const sorted: Timed[] = rows.map((row) => ({t: Date.parse(row.t) / 1000, row})).filter((x) => Number.isFinite(x.t)).sort((x, y) => x.t - y.t)
  // A step across the start of a window only counts when it is at most MAX_STEP_S long, so rows from a little before the start are enough.
  const slack = MAX_STEP_S + 60
  const at = (t: number, hours: number): ReturnType<typeof providerPaceOver> => providerPaceOver(slice(sorted, t - hours * H - slack, t), accts, null, hours, t, missingMultiplier)
  const from = now - SERIES_DAYS * 24 * H
  const top = Math.floor(now / H) * H
  const grid: number[] = []
  for (let t = top; t >= from; t -= SERIES_STEP_H * H) grid.push(t)
  grid.reverse()
  if (now > top + 1) grid.push(now)
  const points: PacePoint[] = grid.map((t) => { const q = at(t, SERIES_WINDOW_H); return {t: new Date(Math.floor(t) * 1000).toISOString(), rate: q.grade === 'none' ? null : q.rate, grade: q.grade} })

  const markers: PaceMarker[] = []
  for (const a of accts) {
    const rd = readingsOf(rows, a, now)
    for (let i = 1; i < rd.length; i++) {
      if (rd[i].t <= from) continue
      const {kind} = classifyStep(rd[i - 1].row, rd[i].row, a.key)
      const drop = rd[i - 1].row.w[a.key] - rd[i].row.w[a.key]
      // A Codex week that has not started slides its reported reset with every reading at 0%: that is no refill. A real refill drops the used percent.
      if (kind === 'reset' && drop >= 1) markers.push({t: new Date(Math.floor(rd[i].t) * 1000).toISOString(), kind: 'refill', accountId: a.id, label: a.label})
      else if (kind === 'limit-reset') markers.push({t: new Date(Math.floor(rd[i].t) * 1000).toISOString(), kind: 'limit-reset', accountId: a.id, label: a.label})
    }
  }
  markers.sort((x, y) => (x.t < y.t ? -1 : x.t > y.t ? 1 : 0) || (x.accountId < y.accountId ? -1 : x.accountId > y.accountId ? 1 : 0))

  const byDay: PaceDay[] = []
  const today = Math.floor(now / (24 * H)) * 24 * H
  for (let d = today - (SERIES_DAYS - 1) * 24 * H; d <= today; d += 24 * H) {
    const end = d === today ? now : d + 24 * H, hours = (end - d) / H
    const day = new Date(d * 1000).toISOString().slice(0, 10)
    if (hours < 1) { byDay.push({day, hours: Math.round(hours * 10) / 10, rate: null, grade: 'none'}); continue }
    const q = at(end, hours)
    byDay.push({day, hours: Math.round(hours * 10) / 10, rate: q.grade === 'none' ? null : q.rate, grade: q.grade})
  }
  return {asOf: new Date(now * 1000).toISOString(), from: new Date(from * 1000).toISOString(), to: new Date(now * 1000).toISOString(), stepHours: SERIES_STEP_H, windowHours: SERIES_WINDOW_H, points, markers, byDay}
}
