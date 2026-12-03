// Consumption speed and projection, computed from the history rows only (no site fetch). PURE.
//
// Valid adjacent observations form intervals. Any negative correction, changed reset metadata, changed duration or gap
// longer than 15 minutes leaves that interval unobserved. Rates divide by observed time (at least half the horizon),
// with at least three samples. Older rows without reset metadata can only detect resets through counter decreases.

import type { HistoryRow } from '../store/history.js'
import type { UsageWindow } from './snapshot.js'

export const MAX_GAP_MS = 15 * 60 * 1000
export const MIN_ROWS = 3
export const MIN_COVER = 0.5
export const PACE_HOURS = [1, 6, 12, 24] as const
export type PaceHorizon = '1h' | '6h' | '12h' | '24h'
export const HORIZONS: readonly PaceHorizon[] = ['1h', '6h', '12h', '24h']
const HORIZON_HOURS: Record<PaceHorizon, number> = { '1h': 1, '6h': 6, '12h': 12, '24h': 24 }

const HOUR_MS = 3600 * 1000
/** Two times closer than this count as "at the reset". */
const AT_RESET_MS = 60 * 1000

/** What a rate means for the limit: when 100% would be reached "if this pace continued without a reset". */
export interface PaceEta {
  /** eta: a finish time; flat: the rate is 0 (no increase); none: not enough data for this rate; reached: usage is already 100% or more. */
  state: 'eta' | 'flat' | 'none' | 'reached'
  /** ISO time of 100% (sample time + (100 - used) / rate); only for state "eta". Not rounded: the client rounds it for display. */
  at: string | null
  /** The finish compared with the window's reset (unrounded); null when there is no finish or no reset time. */
  relation: 'before' | 'after' | 'at' | null
}

/** One of the two forecasts the page shows side by side. */
export interface Forecast {
  /** The pace it uses: the recent one is always 1 h; the longer one is 24 h, or 12 h when there is not enough history for 24 h. */
  horizon: PaceHorizon
  /** true = a shorter horizon than the one asked for (the longer forecast on 12 h): the client labels it. */
  fallback: boolean
  /** Points per hour at that horizon (3 decimals). */
  rate: number
  /** When 100% would be reached at that rate, and how that compares with the reset. */
  eta: PaceEta
  /** Hours until 100% at that rate (1 decimal); null when the rate is 0 or usage is already 100%. */
  hoursToFull: number | null
}

export interface WindowPace {
  /** Points per hour over the last 1 h / 6 h / 12 h / 24 h (3 decimals); null = not enough data. */
  r1h: number | null
  r6h: number | null
  r12h: number | null
  r24h: number | null
  /** One forecast per rate (the details view lists all four). */
  eta: Record<PaceHorizon, PaceEta>
  /** The recent forecast: the 1 h pace. null = the 1 h rate has not enough data. */
  recent: Forecast | null
  /** The longer forecast: the 24 h pace, else the 12 h pace (labelled as a fallback). null = neither has enough data, or the window is a session (5 h: a day-long pace says nothing about it). */
  longer: Forecast | null
}

const round1 = (n: number): number => Math.round(n * 10) / 10
/** A rate for people: one decimal ("8.8"), "<0.1" for a tiny positive rate, "0.0" for none. The JSON keeps the full precision. */
export const rateText = (n: number): string => (n > 0 && n < 0.05 ? '<0.1' : (Math.round(n * 10) / 10).toFixed(1))
const round3 = (n: number): number => Math.round(n * 1000) / 1000

/** The history key of every window in order, as buildHistoryRow names them (null = the window has no usage value). */
export function historyKeys(windows: readonly Pick<UsageWindow, 'kind' | 'usedPercent'>[]): Array<string | null> {
  const seen = new Set<string>()
  return windows.map((win) => {
    if (win.usedPercent === null) return null
    let key: string = win.kind
    for (let i = 2; seen.has(key); i++) key = `${win.kind}-${i}`
    seen.add(key)
    return key
  })
}

