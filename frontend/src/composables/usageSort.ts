/**
 * The Sort control of the Account usage page (W2.16): which order the account cards of a group (Claude, Codex) are in.
 *
 * Pure functions over the monitor's snapshot plus a small composable that keeps the choice per group in localStorage
 * (`mcp-hub.usage.v3.sort.claude` / `.codex`, one option id each). The order is computed from the data and the choice only:
 * the page re-sorts when a new snapshot arrives or when the user changes the option, never because the clock ticked.
 *
 * Rules (the PM's spec):
 *  - Accounts whose source needs a login, is stale or has an error are always last, among themselves by name.
 *  - Every other account is ordered by the chosen key; accounts with no value for that key come after those that have one.
 *  - Ties go to the account whose weekly reset comes sooner, then to the name, then to the monitor's order.
 *  - The in-use account is not pinned (the "In use now" summary already shows it).
 */
import { reactive } from 'vue';
import { weeklyWindow } from './usageFormat';
export { weeklyWindow } from './usageFormat';
import type { AccountSnapshot, SourceKind, SourceSnapshot, UsageWindow } from '../stores/usage';

export type SortOption = 'weekly-left' | 'next-reset' | 'session-left' | 'time-to-full' | 'name';

export const SORT_OPTIONS: Record<SourceKind, ReadonlyArray<{ id: SortOption; label: string }>> = {
  claude: [
    { id: 'weekly-left', label: 'Weekly left' },
    { id: 'next-reset', label: 'Next weekly reset' },
    { id: 'name', label: 'Name' },
  ],
  codex: [
    { id: 'weekly-left', label: 'Weekly left' },
    { id: 'next-reset', label: 'Next weekly reset' },
    { id: 'name', label: 'Name' },
  ],
};

export const DEFAULT_SORT: SortOption = 'weekly-left';
export const sortStorageKey = (service: SourceKind): string => `mcp-hub.usage.v3.sort.${service}`;

/** The option when it exists for that service, otherwise the default (a saved "session-left" means nothing for Codex). */
export function validSort(service: SourceKind, value: unknown): SortOption {
  return SORT_OPTIONS[service].find((o) => o.id === value)?.id ?? DEFAULT_SORT;
}

// ---- keys -------------------------------------------------------------------------------------------------------------------

const finite = (iso: string | null | undefined): number | null => {
  if (iso === null || iso === undefined) return null;
  const t = Date.parse(iso);
  return Number.isFinite(t) ? t : null;
};

/** Needs a login, is stale or has an error: its numbers are not current, so it never ranks among the readable accounts. */
export const isUnreadable = (source: SourceSnapshot): boolean => source.status === 'needs-login' || source.status === 'stale' || source.status === 'error';

const leftOf = (w: UsageWindow | undefined): number | null => (w && w.usedPercent !== null ? Math.max(0, 100 - w.usedPercent) : null);

/** Percent left of the session; a session that has not started (no reset time) counts as 100% left. */
function sessionLeft(source: SourceSnapshot): number | null {
  const w = source.windows.find((x) => x.kind === 'session');
  if (!w) return null;
  return w.resetsAt === null ? 100 : leftOf(w);
}

/**
 * Hours until the weekly limit reaches 100% at the 24 h pace (the longer forecast; 12 h when 24 h has no data).
 * Flat (no increase) is the longest (Infinity), already at 100% the shortest (-Infinity); no data is null.
 */
function hoursToFull(w: UsageWindow | undefined, snapshotMs: number): number | null {
  if (!w) return null;
  if (w.usedPercent !== null && w.usedPercent >= 100) return -Infinity;
  const eta = w.pace?.longer?.eta;
  if (!eta) return null;
  if (eta.state === 'reached') return -Infinity;
  if (eta.state === 'flat') return Infinity;
  const at = eta.state === 'eta' ? finite(eta.at) : null;
  return at === null ? null : (at - snapshotMs) / 3_600_000;
}

interface Row { account: AccountSnapshot; order: number; name: string; unreadable: boolean; weeklyReset: number | null; value: number | null }

