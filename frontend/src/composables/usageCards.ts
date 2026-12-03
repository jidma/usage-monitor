/**
 * The view model of the Account usage page (design W2.7.4): pure functions that turn the monitor's snapshot into what a card,
 * a limit and the comparison table show. No Vue, no I/O, an injectable `now`, so every state is unit-tested
 * (frontend/tests/usageCards.test.ts). The forecasts themselves are computed by the monitor (windows[].pace); this file only
 * formats them and picks the right wording for each state. Nothing here shows an id: account LABELS and service names only.
 */
import type {
  AccountSnapshot, ActiveKind, Forecast, MonitorActive, PaceHorizon, PaceEta, SourceKind, SourceSnapshot, SourceStatus, UsageWindow, WindowPace,
} from '../stores/usage';
import { ageText, balanceText, creditsText, nextExpiry, planText, resetItemText, resetShort, statusLabel, windowTime, weeklyWindow } from './usageFormat';

export const HORIZONS: readonly PaceHorizon[] = ['1h', '6h', '12h', '24h'];
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const FIVE_MIN = 5 * 60_000;

// ---- number and time formatting ---------------------------------------------------------------------------------------------

/** "24 h" for "24h". */
export const horizonLabel = (h: PaceHorizon): string => h.replace('h', ' h');

/** pts/h: "—" without data, "0.0" for none, "<0.1" for a tiny positive rate, else one decimal ("8.8"), like the provider header (W2.87). */
export function rateText(rate: number | null): string {
  if (rate === null || !Number.isFinite(rate)) return '—';
  if (rate <= 0) return '0.0';
  if (rate < 0.05) return '<0.1';
  return (Math.round(rate * 10) / 10).toFixed(1);
}

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const pad = (n: number): string => String(n).padStart(2, '0');
const clock = (d: Date): string => `${pad(d.getHours())}:${pad(d.getMinutes())}`;

/** "Sun 04:20" (local time), or "24 Oct 04:20" when it is a week or more away. Rounded to 5 minutes; "~" is added by the caller. */
export function etaTime(iso: string, now: Date): string {
  const t = Math.round(Date.parse(iso) / FIVE_MIN) * FIVE_MIN;
  const d = new Date(t);
  return Math.abs(t - now.getTime()) >= 7 * DAY ? `${d.getDate()} ${MONTHS[d.getMonth()]} ${clock(d)}` : `${WEEKDAYS[d.getDay()]} ${clock(d)}`;
}

/** "Tue 13 Oct, 20:20" (local time, to the minute). */
export function exactTime(iso: string): string {
  const d = new Date(iso);
  return `${WEEKDAYS[d.getDay()]} ${d.getDate()} ${MONTHS[d.getMonth()]}, ${clock(d)}`;
}

/** "Wed 14/10, 04:35 · Africa/Casablanca (UTC+1)": the exact reset, day and month as numbers, with the named time zone. */
export function exactResetText(iso: string, now: Date = new Date()): string {
  const d = new Date(iso);
  return `${WEEKDAYS[d.getDay()]} ${pad(d.getDate())}/${pad(d.getMonth() + 1)}, ${clock(d)} · ${timeZoneLabel(now)}`;
}

/** "31 Oct". */
export function dayMonth(iso: string): string {
  const d = new Date(iso);
  return `${d.getDate()} ${MONTHS[d.getMonth()]}`;
}

/** The viewer's time zone for the page footer, e.g. "Africa/Casablanca (UTC+1)". */
export function timeZoneLabel(now: Date = new Date()): string {
  let name = 'local time';
  try {
    name = Intl.DateTimeFormat().resolvedOptions().timeZone || name;
  } catch { /* keep the generic name */ }
  const off = -now.getTimezoneOffset();
  const sign = off >= 0 ? '+' : '-';
  const h = Math.floor(Math.abs(off) / 60);
  const m = Math.abs(off) % 60;
  return `${name} (UTC${sign}${h}${m ? `:${pad(m)}` : ''})`;
}

// ---- one limit --------------------------------------------------------------------------------------------------------------

export type Tone = 'good' | 'warn' | 'danger' | 'muted';

export interface CompareRow {
  horizon: PaceHorizon;
  label: string;
  rate: string;
  /** "~Sun 00:20", "Not on pace to hit 100%", "Not enough data", "Already at 100%". */
  projected: string;
  /** "Before reset" / "After reset" / "At reset" / "Limit reached"; null when there is none. */
  relation: string | null;
  tone: Tone;
}

/** The Details view: all four paces with their finish time and relation to the reset. */
export interface CompareView {
  caption: string;
  /** "Same pace continued, without a reset." and the glossary line. */
  captionLines: string[];
  /** One short sentence: what the 1 h and the 24 h rows mean, and that none of them is a guarantee. */
  note: string;
  resetCaption: string;
  rows: CompareRow[];
}

