// The text agents get (W2.150 spec rev 4 §4). Situation, pace and forecast only: NO recommendation (no "use now", no sequence, no
// switch advice, no week view, no limit-reset target). Account notes are shown elsewhere, verbatim, and never read here.
import type {PaceHorizon} from './pace.js'
import {HORIZONS} from './pace.js'
import type {BothOut} from './bothOut.js'
import type {Interval} from './forecast.js'
import type {ProviderPace} from './providerPace.js'
import type {SourceKind} from './snapshot.js'
import {roundTo} from './paceRules.js'

const RESERVES_CAVEAT = '(counts all points as spendable; reserves in account notes are not subtracted)'

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'], MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const p2 = (n: number): string => String(n).padStart(2, '0')
/** "Fri 27 Nov 23:40", UTC, rounded to the minute (the reference model's fmt). */
export function fmtUtc(iso: string): string {
  const d = new Date(Date.parse(iso) + 30_000)
  return `${DAYS[d.getUTCDay()]} ${p2(d.getUTCDate())} ${MONTHS[d.getUTCMonth()]} ${p2(d.getUTCHours())}:${p2(d.getUTCMinutes())}`
}
const when = (iso: string): string => fmtUtc(iso) + ' UTC'
const P0 = (x: number): string => Math.floor(roundTo(x, 1) + 0.5).toLocaleString('en-US')
const f1 = (n: number): string => n.toFixed(1)
const hLabel = (h: PaceHorizon): string => h.replace('h', ' h')
export const intervalsText = (g: readonly Interval[]): string => g.length ? g.map((i) => `${when(i.from)} -> ${when(i.to)} (${f1(i.hours)} h)`).join(', ') : 'none'

function otherPace(h: PaceHorizon, p: ProviderPace): string {
  const q = p.paceQuality![h], lab = hLabel(h) + ' '
  if (q.grade === 'ok') return lab + f1(q.rate!)
  if (q.grade === 'low') return lab + `about ${f1(q.rate!)} (unreliable, ${f1(q.range![0])}-${f1(q.range![1])}: ${q.why})`
  if (q.grade === 'idle') return lab + 'no use seen'
  return lab + `unknown (${q.why})`
}