/** The number each option ranks by, and the direction (+1 = smaller first, -1 = larger first). */
function valueOf(option: SortOption, source: SourceSnapshot, weeklyReset: number | null, snapshotMs: number): number | null {
  switch (option) {
    case 'weekly-left': return leftOf(weeklyWindow(source));
    case 'next-reset': return weeklyReset;
    case 'session-left': return source.source === 'claude' ? sessionLeft(source) : null;
    case 'time-to-full': return hoursToFull(weeklyWindow(source), snapshotMs);
    case 'name': return null;
  }
}
const DIRECTION: Record<SortOption, 1 | -1> = { 'weekly-left': -1, 'next-reset': 1, 'session-left': -1, 'time-to-full': -1, name: 1 };

const byName = (a: string, b: string): number => a.localeCompare(b, undefined, { sensitivity: 'base', numeric: true }) || (a < b ? -1 : a > b ? 1 : 0);
/** Ascending with a missing value last. */
const byOptional = (a: number | null, b: number | null): number => (a === null ? (b === null ? 0 : 1) : b === null ? -1 : a === b ? 0 : a < b ? -1 : 1);

/**
 * The accounts of one service in the chosen order. `snapshotAt` is the time of the data (the snapshot's generation time), not the
 * wall clock, so the result only changes when the data or the option does. Accounts without that service's source are left out.
 */
export function sortAccounts(accounts: readonly AccountSnapshot[], service: SourceKind, option: SortOption, snapshotAt: Date): AccountSnapshot[] {
  const snapshotMs = Number.isFinite(snapshotAt.getTime()) ? snapshotAt.getTime() : 0;
  const rows: Row[] = [];
  accounts.forEach((account, order) => {
    const source = account.sources.find((s) => s.source === service);
    if (!source) return;
    const weeklyReset = finite(weeklyWindow(source)?.resetsAt);
    rows.push({ account, order, name: account.label, unreadable: isUnreadable(source), weeklyReset, value: valueOf(validSort(service, option), source, weeklyReset, snapshotMs) });
  });
  const opt = validSort(service, option);
  rows.sort((a, b) => {
    if (a.unreadable !== b.unreadable) return a.unreadable ? 1 : -1;
    if (a.unreadable) return byName(a.name, b.name) || a.order - b.order;
    let c = 0;
    if (opt !== 'name') {
      c = byOptional(a.value === null ? null : DIRECTION[opt] * a.value, b.value === null ? null : DIRECTION[opt] * b.value);
      // -Infinity * -1 = Infinity compares fine; two equal infinities are a tie (the subtraction would give NaN, so compare, never subtract)
    } else c = byName(a.name, b.name);
    return c || byOptional(a.weeklyReset, b.weeklyReset) || byName(a.name, b.name) || a.order - b.order;
  });
  return rows.map((r) => r.account);
}

// ---- the choice -------------------------------------------------------------------------------------------------------------

export function readSort(storage: Pick<Storage, 'getItem'> | null, service: SourceKind): SortOption {
  if (!storage) return DEFAULT_SORT;
  try {
    return validSort(service, storage.getItem(sortStorageKey(service)));
  } catch {
    return DEFAULT_SORT;
  }
}

/** False when the browser refuses (private mode): the choice then lives in memory for this page view only. */
export function writeSort(storage: Pick<Storage, 'setItem'> | null, service: SourceKind, option: SortOption): boolean {
  if (!storage) return false;
  try {
    storage.setItem(sortStorageKey(service), option);
    return true;
  } catch {
    return false;
  }
}

function browserStorage(): Storage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

/** One option per group, restored from localStorage; an unknown or missing value is the default. */
export function useUsageSort(storage: Storage | null = browserStorage()) {
  const state = reactive<Record<SourceKind, SortOption>>({ claude: readSort(storage, 'claude'), codex: readSort(storage, 'codex') });
  function set(service: SourceKind, value: unknown): void {
    state[service] = validSort(service, value);
    writeSort(storage, service, state[service]);
  }
  return { state, set };
}