/** One of the two forecasts of the Overview: equal weight, no "primary". */
export interface PaceCell {
  /** "1 h", "24 h" or "12 h". */
  label: string;
  /** "Recent", "Day average", "Longer view · 24 h unavailable". */
  caption: string;
  /** "1.2 pts/h", "<0.1 pts/h", "—". */
  rate: string;
  /** "100% ~Sun 23:50", "No increase", "Already at 100%", "Not enough data". */
  text: string;
  /** "Before reset" / "After reset" / "At reset · timing is close" / "Reset comparison unavailable"; null when none. */
  relation: string | null;
  tone: Tone;
}

/** What replaces the two forecasts when there is no honest pace to show (not started, paused, reset due). */
export interface PaceNote {
  text: string;
  sub: string | null;
}

export interface LimitView {
  key: string;
  title: string;
  /** null = no usage value: no bar is drawn. */
  usedPercent: number | null;
  usedText: string;
  leftText: string | null;
  tone: Tone;
  time: { fraction: number; caption: string } | null;
  /** "Not started" or "Elapsed time unavailable" when there is no time bar; otherwise null. */
  timeNote: string | null;
  resetText: string | null;
  /** The session has no reset time: its 5 h window has not started. */
  notStarted: boolean;
  /** Left and right of the line under the bars (always visible): "4 of 7 days gone" / "Resets in 3 d". Either may be null. */
  underLeft: string | null;
  underRight: string | null;
  /** "Reset: Wed 14/10, 04:35 · Africa/Casablanca (UTC+1)", or "Reset time unavailable" (shown when the limit is opened). */
  exactReset: string;
  /** The Overview forecasts (recent and longer), or null when a note or nothing is shown instead. */
  pair: { recent: PaceCell; longer: PaceCell } | null;
  note: PaceNote | null;
  /** The Details table; null whenever `pair` is. */
  compare: CompareView | null;
}

export interface LimitContext {
  now: Date;
  source: SourceKind;
  /** The values are old (stale, or the last fetch failed): pace is paused and the reading is labelled. */
  stale: boolean;
  fetchedAt: string | null;
}

const CLAUDE_LIMITS: Array<[UsageWindow['kind'], string]> = [['weekly', 'Weekly'], ['weekly-scoped', 'Fable weekly']];

function toneOf(used: number): Tone {
  return used >= 100 ? 'danger' : used >= 80 ? 'warn' : 'good';
}

function relationText(r: PaceEta['relation']): string | null {
  return r === 'before' ? 'Before reset' : r === 'after' ? 'After reset' : r === 'at' ? 'At reset' : null;
}

function relationLabel(r: PaceEta['relation'], resetKnown = true): string {
  return r === 'before' ? 'Before reset' : r === 'after' ? 'After reset' : r === 'at' ? 'At reset · timing is close' : resetKnown ? 'Reset comparison unavailable' : 'Reset unknown';
}

/** The text and tone of one rate's finish time (the same wording in a forecast cell and in the Details table). */
function etaCell(e: PaceEta, reached: boolean, now: Date, label: string, resetsAt: string | null): { text: string; relation: string | null; tone: Tone } {
  if (reached || e.state === 'reached') return { text: 'Already at 100%', relation: null, tone: 'danger' };
  if (e.state === 'none') return { text: 'Not enough data', relation: null, tone: 'muted' };
  if (e.state === 'flat') return { text: `No increase at ${label} pace`, relation: null, tone: 'muted' };
  const resetKnown = resetsAt !== null && Number.isFinite(Date.parse(resetsAt));
  let relation = resetKnown ? relationLabel(e.relation, true) : 'Reset unknown';
  // When the rounded times coincide the labels alone would look contradictory: say how far apart the real times are.
  const resetMs = resetsAt === null ? NaN : Date.parse(resetsAt);
  const etaMs = Date.parse(e.at as string);
  if (Number.isFinite(resetMs) && e.relation !== null && Math.round(etaMs / FIVE_MIN) === Math.round(resetMs / FIVE_MIN)) {
    const minutes = Math.round(Math.abs(etaMs - resetMs) / 60_000);
    relation += minutes === 0 ? ' · under a minute apart' : ` · ${minutes} min ${etaMs < resetMs ? 'before' : 'after'} the reset`;
  }
  return { text: `100% ~${etaTime(e.at as string, now)}`, relation, tone: e.relation === 'before' ? 'warn' : 'muted' };
}

