/**
 * Pure display helpers for the account-usage panel (`UsageMonitorPanel.vue`). No Vue, no I/O, injectable `now`, so the
 * rules are unit-tested (frontend/tests/usage.test.ts).
 *
 * Display rules (architecture §12):
 *  - Claude windows are shown as "N% used"; Codex windows as "N% used (M% left)", so the caption reads the same way as the usage bar.
 *  - A claude session with no reset time has not started: "not started".
 *  - Nothing here ever shows an id: the panel shows account LABELS and source names only.
 */
import type {
  AccountSnapshot, ActiveFlags, ActiveKind, MonitorActive, CreditTranche, Credits, RefreshEntry, ResetItem, SourceKind, SourceSnapshot, SourceStatus, UsageWindow,
} from '../stores/usage';

/** Prefer an explicit weekly Codex window over a primary window whose duration is only a legacy guess. */
export function weeklyWindow(source: SourceSnapshot): UsageWindow | undefined {
  return source.source === 'claude' ? source.windows.find(w=>w.kind==='weekly') : source.windows.find(w=>(w.kind==='codex-primary'||w.kind==='codex-secondary')&&w.windowSeconds===604800) ?? source.windows.find(w=>w.kind==='codex-primary'&&w.windowSeconds===null);
}

export const HIGH_PERCENT = 80;

export function clampPercent(value: number | null): number {
  if (value === null || !Number.isFinite(value)) return 0;
  return Math.min(100, Math.max(0, value));
}

/** "N% used (M% left)" for Codex (left = 100 - used, never negative), "N% used" for Claude. */
export function percentLabel(source: SourceKind, used: number | null): string {
  if (used === null || !Number.isFinite(used)) return 'n/a';
  if (source === 'codex') return `${Math.round(clampPercent(used))}% used (${Math.round(clampPercent(100 - used))}% left)`;
  return `${Math.round(used * 10) / 10}% used`;
}

/** Bar fill: what is USED for both sources, so the bar and the caption agree. */
export function barFill(source: SourceKind, used: number | null): number {
  if (used === null) return 0;
  return clampPercent(used);
}

export type Severity = 'ok' | 'high' | 'limit';

