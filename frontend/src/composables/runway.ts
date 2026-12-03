// Formatting and view helpers for the runway section (W2.150). The page renders the monitor's forecast; it never forecasts.
import type {PointsView} from './pointsUnit';
import type {AccountSnapshot, CurrentAccountEmpty, BothOutJson, ForecastAtJson, IntervalJson, PaceHorizon, PaceQuality, ProviderPace, SourceKind, WeekRowJson} from '../stores/usage';

export const TABS: readonly PaceHorizon[] = ['1h', '6h', '12h', '24h'];
export const WEEK_MS = 7 * 24 * 3_600_000;
export const MIN_LABEL_H = 2; // in-use segments shorter than this get no time label and don't decide the row order
const DAY = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const p2 = (n: number): string => String(n).padStart(2, '0');
export const hl = (h: string): string => h.replace('h', ' h');
export const r1 = (x: number): string => Number(x).toFixed(1);
export const hrs = (h: number): string => `${r1(h)} h`;
export const pts = (x: number): string => Math.round(x).toLocaleString('en-US');
const ms = (iso: string): number => Date.parse(iso);

/** One browser-zone date formatter for cards, popups and the week view. */
export function formatDate(iso: string, now: Date, options: {compact?: boolean; relative?: boolean; dateOnly?: boolean} = {}): string {
  const d = new Date(Math.round(ms(iso) / 60000) * 60000);
  const hm = `${p2(d.getHours())}:${p2(d.getMinutes())}`;
  const date = `${d.getDate()} ${d.toLocaleString('en-US', {month: 'short'})}`;
  const day = DAY[d.getDay()];
  let text = options.dateOnly ? date : `${day} ${date} ${hm}`;
  const weekStart = new Date(now); weekStart.setHours(0, 0, 0, 0); weekStart.setDate(weekStart.getDate() - (weekStart.getDay() + 6) % 7);
  const weekEnd = new Date(weekStart); weekEnd.setDate(weekEnd.getDate() + 7);
  if (options.compact) text = d.toDateString() === now.toDateString() ? hm
    : +d < +weekStart || +d >= +weekEnd ? `${day} ${date} ${hm}` : `${day} ${hm}`;
  if (options.relative) {
    const minutes = Math.round(Math.abs(+d - +now) / 60000), hours = Math.floor(minutes / 60), days = Math.floor(hours / 24);
    const span = days ? `${days} d${hours % 24 ? ` ${hours % 24} h` : ''}` : hours ? `${hours} h${minutes % 60 ? ` ${minutes % 60} min` : ''}` : `${minutes} min`;
    text += ` (${+d > +now ? 'in ' + span : +d < +now ? span + ' ago' : 'now'})`;
  }
  return text;
}
/** Short date for tables: "Thu 26 01:40" (browser zone, minute-rounded). */
export function shortWhen(iso: string): string {
  const d = new Date(Math.round(ms(iso) / 60000) * 60000);
  return `${DAY[d.getDay()]} ${d.getDate()} ${p2(d.getHours())}:${p2(d.getMinutes())}`;
}
/** Short day for expiry: "Thu 10 Dec". */
export function shortDay(iso: string): string {
  const d = new Date(ms(iso));
  return `${DAY[d.getDay()]} ${d.getDate()} ${d.toLocaleString('en-US', {month: 'short'})}`;
}
/** Time from `now` to `iso`, compact: "46 m", "2 h 46 m", "1 d 23 h"; "now" when it is not ahead. */
export function inSpan(iso: string, now: Date): string {
  const min = Math.round((ms(iso) - +now) / 60000);
  if (min <= 0) return 'now';
  const h = Math.floor(min / 60), d = Math.floor(h / 24);
  return d ? `${d} d${h % 24 ? ` ${h % 24} h` : ''}` : h ? `${h} h${min % 60 ? ` ${min % 60} m` : ''}` : `${min} m`;
}
export const when = (iso: string, now: Date, relative = false): string => formatDate(iso, now, {relative});
export const whenShort = (iso: string, now: Date): string => formatDate(iso, now, {compact: true});
/** "Fri 27 23:40 → Mon 30 20:00"; an end at the horizon reads "after <date>". */
export function iv(o: {from: string; to: string}, now: Date, endIso: string, relative = false): string {
  return `${when(o.from, now, relative)} → ${ms(o.to) >= ms(endIso) - 60_000 ? 'after ' + when(endIso, now, relative) : when(o.to, now, relative)}`;
}
export const ivs = (a: readonly IntervalJson[], now: Date, endIso: string): string => (a.length ? a.map((o) => `${iv(o, now, endIso)} (${hrs(o.hours)})`).join(', ') : 'none');