function paceCell(f: Forecast | null, kind: 'recent' | 'longer', reached: boolean, now: Date, resetsAt: string | null, session = false): PaceCell {
  if (f === null && kind === 'longer' && session) {
    // A session lasts 5 hours: the monitor has no valid day-long forecast for it. The slot stays (no rate, no dash) so cards in a row line up.
    return { label: '24 h', caption: 'Day average', rate: '', text: 'n/a for 5 h sessions', relation: null, tone: 'muted' };
  }
  if (f === null) {
    return { label: kind === 'recent' ? '1 h' : '24 h', caption: kind === 'recent' ? 'Recent' : 'Day average', rate: '—', text: reached ? 'Already at 100%' : 'Not enough data', relation: null, tone: reached ? 'danger' : 'muted' };
  }
  const cell = etaCell(f.eta, reached, now, horizonLabel(f.horizon), resetsAt);
  return {
    label: horizonLabel(f.horizon), caption: kind === 'recent' ? 'Recent' : f.fallback ? 'Longer view · 24 h unavailable' : 'Day average',
    rate: `${rateText(f.rate)} pts/h`, text: cell.text, relation: cell.relation, tone: cell.tone,
  };
}

function compareFor(w: UsageWindow, pace: WindowPace, now: Date, used: number): CompareView {
  const rows: CompareRow[] = HORIZONS.map((h) => {
    // A session has no valid day-long forecast: its 24 h rate is shown as computed, its finish time is not.
    if (w.kind === 'session' && h === '24h' && used < 100) return { horizon: h, label: horizonLabel(h), rate: '—', projected: 'n/a for 5 h sessions', relation: null, tone: 'muted' as const };
    const rate = pace[`r${h}` as 'r1h'];
    const cell = etaCell(pace.eta[h], used >= 100, now, horizonLabel(h), w.resetsAt);
    const base = { horizon: h, label: horizonLabel(h), rate: pace.eta[h].state === 'none' && used < 100 ? '—' : rateText(rate) };
    // At 100% there is no future exhaustion time to give.
    if (cell.text === 'Already at 100%') return { ...base, projected: cell.text, relation: null, tone: cell.tone };
    if (pace.eta[h].state === 'flat') return { ...base, projected: 'No increase', relation: 'Not on pace to reach 100%', tone: 'muted' as const };
    return { ...base, projected: pace.eta[h].state === 'eta' ? `~${etaTime(pace.eta[h].at as string, now)}` : cell.text, relation: cell.relation, tone: cell.tone };
  });
  return {
    caption: 'If this pace continued without a reset.',
    captionLines: ['Same pace continued, without a reset.', 'pts/h = percentage points per hour'],
    note: '1 h shows recent activity; 24 h gives the longer view. Each estimate assumes that pace continues.',
    resetCaption: w.resetsAt !== null && Number.isFinite(Date.parse(w.resetsAt)) ? `Reset: ${exactResetText(w.resetsAt, now)}` : 'Reset time unavailable',
    rows,
  };
}

/** Everything one limit shows, with the wording of the design for each state. */
export function limitView(w: UsageWindow, title: string, key: string, ctx: LimitContext): LimitView {
  const { now } = ctx;
  const used = w.usedPercent;
  const view: LimitView = {
    key, title, usedPercent: used === null ? null : Math.max(0, used), usedText: used === null ? 'Unavailable' : `${Math.round(used * 10) / 10}% used`,
    leftText: used !== null && ctx.source === 'codex' ? `${Math.round(Math.max(0, Math.min(100, 100 - used)))}% left` : null,
    tone: used === null ? 'muted' : toneOf(used), time: null, timeNote: null, resetText: null, notStarted: false, underLeft: null, underRight: null,
    exactReset: 'Reset time unavailable', pair: null, note: null, compare: null,
  };
  const resetMs = w.resetsAt === null ? NaN : Date.parse(w.resetsAt);
  const hasReset = Number.isFinite(resetMs);
  if (hasReset) view.exactReset = `Reset: ${exactResetText(w.resetsAt as string, now)}`;

  if (w.kind === 'session' && w.resetsAt === null) {
    view.timeNote = 'Not started';
    view.notStarted = true;
    view.underLeft = 'Not started · your 5 h window has not started';
    view.note = { text: 'Your 5 h window has not started.', sub: null };
    return view;
  }
  const resetDue = hasReset && resetMs <= now.getTime() && !ctx.stale;
  if (!resetDue) {
    const time = windowTime(w, now);
    if (time && hasReset) {
      view.time = { fraction: time.fraction, caption: time.caption };
      view.resetText = `Resets in ${resetShort(w, now)}`.replace('Resets in now', 'Resetting now');
    } else if (hasReset) {
      view.resetText = `Resets in ${resetShort(w, now)}`;
      view.timeNote = 'Elapsed time unavailable';
    } else {
      view.timeNote = 'Elapsed time unavailable';
      view.resetText = 'Reset time unavailable';
    }
  } else {
    view.resetText = 'Reset due';
  }
  // The line under the bars (collapsed and open alike): elapsed time on the left, the countdown on the right.
  if (resetDue) {
    view.underLeft = 'Reset due · awaiting update';
  } else {
    view.underLeft = view.time ? view.time.caption : view.timeNote;
    view.underRight = view.resetText;
  }

  if (ctx.stale) {
    const at = ctx.fetchedAt && Number.isFinite(Date.parse(ctx.fetchedAt)) ? clock(new Date(ctx.fetchedAt)) : null;
    view.note = { text: 'Last known reading · waiting for fresh data', sub: at ? `Last known reading · ${at}` : 'Last known reading' };
    return view;
  }
  if (resetDue) {
    view.note = { text: 'Reset due · awaiting update', sub: 'Previous reading shown' };
    return view;
  }
  const pace = w.pace;
  // A monitor without pace, or with the older pace shape (no per-rate forecasts), gets no forecast: one odd limit must never break the page.
  if (!pace || typeof pace !== 'object' || !pace.eta || typeof pace.eta !== 'object' || used === null) return view;
  const reached = used >= 100;
  view.pair = { recent: paceCell(pace.recent ?? null, 'recent', reached, now, w.resetsAt), longer: paceCell(pace.longer ?? null, 'longer', reached, now, w.resetsAt, w.kind === 'session') };
  view.compare = compareFor(w, pace, now, used);
  return view;
}