/** Severity always follows the USED percentage, whichever way the label reads. */
export function severityOf(used: number | null, high = HIGH_PERCENT): Severity {
  if (used === null) return 'ok';
  if (used >= 100) return 'limit';
  return used >= high ? 'high' : 'ok';
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

function span(ms: number): string {
  if (ms >= DAY) {
    const days = Math.floor(ms / DAY);
    const hours = Math.floor((ms % DAY) / HOUR);
    return hours > 0 ? `${days} d ${hours} h` : `${days} d`;
  }
  if (ms >= HOUR) {
    const hours = Math.floor(ms / HOUR);
    const minutes = Math.floor((ms % HOUR) / MINUTE);
    return minutes > 0 ? `${hours} h ${minutes} min` : `${hours} h`;
  }
  return `${Math.max(1, Math.ceil(ms / MINUTE))} min`;
}

/** "resets in 2 h 14 min", "resetting now", or "not started" for a window with no reset time. */
export function resetText(window: Pick<UsageWindow, 'kind' | 'resetsAt'>, now: Date): string {
  if (window.resetsAt === null) return window.kind === 'session' ? 'not started' : 'no reset time';
  const at = Date.parse(window.resetsAt);
  if (!Number.isFinite(at)) return 'no reset time';
  const left = at - now.getTime();
  return left <= 0 ? 'resetting now' : `resets in ${span(left)}`;
}

/** "3 min ago", "2 h ago"; null when there is no valid time. */
export function ageText(iso: string | null, now: Date): string | null {
  if (iso === null) return null;
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return null;
  const ms = Math.max(0, now.getTime() - t);
  if (ms < 90_000) return `${Math.round(ms / 1000)} s ago`;
  if (ms < 90 * MINUTE) return `${Math.round(ms / MINUTE)} min ago`;
  if (ms < 48 * HOUR) return `${Math.round(ms / HOUR)} h ago`;
  return `${Math.round(ms / DAY)} days ago`;
}

export function localTime(iso: string | null): string | null {
  if (iso === null) return null;
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? null : d.toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
}

export function localDate(iso: string | null): string | null {
  if (iso === null) return null;
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? null : d.toLocaleDateString([], { dateStyle: 'medium' });
}

const STATUS_LABEL: Record<SourceStatus, string> = {
  ok: 'OK',
  high: 'High',
  'limit-hit': 'Limit reached',
  'needs-login': 'Needs login',
  stale: 'Stale',
  error: 'Error',
};

export function statusLabel(status: SourceStatus): string {
  return Object.hasOwn(STATUS_LABEL, status) ? STATUS_LABEL[status] : 'Unknown';
}

export function sourceName(source: SourceKind): string {
  return source === 'claude' ? 'Claude' : 'Codex';
}

/** Plain-text explanation under a source that is not usable, or null. `hasValues`: it has earlier numbers to show. */
export function statusHint(status: SourceStatus, hasValues = true): string | null {
  if (status === 'needs-login') return 'Sign in again with the Log in button.';
  if (status === 'stale') return 'The last values are old or have not been fetched yet.';
  if (status === 'error') return hasValues ? 'The last fetch failed; the previous values are kept.' : 'The last fetch failed and there are no values yet.';
  return null;
}

const money = (value: number, currency: string): string => {
  try {
    return new Intl.NumberFormat('en-US', { style: 'currency', currency, maximumFractionDigits: 2 }).format(value);
  } catch {
    return `${Math.round(value * 100) / 100} ${currency}`;
  }
};

/** A balance in the unit the monitor reports: usd as money, anything else as a rounded count. */
export function balanceText(balance: number | null, unit: string): string {
  if (balance === null || !Number.isFinite(balance)) return 'n/a';
  if (unit.toLowerCase() === 'usd') return money(balance, 'USD');
  return `${Math.round(balance).toLocaleString('en-US')} ${unit === 'credits' ? 'credits' : unit}`;
}

export function creditsText(credits: Credits | null): string {
  if (credits === null) return 'n/a';
  if (credits.unlimited === true) return 'Unlimited';
  return balanceText(credits.balance, credits.unit);
}

/** Tranche amounts are in minor units of the credit currency (cents for usd). */
export function minorText(minor: number, unit: string): string {
  return balanceText(minor / 100, unit);
}

export function trancheSpentMinor(t: CreditTranche): number {
  return Math.max(0, t.grantedMinor - t.remainingMinor);
}

/** The earliest expiry among reset items (or null). */
export function nextExpiry(items: Array<Pick<ResetItem, 'expiresAt'>>): string | null {
  const times = items.map((i) => i.expiresAt).filter((x): x is string => x !== null && Number.isFinite(Date.parse(x)));
  if (times.length === 0) return null;
  return times.reduce((a, b) => (Date.parse(a) <= Date.parse(b) ? a : b));
}

export function resetItemText(item: ResetItem): string {
  const parts: string[] = [];
  if (item.label) parts.push(item.label);
  else if (item.type) parts.push(item.type);
  else parts.push('Limit reset');
  if (item.total !== null && item.total > 1) parts.push(`${item.count} of ${item.total} left`);
  else if (item.count > 1) parts.push(`${item.count} left`);
  parts.push(item.status === 'available' ? 'available' : item.status);
  const expires = localDate(item.expiresAt);
  if (expires) parts.push(`expires ${expires}`);
  return parts.join(' · ');
}

/**
 * How often the view polls the HUB (never the sites: the monitor's own 5-minute cycle is unchanged): fast while a login
 * runs (to see Done), otherwise `base` (30 s in the server-page panel, 60 s on the Account usage page).
 */
export function pollIntervalMs(loginRunning: boolean, base = 30_000): number {
  return loginRunning ? 3_000 : base;
}

const REFRESH_REASON: Record<string, string> = {
  'not-signed-in': 'needs login',
  'login-in-progress': 'a login is in progress',
  pending: 'still running, check again shortly',
  'bot-challenge': 'the site showed a bot check',
  'not-authenticated': 'not signed in',
  'no-usable-org': 'no usable organization',
  'rate-limited': 'rate limited by the site',
  'target-unreachable': 'site unreachable',
  timeout: 'timed out',
  parse: 'unexpected response',
  http: 'server error',
  other: 'request failed',
};

/**
 * One plain-text line per source that did NOT simply refresh (floor hit, backoff, errors). Never a raw reason code.
 * `labelOf` turns an account id into its label; ids are never shown.
 */
export function refreshNotes(entries: RefreshEntry[], labelOf: (accountId: string) => string): string[] {
  const notes: string[] = [];
  for (const e of entries) {
    const who = `${labelOf(e.accountId)} ${sourceName(e.source)}`;
    if (e.reason === 'floor') {
      if (e.ok) notes.push(`${who}: fresh (fetched less than 60 s ago)`);
      else notes.push(`${who}: not refreshed (last attempt less than 60 s ago)`);
    } else if (e.reason === 'backoff') {
      const at = localTime(e.nextAttemptAt ?? null);
      notes.push(`${who}: waiting until ${at ?? 'the retry delay ends'}`);
    } else if (!e.ok) {
      notes.push(`${who}: ${e.reason && Object.hasOwn(REFRESH_REASON, e.reason) ? REFRESH_REASON[e.reason] : REFRESH_REASON.other}`);
    }
  }
  return notes;
}

/** A plan enum such as `claude_max_5x` as words for a chip. */
export function planText(plan: string | null): string | null {
  if (plan === null) return null;
  const words = plan.replace(/[_-]+/g, ' ').trim();
  return words === '' ? null : words;
}

// ── the overview tiles (Account usage page) ──

export interface WindowTime {
  /** Share of the window already gone, 0-100. */
  fraction: number
  elapsedMs: number
  lengthMs: number
  /** "3 h 23 min of 5 h gone", "4.2 of 7 days gone" */
  caption: string
}

export interface TileBar {
  key: string; label: string
  /** Usage bar fill (always % USED, so it can be raced against the time bar); the label for Codex adds "(M% left)". */
  fill: number
  value: string; reset: string; severity: Severity
  /** The thin time bar under it; null when the window has not started or its length is unknown. */
  time: WindowTime | null
  /** Usage is more than 10 points ahead of time: at this pace the limit is hit before the reset. */
  ahead: boolean
}

const SESSION_SECONDS = 5 * 3600;
const WEEK_SECONDS = 7 * 86400;
export const PACE_MARGIN = 10;

/** How long a limit window is: Claude session 5 h, weekly kinds 7 days, Codex from the data's own length; else unknown. */
export function windowLengthSeconds(window: Pick<UsageWindow, 'kind' | 'windowSeconds'>): number | null {
  if (typeof window.windowSeconds === 'number' && window.windowSeconds > 0) return window.windowSeconds;
  if (window.kind === 'session') return SESSION_SECONDS;
  if (window.kind === 'weekly' || window.kind === 'weekly-scoped' || window.kind === 'weekly-opus' || window.kind === 'weekly-sonnet') return WEEK_SECONDS;
  return null;
}

function lengthText(seconds: number): string {
  if (seconds >= 2 * 86400) {
    const days = Math.round((seconds / 86400) * 10) / 10;
    return `${days} days`;
  }
  const hours = seconds / 3600;
  return Number.isInteger(hours) ? `${hours} h` : `${Math.round(hours * 10) / 10} h`;
}

function elapsedText(ms: number, lengthMs: number): string {
  if (lengthMs >= 2 * 86400_000) return `${Math.round((ms / 86400_000) * 10) / 10}`;
  const minutes = Math.floor(ms / MINUTE);
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  if (h === 0) return `${m} min`;
  return m === 0 ? `${h} h` : `${h} h ${m} min`;
}

/**
 * How much of a limit window has already passed: `elapsed = length - (resetsAt - now)`, clamped to [0, length]. A reset time in
 * the past means the whole window is gone. No reset time (a session that has not started) or an unknown length: null.
 */
export function windowTime(window: Pick<UsageWindow, 'kind' | 'windowSeconds' | 'resetsAt'>, now: Date): WindowTime | null {
  if (window.resetsAt === null) return null;
  const resets = Date.parse(window.resetsAt);
  const seconds = windowLengthSeconds(window);
  if (!Number.isFinite(resets) || seconds === null) return null;
  const lengthMs = seconds * 1000;
  const elapsedMs = Math.min(lengthMs, Math.max(0, lengthMs - (resets - now.getTime())));
  const fraction = (elapsedMs / lengthMs) * 100;
  return { fraction, elapsedMs, lengthMs, caption: `${elapsedText(elapsedMs, lengthMs)} of ${lengthText(seconds)} gone` };
}

/** True when usage is more than PACE_MARGIN points ahead of the time that has passed. */
export function isAheadOfTime(usedPercent: number | null, time: WindowTime | null): boolean {
  return usedPercent !== null && time !== null && usedPercent - time.fraction > PACE_MARGIN;
}

function bar(key: string, label: string, source: SourceKind, w: UsageWindow, now: Date): TileBar {
  const time = windowTime(w, now);
  return {
    key, label, fill: clampPercent(w.usedPercent), value: percentLabel(source, w.usedPercent), reset: resetShort(w, now),
    severity: severityOf(w.usedPercent), time, ahead: isAheadOfTime(w.usedPercent, time),
  };
}

/** "4 d 23 h" / "2 h 14 min" / "now" / "not started": the countdown without the words around it. */
export function resetShort(window: Pick<UsageWindow, 'kind' | 'resetsAt'>, now: Date): string {
  const text = resetText(window, now);
  if (text === 'resetting now') return 'now';
  return text.startsWith('resets in ') ? text.slice('resets in '.length) : text;
}

const claudeTileKinds: Array<[string, string]> = [['weekly', 'Weekly'], ['weekly-scoped', 'Fable']];

/**
 * The few bars a tile shows for one source: Claude weekly / Fable (the scoped weekly limit, whatever the
 * monitor labelled it), Codex weekly as "% used (% left)". Missing windows are simply not listed.
 */
export function tileBars(source: SourceSnapshot, now: Date): TileBar[] {
  const bars: TileBar[] = [];
  if (source.source === 'claude') {
    for (const [kind, label] of claudeTileKinds) {
      const w = source.windows.find(x => x.kind === kind);
      if (w) bars.push(bar(kind, label, 'claude', w, now));
    }
  } else {
    const weekly=weeklyWindow(source);
    if(weekly)bars.push(bar('codex-0',weekly.label,'codex',weekly,now));
  }
  return bars;
}

/** Limit resets available across the account's sources, or null when no source reports any. */
export function tileResets(account: AccountSnapshot): number | null {
  const found = account.sources.filter(s => s.limitResets !== null);
  if (found.length === 0) return null;
  return found.reduce((sum, s) => sum + (s.limitResets?.available ?? 0), 0);
}

/** The Claude usage-credits balance as text for a tile, or null. */
export function tileCredits(account: AccountSnapshot): string | null {
  const s = account.sources.find(x => x.source === 'claude' && x.credits !== null) ?? account.sources.find(x => x.credits !== null);
  return s?.credits ? creditsText(s.credits) : null;
}

/** The newest successful fetch among the account's sources (ISO), or null. */
export function newestFetch(account: AccountSnapshot): string | null {
  const times = account.sources.map(s => s.fetchedAt).filter((x): x is string => x !== null && Number.isFinite(Date.parse(x)));
  if (times.length === 0) return null;
  return times.reduce((a, b) => (Date.parse(a) >= Date.parse(b) ? a : b));
}

/**
 * What to tell the user after a Remove. A saved sign-in folder that could not be deleted (even after the monitor's retry) is an
 * ERROR with the folder's name, never a quiet note: it is still a signed-in session on disk.
 */
export function removeOutcome(label: string, result: { profileDeleted: boolean; leftoverProfile: string | null }): { text: string; isError: boolean } {
  if (result.leftoverProfile !== null) {
    return {
      text: `${label} was removed, but its saved sign-in could not be deleted. It is still on this computer: delete the folder "${result.leftoverProfile}" in workspace/usage-monitor/profiles by hand.`,
      isError: true,
    };
  }
  return { text: `${label} was removed.`, isError: false };
}

// ---- "In use on this computer" marker ------------------------------------------------------------------------------------------

/** "18:20" in the viewer's time zone; null when there is no valid time. */
export function clockTime(iso: string | null): string | null {
  if (iso === null) return null;
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? null : d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

/** The pill on a card or tile: "In use · Claude Code", "In use · Codex", "In use · Claude Code + Codex"; null when neither is. */
export function activePillText(flags: ActiveFlags | undefined): string | null {
  if (!flags || (!flags.claudeCode && !flags.codex)) return null;
  return `In use · ${flags.claudeCode && flags.codex ? 'Claude Code + Codex' : flags.claudeCode ? 'Claude Code' : 'Codex'}`;
}

/** The pill's tooltip: which login it is and when the Mac's files were last checked. */
export function activePillTitle(flags: ActiveFlags | undefined, checkedAt: string | null): string | null {
  if (!flags || (!flags.claudeCode && !flags.codex)) return null;
  const both = flags.claudeCode && flags.codex;
  const who = both ? 'Claude Code and Codex use' : `${flags.claudeCode ? 'Claude Code' : 'Codex'} uses`;
  const at = clockTime(checkedAt);
  return `The login${both ? 's' : ''} ${who} on this computer right now${at ? ` (checked ${at})` : ''}`;
}

const NOTICE: Record<'unmonitored' | 'ambiguous' | 'unknown', (tool: string) => string> = {
  unmonitored: tool => `${tool} on this computer is logged in to an account that isn't monitored here.`,
  ambiguous: tool => `Couldn't tell which account ${tool} uses (matches more than one).`,
  unknown: tool => `${tool} login on this computer not detected yet.`,
};
const UNPLACED = (tool: string): string => `${tool} on this computer uses an account that isn't signed in here yet (sign in to all accounts to see which).`;

function noticeFor(tool: string, kind: ActiveKind | undefined): string | null {
  if (!kind || (kind.state !== 'unmonitored' && kind.state !== 'ambiguous' && kind.state !== 'unknown')) return null;
  if (kind.state === 'unknown' && kind.reason === 'unplaced') return UNPLACED(tool);
  return NOTICE[kind.state](tool);
}

/** One line per tool whose state is not matched or off; empty when the monitor sends no marker. */
export function activeNotices(active: MonitorActive | undefined): string[] {
  if (!active) return [];
  return [noticeFor('Claude Code', active.claudeCode), noticeFor('Codex', active.codex)].filter((x): x is string => x !== null);
}

// ---- One source of an account (the Claude and Codex sections of the page) ---------------------------------------------------

/** The pill for one source's tile: Claude Code on the Claude tile, Codex on the Codex tile. */
export function sourcePillText(flags: ActiveFlags | undefined, source: SourceKind): string | null {
  return activePillText(flags ? { claudeCode: source === 'claude' && flags.claudeCode, codex: source === 'codex' && flags.codex } : undefined);
}

export function sourcePillTitle(flags: ActiveFlags | undefined, source: SourceKind, checkedAt: string | null): string | null {
  return activePillTitle(flags ? { claudeCode: source === 'claude' && flags.claudeCode, codex: source === 'codex' && flags.codex } : undefined, checkedAt);
}

/** The accounts that have a given source switched on, in their order. */
export function accountsWith(accounts: AccountSnapshot[], source: SourceKind): AccountSnapshot[] {
  return accounts.filter(a => a.sources.some(s => s.source === source));
}

/** Limit resets available for one source, or null. */
export function sourceResets(source: SourceSnapshot): number | null {
  return source.limitResets === null ? null : source.limitResets.available;
}

/** Credits of one source as text, or null. */
export function sourceCredits(source: SourceSnapshot): string | null {
  return source.credits ? creditsText(source.credits) : null;
}