/** One provider's forecast line. */
export function forecastText(kind: SourceKind, p: ProviderPace): string {
  const name = kind === 'claude' ? 'Claude' : 'Codex', f = p.forecast
  if (!f || !p.paceQuality || f.leftNow.accounts === 0) return `${name} forecast unavailable: no account has a fresh reading and a known plan.`
  const hd = p.defaultHorizon ?? null
  const other = HORIZONS.filter((h) => h !== hd).map((h) => otherPace(h, p)).join('; ')
  const left = `Left now ${P0(f.leftNow.points)} of ${P0(f.leftNow.fullPoints)} pts on ${f.leftNow.accounts} accounts.`
  const wk = [...new Set(f.accounts.flatMap((a) => a.weeklyLimitResetExpiresAt).sort().map(fmtUtc))].join(', ')
  const resets = `Weekly limit resets: ${f.limitResets.weekly}, expire ${wk || '-'} UTC; ${f.limitResets.otherCount} other resets add no weekly points.`
  const nob = f.noOutBelow
  const fc = hd ? f.byHorizon[hd] : null
  const leftOut = f.leftOut.length ? ` Left out of the forecast: ${f.leftOut.map((l) => `${l.label} (${l.reason})`).join(', ')}; out times can only be later than shown.` : ''
  if (!hd || !fc) return `${name} forecast: no reliable pace (${other}), so no out times and no week forecast. ${left} No out forecast below ${f1(nob.withoutResets)} pts/h (at least ${f1(nob.withResets)} with weekly limit resets). ${resets}${leftOut}`
  const q = p.paceQuality[hd]
  const pace = q.grade === 'ok' ? `pace ${f1(q.rate!)} pts/h over the last ${hLabel(hd)} (reading precision +-${roundTo((q.uncertainty ?? 0) * 100, 0)}%)` : `no use seen in the last ${hLabel(hd)}`
  const wo = fc.withoutResets, wi = fc.withResets
  const ff = p.fastestHorizon && p.fastestHorizon !== hd ? f.byHorizon[p.fastestHorizon] : null
  const fast = ff && ff.withoutResets.out.length && !wo.out.length
    ? ` At the ${hLabel(p.fastestHorizon!)} pace (${f1(ff.rate)} pts/h): out ${intervalsText(ff.withoutResets.out)} without limit resets; with them: ${intervalsText(ff.withResets.out)} (${ff.withResets.resetsUsed} used).` : ''
  const ru = wo.renewsUnused.length ? `at least ${P0(wo.renewsUnusedTotal)} pts (${wo.renewsUnused.map((u) => `${u.label} ${P0(u.points)} at ${when(u.at)}`).join(', ')})` : 'nothing'
  const magnitude = fc.outMinusSpareHours !== null && Math.abs(fc.outMinusSpareHours) < 0.1 && fc.outMinusSpareHours !== 0 ? '<0.1' : f1(Math.abs(fc.outMinusSpareHours ?? 0))
  const signed = fc.outMinusSpareHours === null ? '' : ` At this pace: ${magnitude} h ${wo.out.length ? 'out' : 'spare headroom in 7 days'}.`
  return `${name} forecast: ${pace}; ${other}. ${left} Out (every account at 100%) ${RESERVES_CAVEAT}, next 7 days: ${intervalsText(wo.out)} without weekly limit resets; ${intervalsText(wi.out)} with them (${wi.resetsUsed} used).${signed}${fast} `
    + `No out forecast below ${f1(nob.withoutResets)} pts/h (at least ${f1(nob.withResets)} with weekly limit resets). Renews unused at this pace through ${when(wo.renewsUnusedCoversUntil)} UTC${wo.renewsUnusedCapped ? ' (14-day cap)' : ''}: ${ru}. ${resets}${leftOut} `
    + `Forecast assumptions: the pace stays as measured; out times assume ${f.inUseFirst ? 'the account in use is drained first, then soonest-refill-first' : 'accounts are used soonest-refill-first'}; nobody's own use is predicted.`
}

/** The both-out line. */
export function bothOutText(b: BothOut, claude: ProviderPace, codex: ProviderPace): string {
  const n = b.needsAtLeast
  let bt: string
  const cur = b.current
  if (cur.state === 'unknown') bt = 'unknown: no reliable pace for ' + (cur.missing.length ? cur.missing.join(', ') : 'one provider')
  else {
    const hc = b.default.claude!, hx = b.default.codex!
    bt = `${intervalsText(cur.withoutResets)} without weekly limit resets; ${intervalsText(cur.withResets)} with them (Claude at ${f1(claude.forecast!.byHorizon[hc]!.rate)} pts/h over the last ${hLabel(hc)}, Codex at ${f1(codex.forecast!.byHorizon[hx]!.rate)} pts/h over the last ${hLabel(hx)})`
  }
  return `Both out forecast (Claude and Codex at the same time, next 7 days) ${RESERVES_CAVEAT}: ${bt}. Both out would need Claude above ${f1(n.claude.withoutResets)} pts/h and Codex above ${f1(n.codex.withoutResets)} pts/h `
    + `sustained at the same time (at least ${f1(n.claude.withResets)} and ${f1(n.codex.withResets)} with weekly limit resets).`
}

/** Same current-account fact as the card, using the monitor's default tab (24 h when none is reliable). */
export function currentAccountEmptyText(kind: SourceKind, p: ProviderPace): string | null {
  const h = p.defaultHorizon ?? '24h', e = p.currentAccountEmpty?.[h]
  return e ? `${kind === 'claude' ? 'Claude' : 'Codex'}: ${e.text} (${e.label ?? 'account unknown'}; ${hLabel(h)} provider pace${e.at ? '; empty projection ' + when(e.at) : ''}${e.state === 'eta' || e.state === 'refills-first' ? '; if use stays here' : ''}).` : null
}