// ---- one card (an account's one source) --------------------------------------------------------------------------------------

export type CardBody = 'limits' | 'login' | 'unavailable';

/** A metadata section: no usage bar, one useful value in its header, the details when it is open. */
export interface MetaView {
  /** The value after the title: "4 available", "Max". */
  value: string;
  /** The open section: one line each. */
  lines: string[];
  /** Individual items (limit resets with their expiry), when the monitor supplies them. */
  items: string[];
  /** The number of limit resets available (Limit resets section only); null = not supplied. */
  count: number | null;
}
export type StatusTone = 'good' | 'warn' | 'danger' | 'login' | 'muted';

export interface CardView {
  key: string;
  accountId: string;
  source: SourceKind;
  serviceName: string;
  name: string;
  plan: string | null;
  rawPlan?: string | null;
  status: SourceStatus;
  statusText: string;
  statusTone: StatusTone;
  edge: 'warn' | 'danger' | 'login' | 'muted' | null;
  /** This source's login is the one in use on this computer. */
  inUse: boolean;
  /** The marker in the plan row of the header: "In use · Claude Code" (+ accessible "on this computer") or "Last known readings"; null = the slot stays empty (it is always reserved). */
  headNote: { text: string; srSuffix: string | null; kind: 'in-use' | 'muted'; /** Hover/focus text (Codex used by other tools only). */ tip?: string } | null;
  /** Rows of the shared grid this card spans: header, the limits, the two metadata sections, the Notes row (empty, so 0 high, on a card without notes), footer (Claude 8, Codex 6). */
  rows: number;
  /** Grid row of each limit (2 = first limit); same order as `limits`. */
  slots: number[];
  /** A sentence about the readings that does not fit the header slot (kept for the footer); the header slot carries it when free. */
  notice: string | null;
  body: CardBody;
  /** For body "unavailable": the sentence under the heading. */
  emptyNote: string | null;
  loginRunning: boolean;
  loginLabel: string;
  limits: LimitView[];
  /** The "Limit resets" and "Plan & credits" sections (observational values; null when the card has no limits body). */
  resets: MetaView | null;
  billing: MetaView | null;
  /** the owner's usage notes for the account (any body: a signed-out account's notes matter most); null = the account has none. */
  notes: MetaView | null;
  fetched: string;
  /** The account has more than one source: removing or editing it affects all of them. */
  services: string[];
}

const STATUS_TONE: Record<SourceStatus, StatusTone> = { ok: 'good', high: 'warn', 'limit-hit': 'danger', 'needs-login': 'login', stale: 'muted', error: 'danger' };
const EDGE: Record<SourceStatus, CardView['edge']> = { ok: null, high: 'warn', 'limit-hit': 'danger', 'needs-login': 'login', stale: 'muted', error: 'danger' };

export const serviceName = (source: SourceKind): string => (source === 'claude' ? 'Claude' : 'Codex');

function titleCase(text: string): string {
  return text.replace(/\b([a-z])/g, (m) => m.toUpperCase());
}

/** The "Limit resets" section: the count, the earliest expiry as supplied, the items. A missing value says "Unavailable". */
function resetsMeta(source: SourceSnapshot): MetaView {
  const r = source.limitResets;
  if (!r) return { value: 'Unavailable', lines: ['Limit resets: Unavailable'], items: [], count: null };
  const expiry = nextExpiry(r.items ?? [{ expiresAt: r.nextExpiresAt ?? null }]);
  const lines = [`${r.available} available${expiry ? ` · next expires ${dayMonth(expiry)}` : ''}`, 'Observational only: usage stays as it is until a reset is redeemed through the provider.'];
  return { value: `${r.available} available`, lines, items: (r.items ?? []).map(resetItemText), count: r.available };
}