export interface ConsumptionInterval { from: number; to: number; rate: number }
/** Trusted adjacent samples only; reset/correction gaps are unobserved, never reconstructed. */
export function consumptionIntervals(rows: readonly HistoryRow[], key: string, hours: number, now: Date): { points: number; intervals: ConsumptionInterval[] } {
  const end=now.getTime(),start=end-hours*HOUR_MS
  const unique=new Map<number,HistoryRow>()
  for(const row of rows) {
    const t=Date.parse(row.t)
    if(Number.isFinite(t)&&t<=end)unique.set(t,row)
  }
  const valid=(r:HistoryRow)=>typeof r.w?.[key]==='number'&&Number.isFinite(r.w[key])&&r.w[key]>=0&&['ok','high','limit-hit'].includes(r.st)
  const ordered=[...unique].sort((a,b)=>a[0]-b[0]);const intervals:ConsumptionInterval[]=[]
  for(let i=1;i<ordered.length;i++) {
    const [t,row]=ordered[i],[prev,old]=ordered[i-1]
    if(!valid(row)||!valid(old)||t<=start||t-prev>MAX_GAP_MS||row.w[key]<old.w[key])continue
    const reset=row.r?.[key],oldReset=old.r?.[key]
    if((reset===undefined)!==(oldReset===undefined))continue
    if(reset!==undefined&&oldReset!==undefined&&reset!==oldReset&&(reset===null||oldReset===null||!Number.isFinite(Date.parse(reset))||!Number.isFinite(Date.parse(oldReset))||Math.abs(Date.parse(reset)-Date.parse(oldReset))>60000))continue
    const duration=row.d?.[key],oldDuration=old.d?.[key]
    if(duration!==oldDuration)continue
    const from=Math.max(start,prev),to=Math.min(end,t)
    if(to>from)intervals.push({from,to,rate:(row.w[key]-old.w[key])/((t-prev)/HOUR_MS)})
  }
  return {points:ordered.filter(([t,r])=>t>=start&&valid(r)).length,intervals}
}

/**
 * Points used in the window, for the provider total (W2.100): the sum of the increases between consecutive readings that are both
 * inside the last `hours` hours. A drop (a weekly reset) counts 0, and so does a step over a changed reset time or window length
 * (a reset with no drop); the increases after it still count. Gaps between readings do not matter: points are points.
 * `readings` = valid readings inside the window (0 = this account has nothing to say about the window). PURE.
 */
export function pointsUsedIn(rows: readonly HistoryRow[], key: string, hours: number, now: Date): { readings: number; points: number } {
  const end = now.getTime(), start = end - hours * HOUR_MS
  const unique = new Map<number, HistoryRow>()
  for (const row of rows) {
    const t = Date.parse(row.t)
    if (Number.isFinite(t) && t >= start && t <= end) unique.set(t, row)
  }
  const valid = (r: HistoryRow): boolean => typeof r.w?.[key] === 'number' && Number.isFinite(r.w[key]) && r.w[key] >= 0 && ['ok', 'high', 'limit-hit'].includes(r.st)
  const ordered = [...unique].filter(([, r]) => valid(r)).sort((a, b) => a[0] - b[0]).map(([, r]) => r)
  let points = 0
  for (let i = 1; i < ordered.length; i++) {
    const row = ordered[i], old = ordered[i - 1]
    const gain = row.w[key] - old.w[key]
    if (gain <= 0) continue // a drop is a reset: 0, and the next increase counts again
    const reset = row.r?.[key], oldReset = old.r?.[key]
    if ((reset === undefined) !== (oldReset === undefined)) continue
    if (reset !== undefined && oldReset !== undefined && reset !== oldReset) {
      const a = reset === null ? NaN : Date.parse(reset), b = oldReset === null ? NaN : Date.parse(oldReset)
      if (!Number.isFinite(a) || !Number.isFinite(b) || Math.abs(a - b) > 60000) continue
    }
    if (row.d?.[key] !== old.d?.[key]) continue
    points += gain
  }
  return { readings: ordered.length, points }
}

export function rateOver(rows: readonly HistoryRow[], key: string, hours: number, now: Date): number | null {
  const raw=rawRateOver(rows,key,hours,now);return raw===null?null:round3(raw)
}
export function rawRateOver(rows: readonly HistoryRow[], key: string, hours: number, now: Date): number | null {
  const data=consumptionIntervals(rows,key,hours,now)
  const covered=data.intervals.reduce((sum,i)=>sum+i.to-i.from,0)
  return data.points<MIN_ROWS||covered<MIN_COVER*hours*HOUR_MS?null:data.intervals.reduce((sum,i)=>sum+i.rate*(i.to-i.from),0)/covered
}

export function etaOf(rate: number | null, used: number, anchor: Date, resetsAt: string | null): PaceEta {
  if (used >= 100) return { state: 'reached', at: null, relation: null }
  if (rate === null) return { state: 'none', at: null, relation: null }
  if (rate <= 0) return { state: 'flat', at: null, relation: null }
  const at = anchor.getTime() + ((100 - used) / rate) * HOUR_MS
  if (!Number.isFinite(at) || Math.abs(at) > 8.64e15) return { state: 'none', at: null, relation: null }
  const resetMs = resetsAt === null ? NaN : Date.parse(resetsAt)
  const relation = !Number.isFinite(resetMs) ? null : Math.abs(at - resetMs) < AT_RESET_MS ? 'at' : at < resetMs ? 'before' : 'after'
  return { state: 'eta', at: new Date(at).toISOString(), relation }
}