export const gradeWord = (p: PaceQuality): string => (p.grade === 'ok' ? `± ${Math.round((p.uncertainty ?? 0) * 100)}%` : p.grade === 'low' ? 'unreliable' : p.grade === 'idle' ? 'no use' : 'unknown');
export const gradeClass = (p: PaceQuality): string => (p.grade === 'ok' ? 'g-ok' : p.grade === 'low' ? 'g-low' : p.grade === 'idle' ? 'g-idle' : 'g-none');
export function paceTip(p: PaceQuality, h: PaceHorizon, pv?: PointsView): string {
  const r = pv ? pv.rate : r1, u = pv ? pv.rateUnit : 'pts/h';
  if (p.grade === 'ok') return `${r(p.rate!)} ${u} over the last ${hl(h)}\nRange ${r(p.range![0])}–${r(p.range![1])}\n± is the precision of the 1% readings, not forecast accuracy.`;
  if (p.grade === 'low') return `About ${r(p.rate!)} ${u}${p.range ? ` (${r(p.range[0])}–${r(p.range[1])})` : ''}\nUnreliable: ${p.why}.\nNo forecast at this window.`;
  if (p.grade === 'idle') return `No use seen in the last ${hl(h)}.\nCan't see below ${r(p.stepPoints || 0)} ${u} of change.`;
  return `Pace unknown: ${p.why || 'not enough readings'}.\nNo figure, no forecast.`;
}

/** The tab a card shows: the clicked one, else the monitor's default window, else the longest (no forecast anywhere). */
export const effectiveTab = (pace: ProviderPace | undefined, chosen: PaceHorizon | null): PaceHorizon => chosen ?? pace?.defaultHorizon ?? '24h';

/** The week-view rows. With a forecast: the monitor's rows (CARD order), the in-use account first and the others sorted for display. Without: left now and the known refill only. */
export function weekRows(pace: ProviderPace, f: ForecastAtJson | null, endIso: string): WeekRowJson[] {
  if (!f?.weekView) {
    return [...(pace.forecast?.accounts ?? [])].map((a, i): WeekRowJson => ({
      order: i + 1, accountId: a.accountId, label: a.label, usedPercent: a.usedPercent, leftPoints: a.leftPoints, fullPoints: a.fullPoints, refillAt: a.refillAt,
      weekNotStarted: a.weekNotStarted, weekStartsAt: null, assumedRefilled: a.assumedRefilled, inUse: [], states: [],
      refills: a.refillAt && ms(a.refillAt) < ms(endIso) ? [{at: a.refillAt, unusedPoints: 0, refillsToPoints: a.fullPoints}] : [], firstInUseAt: null, firstEmptyAt: null
    })).sort((x, y) => (x.refillAt ? ms(x.refillAt) : 9e15) - (y.refillAt ? ms(y.refillAt) : 9e15));
  }
  // Display order: by the start of each row's first in-use segment of 2 h or more (else its first segment), so the bars step down
  // like a staircase even when an account has a short segment before its refill. Never-used rows last. The data's `order` is unchanged.
  const key = (r: WeekRowJson): number => { const m = r.inUse.find((u) => u.hours >= MIN_LABEL_H) ?? r.inUse[0]; return m ? ms(m.from) : Infinity; };
  // The account in use on this computer is always the first row (the forecast drains it first); the others keep the staircase sort.
  const lead = (r: WeekRowJson): number => (r.inUseNow ? 0 : 1);
  return [...f.weekView.rows].sort((x, y) => x.order - y.order).sort((x, y) => lead(x) - lead(y) || key(x) - key(y) || x.order - y.order);
}

/** The both-out line of one card: only when the selected pair is known and has an interval without limit resets. */
export function bothOutFor(b: BothOutJson | null | undefined, claudeTab: PaceHorizon, codexTab: PaceHorizon): {intervals: IntervalJson[]; withResets: IntervalJson[]} | null {
  const p = b?.byPair?.[claudeTab]?.[codexTab];
  return p && p.state === 'known' && p.withoutResets.length ? {intervals: p.withoutResets, withResets: p.withResets} : null;
}

export const otherProvider = (k: SourceKind): string => (k === 'claude' ? 'Codex' : 'Claude');
export const providerName = (k: SourceKind): string => (k === 'claude' ? 'Claude' : 'Codex');
export const noteOf = (accounts: readonly AccountSnapshot[], id: string): string => accounts.find((a) => a.id === id)?.notes ?? '';

/** Display the monitor's projection in the browser zone; no forecast arithmetic is done here. `pv` switches the point figures to /100. */
export function currentAccountLine(e: CurrentAccountEmpty | null | undefined, now: Date, pv?: PointsView): string {
  if (!e) return 'Current account empty time unavailable';
  const who = e.label ? `${e.label} (in use)` : 'Current account';
  const lead = `${who}: ${e.pointsLeft === null ? 'points unknown' : pv ? pv.withUnit(e.pointsLeft) : pts(e.pointsLeft) + ' pts'} · `;
  if (e.state === 'unreliable') return lead + 'pace unreliable';
  if (e.state === 'idle') return lead + 'no use at this pace';
  if (e.state === 'empty') return lead + 'already empty';
  if (e.hoursToEmpty === null || !e.at || e.rate === null) return lead + 'empty time unavailable';
  const h = e.hoursToEmpty;
  let dur: string;
  if (h < 1) dur = `${Math.max(1, Math.round(h * 60))} min`;
  else if (h < 24) dur = `${Number(h.toFixed(1))} h`;
  else { const hours = Math.round(h); dur = `${Math.floor(hours / 24)} d${hours % 24 ? ` ${hours % 24} h` : ''}`; }
  return lead + `empty in ~${dur} (${whenShort(e.at, now)}) at ${pv ? `${pv.rate(e.rate)} ${pv.rateUnit}` : `${r1(e.rate)} pts/h`}${e.state === 'refills-first' ? ' · after its refill' : ''}`;
}