/** The "Plan & credits" section: the plan and the credits with their units; n/a where the service has none, Unavailable where it did not say. */
function billingMeta(source: SourceSnapshot): MetaView {
  const plan = planText(source.plan);
  const lines: string[] = [`Plan: ${plan ? titleCase(plan) : 'Unavailable'}`];
  if (source.source === 'codex' || source.credits) lines.push(`Credits: ${source.credits ? creditsText(source.credits) : source.status === 'ok' ? 'n/a' : 'Unavailable'}`);
  else lines.push('Credits: n/a');
  const extra = source.claude?.extraUsage;
  if (extra && extra.enabled === true) {
    const unit = extra.currency?.toLowerCase() ?? 'usd';
    const used = extra.usedCredits !== null ? balanceText(extra.usedCredits / 100, unit) : 'n/a';
    const limit = extra.monthlyLimit !== null ? ` of ${balanceText(extra.monthlyLimit / 100, unit)}` : '';
    lines.push(`Extra usage: ${used}${limit}${extra.spendLimitReached ? ' · limit reached' : ''}`);
  }
  return { value: plan ? titleCase(plan) : 'n/a', lines, items: [], count: null };
}

/** The characters of the one-line preview of collapsed notes. */
export const NOTES_PREVIEW_CHARS = 60;

/**
 * The "Notes" section: the owner's free-text usage notes for the account, advice for agents that nothing enforces. TEXT ONLY: the
 * strings here are shown with Vue's text interpolation, never as HTML. `value` is the one-line preview shown while the section is
 * collapsed (the first line, cut at 60 characters with an ellipsis); `lines` are the note's lines for the open section.
 */
export function notesMeta(notes: string | null | undefined): MetaView | null {
  if (typeof notes !== 'string') return null;
  const lines = notes.split(/\r\n|\r|\n/).map((l) => l.trim()).filter((l) => l.length > 0);
  if (lines.length === 0) return null;
  const chars = [...lines[0]];
  const cut = chars.length > NOTES_PREVIEW_CHARS || lines.length > 1;
  const preview = chars.slice(0, NOTES_PREVIEW_CHARS).join('').trimEnd();
  return { value: cut ? `${preview}…` : preview, lines, items: [], count: null };
}

function limitsOf(source: SourceSnapshot): Array<{ w: UsageWindow; title: string; key: string; slot: number }> {
  if (source.source === 'claude') {
    const out: Array<{ w: UsageWindow; title: string; key: string; slot: number }> = [];
    CLAUDE_LIMITS.forEach(([kind, title], i) => {
      const w = source.windows.find((x) => x.kind === kind);
      if (w) out.push({ w, title, key: kind, slot: 2 + i });
    });
    return out;
  }
  const weekly=weeklyWindow(source);
  return weekly ? [{w:weekly,title:weekly.label||'Codex weekly',key:'codex-0',slot:2}] : [];
}

/**
 * W2.163: when the watched Codex login is not this computer's own (`monitor.codexInUseBy`, e.g. "other tools"), "in use" means that sign-in is the
 * one other tools's Codex agents use. The Codex Switch button still changes the Mac's own Codex CLI login, which no longer drives "in use": say so.
 */
export const codexByTip = (by: string): string => `${by}'s Codex agents use this sign-in. The page watches ${by}'s Codex login, not this computer's own ~/.codex login.\nSwitch on Codex changes this computer's own Codex login, not ${by}'s.`;