function forecastOf(horizon: PaceHorizon, fallback: boolean, rate: number, eta: PaceEta, used: number): Forecast {
  return { horizon, fallback, rate: round3(rate), eta, hoursToFull: rate > 0 && used < 100 ? round1(Math.max(0, 100 - used) / rate) : null }
}

/**
 * The pace of one window. `null` for a window that has not started (no reset time on a session) or has no usage value.
 * `used` and `resetsAt` come from the window as it is now; `now` is the time of the sample (the forecasts count from it, so a
 * later page refresh does not move them).
 *
 * Two forecasts, side by side and never blended: the recent one (1 h pace) and the longer one (24 h pace, else 12 h, labelled).
 * A session gets only the recent one.
 */
export function paceOf(rows: readonly HistoryRow[], key: string, window: Pick<UsageWindow, 'kind' | 'usedPercent' | 'resetsAt'>, now: Date): WindowPace | null {
  if (window.usedPercent === null) return null
  if (window.kind === 'session' && window.resetsAt === null) return null // not started: nothing to project
  const used = window.usedPercent
  const raw = {} as Record<PaceHorizon, number | null>
  const eta = {} as Record<PaceHorizon, PaceEta>
  for (const h of HORIZONS) {
    raw[h] = rawRateOver(rows, key, HORIZON_HOURS[h], now)
    eta[h] = etaOf(raw[h], used, now, window.resetsAt)
  }
  const recent = raw['1h'] === null ? null : forecastOf('1h', false, raw['1h'], eta['1h'], used)
  let longer: Forecast | null = null
  if (window.kind !== 'session') {
    if (raw['24h'] !== null) longer = forecastOf('24h', false, raw['24h'], eta['24h'], used)
    else if (raw['12h'] !== null) longer = forecastOf('12h', true, raw['12h'], eta['12h'], used)
  }
  const rounded = (h: PaceHorizon): number | null => (raw[h] === null ? null : round3(raw[h] as number))
  return { r1h: rounded('1h'), r6h: rounded('6h'), r12h: rounded('12h'), r24h: rounded('24h'), eta, recent, longer }
}

/** The pace of every window of a source, keyed by window index (same order as `windows`); entries are null where there is none. */
export function pacesFor(rows: readonly HistoryRow[], windows: readonly Pick<UsageWindow, 'kind' | 'usedPercent' | 'resetsAt'>[], now: Date): Array<WindowPace | null> {
  const keys = historyKeys(windows)
  return windows.map((w, i) => (keys[i] === null ? null : paceOf(rows, keys[i] as string, w, now)))
}

const hoursText = (h: number): string => (h >= 72 ? `${Math.round((h / 24) * 10) / 10} days` : h >= 10 ? `${Math.round(h)} h` : `${h} h`)
const horizonText = (h: PaceHorizon): string => h.replace('h', ' h')
const when = (iso: string): string => iso.slice(0, 16).replace('T', ' ') + ' UTC'

function forecastText(f: Forecast, label: string, used: number | null): string {
  const at = `${label}: ${horizonText(f.horizon)} pace${f.fallback ? ' (limited history)' : ''} ${rateText(f.rate)} points/h`
  if (f.eta.state === 'reached' || (used !== null && used >= 100)) return `${at}, limit reached`
  if (f.eta.state === 'flat') return `${at}, no increase`
  if (f.eta.state === 'eta' && f.eta.at !== null) {
    let t = `${at}, 100% about ${when(f.eta.at)}${f.hoursToFull !== null ? ` (in about ${hoursText(f.hoursToFull)})` : ''}`
    if (f.eta.relation === 'before') t += ', before the reset'
    else if (f.eta.relation === 'after') t += ', after the reset (it resets first)'
    else if (f.eta.relation === 'at') t += ', at the reset (timing is close)'
    return t
  }
  return at
}

/** One plain sentence for the tools: the four rates and the two forecasts (recent and longer); null when there is no pace. */
export function paceText(p: WindowPace | null | undefined, usedPercent: number | null = null): string | null {
  if (!p) return null
  const rates = [p.r1h, p.r6h, p.r12h, p.r24h]
  if (rates.every((r) => r === null)) return 'pace: building pace history (not enough data yet)'
  const shown = rates.map((r) => (r === null ? 'n/a' : rateText(r))).join(', ')
  const parts = [`pace ${shown} points/h over 1 h, 6 h, 12 h, 24 h`]
  parts.push(p.recent ? forecastText(p.recent, 'recent', usedPercent) : 'recent: not enough data')
  if (p.longer) parts.push(forecastText(p.longer, 'longer', usedPercent))
  return parts.join('; ')
}
