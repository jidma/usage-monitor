// Claude and Codex both out at the same time (W2.150 spec rev 4 §2). PURE, from the providers' forecasts (the same JSON the page renders).
import type {PaceHorizon} from './pace.js'
import {HORIZONS} from './pace.js'
import type {ProviderPace} from './providerPace.js'
import {intersect, intervalsOf} from './forecast.js'
import type {Interval} from './forecast.js'

export type Pair = {state: 'unknown'; missing: ('claude' | 'codex')[]} | {state: 'known'; withoutResets: Interval[]; withResets: Interval[]}
export interface BothOut {
  reservesApplied: false
  default: {claude: PaceHorizon | null; codex: PaceHorizon | null}
  /** = byPair[default.claude][default.codex]; unknown when either has no default tab. */
  current: Pair
  /** Rows: the Claude tab; columns: the Codex tab. The page looks up the two tabs selected now. */
  byPair: Record<PaceHorizon, Record<PaceHorizon, Pair>>
  /** Necessary, not sufficient: a sustained pace on both at once. "At least" for the with-resets figures. */
  needsAtLeast: {claude: {withoutResets: number; withResets: number}; codex: {withoutResets: number; withResets: number}}
}
const secs = (g: readonly Interval[]): [number, number][] => g.map((i) => [Date.parse(i.from) / 1000, Date.parse(i.to) / 1000])

function pair(c: ProviderPace, x: ProviderPace, hc: PaceHorizon | null | undefined, hx: PaceHorizon | null | undefined): Pair {
  const fc = hc ? c.forecast?.byHorizon[hc] : null, fx = hx ? x.forecast?.byHorizon[hx] : null
  if (!fc || !fx) return {state: 'unknown', missing: [...(fc ? [] : ['claude' as const]), ...(fx ? [] : ['codex' as const])]}
  return {state: 'known', withoutResets: intervalsOf(intersect(secs(fc.withoutResets.out), secs(fx.withoutResets.out))), withResets: intervalsOf(intersect(secs(fc.withResets.out), secs(fx.withResets.out)))}
}

/** null when either provider has no forecast block (an older state). */
export function bothOutOf(claude: ProviderPace, codex: ProviderPace): BothOut | null {
  if (!claude.forecast || !codex.forecast) return null
  const byPair = Object.fromEntries(HORIZONS.map((hc) => [hc, Object.fromEntries(HORIZONS.map((hx) => [hx, pair(claude, codex, hc, hx)]))])) as BothOut['byPair']
  const d = {claude: claude.defaultHorizon ?? null, codex: codex.defaultHorizon ?? null}
  return {reservesApplied: false, default: d, current: d.claude && d.codex ? byPair[d.claude][d.codex] : {state: 'unknown', missing: [...(d.claude ? [] : ['claude' as const]), ...(d.codex ? [] : ['codex' as const])]},
    byPair, needsAtLeast: {claude: claude.forecast.noOutBelow, codex: codex.forecast.noOutBelow}}
}