export function cardView(account: AccountSnapshot, kind: SourceKind, now: Date, codexBy: string | null = null): CardView | null {
  const source = account.sources.find((s) => s.source === kind);
  if (!source) return null;
  const flags = account.activeOnThisMac;
  const inUse = flags ? (kind === 'claude' ? flags.claudeCode : flags.codex) : false;
  const hasValues = source.windows.length > 0;
  const stale = source.status === 'stale' || (source.status === 'error' && hasValues);
  const ago = ageText(source.fetchedAt, now);
  let body: CardBody = 'limits';
  let emptyNote: string | null = null;
  let notice: string | null = null;
  if (source.status === 'needs-login') body = 'login';
  else if (!hasValues) {
    body = 'unavailable';
    emptyNote = source.status === 'error' ? 'Couldn’t refresh. Try again.' : source.fetchedAt === null ? 'No reading yet. Refresh to fetch it.' : 'No usage windows reported.';
  } else if (source.status === 'error') notice = 'Couldn’t refresh. Try again.';
  const ctx: LimitContext = { now, source: kind, stale, fetchedAt: source.fetchedAt };
  const placed = body === 'limits' ? limitsOf(source) : [];
  const limits = placed.map(({ w, title, key }) => limitView(w, title, key, ctx));
  return {
    key: `${account.id}:${kind}`, accountId: account.id, source: kind, serviceName: serviceName(kind), name: account.label, rawPlan: source.plan, plan: planText(source.plan),
    status: source.status, statusText: statusLabel(source.status), statusTone: STATUS_TONE[source.status], edge: EDGE[source.status], inUse,
    headNote: inUse ? (kind === 'codex' && codexBy ? { text: `In use by ${codexBy}`, srSuffix: ' (not this computer’s own Codex login)', kind: 'in-use', tip: codexByTip(codexBy) } : { text: `In use · ${kind === 'claude' ? 'Claude Code' : 'Codex'}`, srSuffix: ' on this computer', kind: 'in-use' }) : notice !== null ? { text: notice, srSuffix: null, kind: 'muted' } : stale && body === 'limits' ? { text: 'Last known readings', srSuffix: null, kind: 'muted' } : null,
    rows: kind === 'claude' ? 7 : 6, slots: placed.map((x) => x.slot),
    notice, body, emptyNote, loginRunning: source.loginInProgress, loginLabel: `Log in to ${serviceName(kind)}`, limits,
    resets: body === 'limits' ? resetsMeta(source) : null, billing: body === 'limits' ? billingMeta(source) : null, notes: notesMeta(account.notes),
    fetched: source.fetchedAt === null ? 'Never fetched' : `${source.status === 'needs-login' ? 'Last fetched' : 'Fetched'} ${ago ?? 'a while ago'}`,
    services: account.sources.map((s) => serviceName(s.source)),
  };
}

// ---- the page ---------------------------------------------------------------------------------------------------------------

export interface SectionView {
  source: SourceKind;
  id: string;
  title: string;
  descriptor: string;
  count: number;
  cards: CardView[];
}

/**
 * The two sections in order. The cards keep the monitor's account order unless `orders` gives the account ids of a service in the
 * order chosen with its Sort control (usageSort.ts); polling alone never re-orders them.
 */
export function sectionViews(accounts: AccountSnapshot[], now: Date, orders: Partial<Record<SourceKind, readonly string[]>> = {}, codexBy: string | null = null): SectionView[] {
  const make = (source: SourceKind, descriptor: string): SectionView => {
    let cards = accounts.map((a) => cardView(a, source, now, codexBy)).filter((c): c is CardView => c !== null);
    const order = orders[source];
    if (order) {
      const rank = new Map(order.map((id, i) => [id, i]));
      cards = cards.map((c, i) => ({ c, i })).sort((a, b) => (rank.get(a.c.accountId) ?? Infinity) - (rank.get(b.c.accountId) ?? Infinity) || a.i - b.i).map((x) => x.c);
    }
    return { source, id: `usage-section-${source}`, title: serviceName(source), descriptor, count: cards.length, cards };
  };
  return [make('claude', 'Weekly and Fable limits'), make('codex', 'Weekly limits and credits')];
}

/** "Next check in about 3 min", or null when the time is unknown. */
export function nextCheckText(nextCycleAt: string | null, now: Date): string | null {
  if (nextCycleAt === null) return null;
  const t = Date.parse(nextCycleAt);
  if (!Number.isFinite(t)) return null;
  const min = Math.round((t - now.getTime()) / 60_000);
  return min <= 0 ? 'Next check in under a minute' : min === 1 ? 'Next check in about 1 min' : `Next check in about ${min} min`;
}

// ---- "In use now": the logins Claude Code and Codex use on this computer ----------------------------------------------------------

export type ToolId = 'claude-code' | 'codex';

/** One of the two forecasts of the summary: "1 h weekly pace" / "100% ~Thu 05:05" / "before reset". */
export interface SummaryForecastCell { heading: string; text: string; relation: string | null; tone: Tone }

export interface InUseBlock {
  tool: ToolId;
  toolName: string;
  /** The service whose card this block is about. */
  source: SourceKind;
  state: ActiveKind['state'] | 'missing';
  /** Present when the account cannot be shown ("Login not detected yet", "Couldn’t identify the account", ...). */
  stateText: string | null;
  /** The account name; null when the account cannot be placed. */
  name: string | null;
  statusText: string | null;
  statusTone: StatusTone | null;
  /** The card's key: the anchor target ("View account"). */
  cardKey: string | null;
  /** Session and Weekly (Claude), the weekly limit (Codex): the same LimitView the cards use. */
  meters: LimitView[];
  /** Two forecasts of equal weight for the weekly limit; or null when a note replaces them. */
  forecast: SummaryForecastCell[] | null;
  /** Why there is no forecast (paused, reset due, no weekly limit ...). */
  forecastNote: string | null;
  /** "Fetched 2 min ago" and "4 resets available". */
  fetched: string | null;
  resets: string | null;
  /** A readable explanation of a login that needs signing in again. */
  loginNote: string | null;
  /** W2.163: who uses this login when it is not this computer's own ("other tools", Codex only); with its tooltip. */
  by: string | null;
  byTip: string | null;
}

