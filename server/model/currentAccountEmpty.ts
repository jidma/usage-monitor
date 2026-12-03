import type {PaceHorizon} from './pace.js'
import type {PaceQuality} from './paceRules.js'

/** A single-account projection at the selected provider pace, without switching accounts or applying limit resets/notes. */
export interface CurrentAccountEmpty {
  state: 'eta' | 'empty' | 'idle' | 'unreliable' | 'unavailable' | 'refills-first'
  accountId: string | null
  label: string | null
  horizon: PaceHorizon
  rate: number | null
  pointsLeft: number | null
  hoursToEmpty: number | null
  /** Hypothetical empty time without a weekly refill, including refills-first. */
  at: string | null
  resetsAt: string | null
  text: string
  tooltip: string
}
interface Current {accountId: string; label: string; pointsLeft: number; resetsAt: string | null}
const duration = (h: number): string => h < 1 ? `${Math.max(1, Math.round(h * 60))} min` : `${Number(h.toFixed(1))} h`
const points = (n: number): string => Number(n.toFixed(1)).toLocaleString('en-US')

export function currentAccountEmpty(current: Current | null, q: PaceQuality, horizon: PaceHorizon, now: Date): CurrentAccountEmpty {
  const tooltip = 'All use stays here at this provider pace, no note reserves or limit resets.'
  const base: CurrentAccountEmpty = {state: 'unavailable', accountId: current?.accountId ?? null, label: current?.label ?? null,
    horizon, rate: q.rate, pointsLeft: current?.pointsLeft ?? null, hoursToEmpty: null, at: null, resetsAt: current?.resetsAt ?? null,
    text: 'Current account empty time unavailable - no fresh matched account', tooltip}
  if (!current) return base
  const left = `${points(current.pointsLeft)} pts left`
  if (current.pointsLeft <= 0) return {...base, state: 'empty', hoursToEmpty: 0, at: now.toISOString(), text: 'Current account already empty - 0 pts left'}
  if (q.grade === 'low') return {...base, state: 'unreliable', text: `Current account empty time unknown - pace unreliable - ${left}`}
  if (q.grade === 'none' || q.rate === null || !Number.isFinite(q.rate) || q.rate < 0) return {...base, text: `Current account empty time unknown - pace unavailable - ${left}`}
  if (q.grade === 'idle' || q.rate === 0) return {...base, state: 'idle', text: `Current account empty time unknown - no use seen - ${left}`}
  const hours = current.pointsLeft / q.rate, at = +now + hours * 3600000
  if (!Number.isFinite(at) || Math.abs(at) > 8.64e15) return {...base, text: `Current account empty time unknown - ${left}`}
  const reset = current.resetsAt === null ? NaN : Date.parse(current.resetsAt)
  if (Number.isFinite(reset) && reset <= at) return {...base, state: 'refills-first', hoursToEmpty: hours, at: new Date(at).toISOString(), text: `Current account refills before empty - ${left}`}
  return {...base, state: 'eta', hoursToEmpty: hours, at: new Date(at).toISOString(), text: `Current account empty in about ${duration(hours)} - ${left}`,
    tooltip: Number.isFinite(reset) ? tooltip : 'All use stays here at this pace, no reserves or limit resets, refill unknown.'}
}