const IDENT_TEXT: Record<'unmonitored' | 'ambiguous' | 'unknown' | 'off', string> = {
  unknown: 'Login not detected yet',
  ambiguous: 'Couldn’t identify the account',
  unmonitored: 'Using an unmonitored account',
  off: 'Detection is off',
};

function lowerFirst(text: string): string {
  return text.charAt(0).toLowerCase() + text.slice(1);
}

/** The two forecasts of the summary, taken from the weekly limit's own view (never computed twice). */
function summaryForecast(weekly: LimitView | undefined): { cells: SummaryForecastCell[] | null; note: string | null } {
  if (!weekly) return { cells: null, note: 'No weekly limit reported' };
  if (weekly.note) return { cells: null, note: weekly.note.sub ? `${weekly.note.text} · ${weekly.note.sub}` : weekly.note.text };
  if (!weekly.pair) return { cells: null, note: weekly.usedPercent === null ? 'Usage unavailable' : null };
  const { recent, longer } = weekly.pair;
  const cell = (c: PaceCell, missingText: string): SummaryForecastCell => {
    const missing = c.text === 'Not enough data';
    return { heading: `${c.label} weekly pace`, text: missing ? missingText : c.text, relation: missing || !c.relation ? null : lowerFirst(c.relation), tone: missing ? 'muted' : c.tone };
  };
  return { cells: [cell(recent, 'Not enough data'), cell(longer, 'Longer pace unavailable')], note: null };
}

/**
 * The two "In use now" blocks, from the SAME snapshot the cards use: the account behind each tool is looked up by the monitor's
 * match; when it cannot be placed the block says so honestly and shows no numbers. Never chooses a card by position.
 */
export function inUseBlocks(accounts: AccountSnapshot[], active: MonitorActive | undefined, now: Date, codexBy: string | null = null): InUseBlock[] {
  const make = (tool: ToolId): InUseBlock => {
    const source: SourceKind = tool === 'claude-code' ? 'claude' : 'codex';
    const toolName = tool === 'claude-code' ? 'Claude Code' : 'Codex';
    const base: InUseBlock = {
      tool, toolName, source, state: 'unknown', stateText: IDENT_TEXT.unknown, name: null, statusText: null, statusTone: null, cardKey: null, meters: [], forecast: null,
      forecastNote: null, fetched: null, resets: null, loginNote: null, by: null, byTip: null,
    };
    const kind: ActiveKind | undefined = active ? (tool === 'claude-code' ? active.claudeCode : active.codex) : undefined;
    if (!kind) return { ...base, stateText: 'Not reported by the monitor yet' };
    if (kind.state !== 'matched') {
      return { ...base, state: kind.state, stateText: kind.state === 'unknown' && kind.reason === 'unplaced' ? IDENT_TEXT.ambiguous : IDENT_TEXT[kind.state] };
    }
    const account = accounts.find((a) => a.id === kind.accountId);
    const card = account ? cardView(account, source, now, codexBy) : null;
    if (!account || !card) return { ...base, state: 'missing', stateText: IDENT_TEXT.unmonitored };
    const block: InUseBlock = { ...base, state: 'matched', stateText: null, by: tool === 'codex' ? codexBy : null, byTip: tool === 'codex' && codexBy ? codexByTip(codexBy) : null, name: card.name, statusText: card.statusText, statusTone: card.statusTone, cardKey: card.key };
    if (card.body === 'login') return { ...block, loginNote: 'Sign in again to see current usage.', fetched: card.fetched };
    if (card.body === 'unavailable') return { ...block, forecastNote: card.emptyNote, fetched: card.fetched };
    const wanted = tool === 'claude-code' ? ['weekly'] : [card.limits[0]?.key];
    block.meters = card.limits.filter((l) => wanted.includes(l.key));
    const weekly = tool === 'claude-code' ? card.limits.find((l) => l.key === 'weekly') : card.limits[0];
    // Pace/estimate belongs only to the provider header, never this account summary.
    block.forecast = null;
    block.forecastNote = null;
    block.fetched = card.fetched;
    const count = card.resets?.count ?? null;
    block.resets = count === null ? 'Resets unavailable' : `${count} ${count === 1 ? 'reset' : 'resets'} available`;
    return block;
  };
  return [make('claude-code'), make('codex')];
}

// ---- "Next resets": one chip per account and service, ordered by the account's WEEKLY reset ------------------------------------

export type ChipKind = 'known' | 'due' | 'stale' | 'unknown' | 'login';

export interface ResetChip {
  key: string;
  accountId: string;
  source: SourceKind;
  /** The text of the chip, e.g. "Studio · Weekly · 17/10 · in 3 d". */
  text: string;
  kind: ChipKind;
  /** The card this chip points to ("usage-card-<key>"); chips for known timings and for the others alike. */
  cardKey: string;
  /** Sort position inside the row: derived from timestamps, never from the text. */
  at: number | null;
}

export interface ResetChipRow { service: SourceKind; title: string; chips: ResetChip[]; empty: string | null }

const dayMonthNumbers = (iso: string): string => {
  const d = new Date(iso);
  return `${pad(d.getDate())}/${pad(d.getMonth() + 1)}`;
};

/** "in 3 d", "in 1 h 40 min", "in 12 min": the countdown of a future reset (resetShort without the words around it). */
export function inText(iso: string, now: Date): string {
  return `in ${resetShort({ kind: 'weekly', resetsAt: iso }, now)}`;
}

const WEEKLY_NAME = 'Weekly';

/**
 * The chips of one service. Each account contributes ONE chip: its weekly limit's reset (the owner's rule of 10 October: the order is
 * the weekly reset; session resets stay in the "In use now" blocks and on the cards). An account with no weekly limit falls back
 * to its earliest known limit reset, named. Order: known timings and resets that are due (by timestamp, ties keep the account
 * order), then stale timings, then unknown ones, then the accounts that need a login (muted, no date).
 */
export function nextResetRow(accounts: AccountSnapshot[], service: SourceKind, now: Date): ResetChipRow {
  const chips: ResetChip[] = [];
  accounts.forEach((account) => {
    const source = account.sources.find((s) => s.source === service);
    if (!source) return;
    const key = `${account.id}:${service}`;
    const base = { key, accountId: account.id, source: service, cardKey: key, at: null as number | null };
    const name = account.label;
    if (source.status === 'needs-login') {
      chips.push({ ...base, text: `${name} · needs login`, kind: 'login' });
      return;
    }
    const stale = source.status === 'stale' || (source.status === 'error' && source.windows.length > 0);
    const weekly = weeklyWindow(source);
    let w: UsageWindow | undefined = weekly && weekly.resetsAt !== null && Number.isFinite(Date.parse(weekly.resetsAt)) ? weekly : undefined;
    let title = WEEKLY_NAME;
    if (!w) {
      // No weekly reset time: the earliest limit that has one, with its own name.
      const named = (service === 'claude' ? CLAUDE_LIMITS : []).map(([kind, t]) => ({ w: source.windows.find((x) => x.kind === kind), t }));
      const known = named.filter((x): x is { w: UsageWindow; t: string } => !!x.w && x.w.resetsAt !== null && Number.isFinite(Date.parse(x.w.resetsAt)));
      known.sort((x, y) => Date.parse(x.w.resetsAt as string) - Date.parse(y.w.resetsAt as string));
      if (known.length > 0) {
        w = known[0].w;
        title = known[0].t;
      }
    }
    if (stale) {
      chips.push({ ...base, text: `${name} · timing stale`, kind: 'stale' });
      return;
    }
    if (!w || w.resetsAt === null) {
      chips.push({ ...base, text: `${name} · reset unknown`, kind: 'unknown' });
      return;
    }
    const at = Date.parse(w.resetsAt);
    if (at <= now.getTime()) {
      chips.push({ ...base, text: `${name} · ${title} · reset due · awaiting update`, kind: 'due', at });
      return;
    }
    chips.push({ ...base, text: `${name} · ${title} · ${dayMonthNumbers(w.resetsAt)} · ${inText(w.resetsAt, now)}`, kind: 'known', at });
  });
  const rank: Record<ChipKind, number> = { known: 0, due: 0, stale: 1, unknown: 2, login: 3 };
  const sorted = chips
    .map((chip, order) => ({ chip, order }))
    .sort((a, b) => rank[a.chip.kind] - rank[b.chip.kind] || ((a.chip.at ?? 0) - (b.chip.at ?? 0)) || a.order - b.order)
    .map((x) => x.chip);
  return { service, title: serviceName(service), chips: sorted, empty: sorted.length === 0 ? 'No reset times available' : null };
}

export function nextResetRows(accounts: AccountSnapshot[], now: Date): ResetChipRow[] {
  return [nextResetRow(accounts, 'claude', now), nextResetRow(accounts, 'codex', now)];
}

/** The id of a card in the page, used by the "View account" link and the chips. */
export const cardAnchor = (cardKey: string): string => `usage-card-${cardKey.replace(/[^a-z0-9]+/gi, '-')}`;
