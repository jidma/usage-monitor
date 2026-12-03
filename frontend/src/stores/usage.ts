/**
 * Account-usage store (`usage-monitor` capability).
 *
 * Owns the dashboard's view of the monitor's snapshot and the four actions the hub relays
 * (`/api/servers/:id/usage` and `.../refresh`, `.../login`, `.../login/finish`, `.../login/cancel`). The panel
 * (`UsageMonitorPanel.vue`) owns the polling timer; this store owns the state and the rules:
 *
 *  - `reachable` is false when the hub says the monitor is down or refuses it (502/503) or the hub itself cannot be
 *    reached; the last snapshot is kept so the panel can show it as stale beside the "unreachable" notice;
 *  - while any login is running (`loginRunning`) every other action is refused here too, not only disabled in the UI;
 *  - error texts shown to the user are the hub's fixed messages (or the monitor's fixed ones passed through), never a
 *    raw exception text.
 *
 * Types are local mirrors of servers/usage-monitor/src/model/snapshot.ts (AD-11: per-store types, no shared module).
 */
import { defineStore } from 'pinia';
import { computed, ref } from 'vue';
import { ApiError, apiFetch } from '../api/client';

export type SourceKind = 'claude' | 'codex';
export interface PlanRow {id:string;provider:SourceKind;name:string;reportedId:string|null;priceUsdMonthly:number|null;usageMultiplier:number|null;confidence:'official'|'reported'|'not published';source:string;asOf?:string}
export interface PlanMap {asOf:string;base:Record<SourceKind,string>;plans:PlanRow[]}
export type PlanRefs=Partial<Record<SourceKind,string>>;
export type SourceStatus = 'ok' | 'high' | 'limit-hit' | 'needs-login' | 'stale' | 'error';
export type AuthState = 'unknown' | 'login-required' | 'login-in-progress' | 'expired' | 'authenticated';
export type WindowKind =
  | 'session' | 'weekly' | 'weekly-scoped' | 'weekly-opus' | 'weekly-sonnet' | 'codex-primary' | 'codex-secondary' | 'other';

export type PaceHorizon = '1h' | '6h' | '12h' | '24h';

/** What one rate means for the limit: when 100% would be reached "if this pace continued without a reset". */
export interface PaceEta {
  /** eta: a finish time; flat: the rate is 0; none: not enough data for this rate; reached: usage is already 100%. */
  state: 'eta' | 'flat' | 'none' | 'reached';
  at: string | null;
  relation: 'before' | 'after' | 'at' | null;
}

/** One of the two forecasts shown side by side: the recent one (1 h pace) and the longer one (24 h pace, else 12 h). */
export interface Forecast {
  horizon: PaceHorizon;
  /** true = a shorter horizon than 24 h (the longer forecast on 12 h): the page labels it. */
  fallback: boolean;
  rate: number;
  eta: PaceEta;
  hoursToFull: number | null;
}

/** Consumption speed of a limit window (points per hour over the last 1 / 6 / 12 / 24 h; null = not enough data) and the forecasts. */
export interface WindowPace {
  r1h: number | null;
  r6h: number | null;
  r12h: number | null;
  r24h: number | null;
  /** One forecast per rate (the Details view lists all four). */
  eta: Record<PaceHorizon, PaceEta>;
  recent: Forecast | null;
  /** null = neither 24 h nor 12 h has enough data, or the window is a session (a day-long pace says nothing about 5 h). */
  longer: Forecast | null;
}

export interface ProviderEstimate extends PaceEta {
  accountId: string | null; label: string | null; horizon: PaceHorizon | null; fallback?: boolean; relationGapHours?: number | null; rate: number | null;
  usedPercent: number | null; resetsAt: string | null; reason: 'active-unknown' | 'stale' | 'reset-due' | 'no-history' | null;
}
/** Pool view from the monitor (W2.148); the page computes the same numbers itself from the accounts. */
export interface PoolView {
  usedPercent: number | null; timeGonePercent: number | null; verdict: 'ahead' | 'on-pace' | 'behind' | null; resetsAvailable: number | null;
  empty: {state: 'eta' | 'flat' | 'none'; at: string | null; horizon: PaceHorizon | null};
}
/** W2.150: the monitor's pace grades, 7-day forecast and both-out (the page only renders them). */
export type PaceGrade = 'ok' | 'low' | 'idle' | 'none';
export interface PaceQuality {
  hours: number; rate: number | null; grade: PaceGrade; why: string | null; range: [number, number] | null; uncertainty: number | null;
  pointsSeen: number; stepPoints: number; minCoverage: number; notMeasured: string[];
}
export interface IntervalJson { from: string; to: string; hours: number }
export interface UnusedJson { accountId: string; label: string; points: number; at: string }
export interface WeekRowJson {
  order: number; accountId: string; label: string; /** The account in use on this computer (card order only). Absent on an older monitor. */ inUseNow?: boolean; usedPercent: number; leftPoints: number; fullPoints: number;
  refillAt: string | null; weekNotStarted: boolean; weekStartsAt: string | null; assumedRefilled: boolean;
  inUse: {from: string; to: string; hours: number; pointsUsed: number; leftAtStart: number; leftAtEnd: number; endsBy: 'empty' | 'refill' | 'horizon' | 'switch'; limitReset?: boolean}[];
  refills: {at: string; unusedPoints: number; refillsToPoints: number}[];
  states: {state: 'in-use' | 'waiting' | 'empty'; from: string; to: string}[];
  firstInUseAt: string | null; firstEmptyAt: string | null;
}
export interface ForecastAtJson {
  /** Positive = hours out; negative = extra work hours that fit in the seven-day forecast. */
  outMinusSpareHours?: number | null;
  rate: number;
  /** CARD order (in-use account first, then soonest refill). Page only: the MCP tool omits `weekView` and `popupOnly`. */
  weekView?: {order: string; limitResets: string; assumptionText: string; rows: WeekRowJson[]};
  withoutResets: {out: IntervalJson[]; outHours: number; renewsUnused: UnusedJson[]; renewsUnusedTotal: number; renewsUnusedCoversUntil?: string; renewsUnusedCapped?: boolean};
  withResets: {out: IntervalJson[]; outHours: number; resetsUsed: number};
  /** PLAN order = least waste, whoever is in use: ONLY the Suggested plan popup reads this (`out`/`weekView`/`withResets` are absent on an older monitor). */
  popupOnly?: {order?: 'least-waste'; useNow: {accountId: string; label: string; until: string; points: number} | null; out?: IntervalJson[]; weekView?: WeekRowJson[]; withResets?: {out: IntervalJson[]; outHours: number}; limitResetsApplied: {accountId: string; label: string; at: string; expiresAt: string}[]; weekViewWithResets: WeekRowJson[] | null; renewsUnusedWithResets: UnusedJson[]; limitResetPointsLeft: UnusedJson[]};
}
export interface ForecastAccountJson {
  accountId: string; label: string; plan: string; multiplier: number; usedPercent: number; leftPoints: number; fullPoints: number;
  refillAt: string | null; weekNotStarted: boolean; assumedRefilled: boolean; readingAgeSec: number; weeklyLimitResetExpiresAt: string[]; otherResets: number;
}
export interface ProviderForecastJson {
  /** The account the card's forecast drains first (in use on this computer); null/absent = plain least-waste order. */
  inUseFirst?: {accountId: string; label: string} | null;
  asOf: string; horizonEnd: string;
  leftNow: {points: number; fullPoints: number; accounts: number};
  noOutBelow: {withoutResets: number; withResets: number};
  limitResets: {weekly: number; weeklyFirstExpiresAt: string | null; otherCount: number};
  leftOut: {accountId: string; label: string; reason: string}[];
  accounts: ForecastAccountJson[];
  byHorizon: Record<PaceHorizon, ForecastAtJson | null>;
}
export type PairJson = {state: 'unknown'; missing: ('claude' | 'codex')[]} | {state: 'known'; withoutResets: IntervalJson[]; withResets: IntervalJson[]};
export interface BothOutJson {
  default: {claude: PaceHorizon | null; codex: PaceHorizon | null};
  current: PairJson;
  byPair: Record<PaceHorizon, Record<PaceHorizon, PairJson>>;
  needsAtLeast: {claude: {withoutResets: number; withResets: number}; codex: {withoutResets: number; withResets: number}};
}
export interface CurrentAccountEmpty {
  state: 'eta' | 'empty' | 'idle' | 'unreliable' | 'unavailable' | 'refills-first';
  accountId: string | null; label: string | null; horizon: PaceHorizon; rate: number | null; pointsLeft: number | null;
  hoursToEmpty: number | null; at: string | null; resetsAt: string | null; text: string; tooltip: string;
}
/** W2.164: the provider's pace over the last 7 days (hourly, 6 h rolling, the pace tabs' rules); a null rate is a gap in the readings. */
export interface PacePointJson { t: string; rate: number | null; grade: PaceGrade }
export interface PaceMarkerJson { t: string; kind: 'refill' | 'limit-reset'; accountId: string; label: string }
export interface PaceHistory { asOf: string; from: string; to: string; stepHours: number; windowHours: number; points: PacePointJson[]; markers: PaceMarkerJson[]; byDay?: {day: string; hours: number; rate: number | null; grade: PaceGrade}[] }
export type PacePoint = PacePointJson;
export interface ProviderPace {
  paceHistory?: PaceHistory;
  currentAccountEmpty?: Record<PaceHorizon, CurrentAccountEmpty>;
  paceQuality?: Record<PaceHorizon, PaceQuality>; defaultHorizon?: PaceHorizon | null; fastestHorizon?: PaceHorizon | null; forecast?: ProviderForecastJson;
  rateUnit?: 'base-plan-points-per-hour'; historyWeightPolicy?: 'current-configured-multipliers'; unconfirmedPlanIds?: string[];
  asOf: string; rates: Record<PaceHorizon, number | null>;
  balances?: {current: {remainingPoints: number|null; totalPoints: number|null}; pool: {remainingPoints: number|null; totalPoints: number|null}};
  shares?: Record<PaceHorizon, {currentPercentPerHour: number|null; poolPercentPerHour: number|null}>;
  accountCount: number; estimate: ProviderEstimate; pool?: PoolView;
}

/** Which of an account's two sources are on (at least one is). */
export interface SourceFlags { claude: boolean; codex: boolean }

export interface UsageWindow {
  kind: WindowKind;
  label: string;
  scope: string | null;
  usedPercent: number | null;
  resetsAt: string | null;
  windowSeconds: number | null;
  severity: string | null;
  active: boolean | null;
  /** From the monitor's history; absent on an older monitor. */
  pace?: WindowPace | null;
}

export interface ResetItem {
  type: string | null;
  label: string | null;
  status: 'available' | 'redeemed' | 'expired' | 'other';
  count: number;
  total: number | null;
  grantedAt: string | null;
  expiresAt: string | null;
  redeemedAt: string | null;
  usableNow: boolean | null;
  clears: string[];
}

export interface LimitResets {
  available: number;
  applicableNow: number | null;
  items?: ResetItem[];
  history30d?: ResetItem[] | null;
  nextExpiresAt?: string | null;
  eligible: boolean | null;
  atLimit: boolean | null;
  cooldownUntil: string | null;
  asOf: string;
}

export interface CreditTranche {
  grantedMinor: number;
  remainingMinor: number;
  grantedAt: string | null;
  expiresAt: string | null;
  scopeKind: string | null;
}

export interface Credits {
  balance: number | null;
  unit: string;
  unlimited: boolean | null;
  hasCredits: boolean | null;
  overageLimitReached: boolean | null;
  nextExpiresAt: string | null;
  autoReload?: boolean | null;
  tranches?: CreditTranche[];
  approxMessages?: { local: [number, number] | null; cloud: [number, number] | null } | null;
  asOf: string;
}

export interface ClaudeDetails {
  breakdown: { key: string; label: string; percent: number }[] | null;
  breakdownAsOf: string | null;
  extraUsage: {
    enabled: boolean | null; monthlyLimit: number | null; usedCredits: number | null; utilization: number | null;
    currency: string | null; spendLimitReached: boolean | null; userDisabled: boolean | null;
  } | null;
  spend: {
    usedMinor: number | null; exponent: number | null; currency: string | null; limitMinor: number | null;
    percent: number | null; enabled: boolean | null;
  } | null;
}

export interface SourceSnapshot {
  accountId: string;
  source: SourceKind;
  status: SourceStatus;
  auth: AuthState;
  loginInProgress: boolean;
  plan: string | null;
  windows: UsageWindow[];
  limitResets: LimitResets | null;
  credits: Credits | null;
  claude?: ClaudeDetails;
  fetchedAt: string | null;
  attemptedAt: string | null;
  nextAttemptAt: string | null;
  lastError: { category: string; at: string; detail: string } | null;
  warnings: string[];
}

/** The "in use on this computer" marker: booleans, state words and our own account ids only (never an id from a site or a file). */
export type ActiveState = 'matched' | 'unmonitored' | 'ambiguous' | 'unknown' | 'off';
export interface ActiveKind {
  state: ActiveState;
  accountId: string | null;
  /** Only on 'unknown': the Mac's login was read but cannot be placed while some accounts are signed out. */
  reason?: 'unplaced';
  restored?: true;
}
export interface ActiveFlags { claudeCode: boolean; codex: boolean }
export interface MonitorActive { claudeCode: ActiveKind; codex: ActiveKind; checkedAt: string | null }

export interface NextReset { accountId: string; label: string; resetsAt: string | null; needsLogin: boolean }
export type NextResets = Record<SourceKind, NextReset[]>;

export interface AccountSnapshot {
  planRefs?: PlanRefs;
  id: string;
  label: string;
  /** the owner's usage notes for the account (plain text, advice for agents, never enforced); null or absent = none. */
  notes?: string | null;
  status: SourceStatus;
  sources: SourceSnapshot[];
  /** Absent from a monitor that does not have the marker yet: then nothing is shown. */
  activeOnThisMac?: ActiveFlags;
}

export interface UsageSnapshot {
  generatedAt: string;
  monitor: {
    planMap?: PlanMap;
    intervalSec: number;
    chromeVersion: string | null;
    lastCycle: { startedAt: string; finishedAt: string; durationMs: number } | null;
    nextCycleAt: string | null;
    login?: { accountId: string; startedAt: string } | null;
    loginInProgress?: boolean;
    activeOnThisMac?: MonitorActive;
    /** W2.163: who uses the watched Codex login when it is not this computer's own ~/.codex ("other tools"); absent/null = the Mac's own CLI. */
    codexInUseBy?: string | null;
    /** Per service, the accounts in the order their weekly window resets next (absent on an older monitor). */
    nextResets?: NextResets;
    providerPace?: Record<SourceKind, ProviderPace>;
    bothOut?: BothOutJson | null;
    /** A Chrome update signed two or more Claude cards out and they are not signed in again; absent or null = none (an older monitor). */
    chromeUpdate?: { from: string; to: string; at: string; accounts: string[]; message: string } | null;
  };
  accounts: AccountSnapshot[];
}

/** One "Switch" sign-in (the CLI's own login, run on this computer by the monitor): the link to open, a device code or a code field, the state. */
export type SwitchState = 'starting' | 'switching' | 'needs-you' | 'waiting-for-browser' | 'waiting-for-code' | 'done' | 'error' | 'cancelled';
export interface SwitchView {
  switchId: string;
  service: SourceKind;
  accountId: string;
  state: SwitchState;
  /** The sanitized CLI sign-in link, also available when Chrome opens automatically. */
  url: string | null;
  deviceCode: string | null;
  acceptsCode: boolean;
  acceptsCallback?: boolean;
  /** "Show window" makes sense now (the monitor works headless). */
  canShowWindow: boolean;
  message: string;
  startedAt: string;
  expiresAt: string;
  finishedAt: string | null;
  /** Codex sign-in into the account's own folder (this computer's Codex login is not changed). */
  usageOnly?: boolean;
}
export const switchActive = (s: SwitchView | null): boolean => s !== null && (['starting', 'switching', 'needs-you', 'waiting-for-browser', 'waiting-for-code'] as string[]).includes(s.state);

export interface RefreshEntry {
  accountId: string;
  source: SourceKind;
  ok: boolean;
  reason?: string;
  nextAttemptAt?: string;
}

const UNREACHABLE = 'Could not reach the usage monitor.';

export const useUsageStore = defineStore('usage', () => {
  const snapshot = ref<UsageSnapshot | null>(null);
  const loaded = ref(false);
  const reachable = ref(true);
  const loadError = ref<string | null>(null);
  const actionError = ref<string | null>(null);
  /** The action in flight, or null. Only one runs at a time. */
  const busy = ref<'refresh' | 'login' | 'finish' | 'cancel' | 'add' | 'edit' | null>(null);
  const busyAccountId = ref<string | null>(null);
  /** The service a refresh is limited to (null = the whole account, or everything). */
  const busySource = ref<SourceKind | null>(null);
  const lastRefresh = ref<RefreshEntry[]>([]);
  /** The "Switch" sign-in the dialog shows (null = none), and the last refusal for it. */
  const switchView = ref<SwitchView | null>(null);
  const switchError = ref<string | null>(null);
  let version = 0;

  const loginAccountId = computed<string | null>(() => {
    const s = snapshot.value;
    if (!s) return null;
    if (s.monitor.login) return s.monitor.login.accountId;
    return s.accounts.find(a => a.sources.some(x => x.loginInProgress))?.id ?? null;
  });
  const loginRunning = computed(() => loginAccountId.value !== null);

  const base = (_serverId: string) => '/v1';

  /** A message the user may read: the hub's fixed text, else a generic one. */
  function messageOf(e: unknown): { text: string; unreachable: boolean } {
    if (e instanceof ApiError) {
      return { text: e.message, unreachable: e.status === 502 || e.status === 503 };
    }
    return { text: UNREACHABLE, unreachable: true };
  }

  async function fetchSnapshot(serverId: string, signal?: AbortSignal): Promise<void> {
    const mine = ++version;
    try {
      const data = await apiFetch<UsageSnapshot>(`${base(serverId)}/snapshot`, { cache: 'no-store', signal });
      if (mine !== version) return;
      snapshot.value = data;
      reachable.value = true;
      loadError.value = null;
    } catch (e) {
      if (mine !== version || signal?.aborted) return;
      const { text, unreachable } = messageOf(e);
      reachable.value = !unreachable;
      loadError.value = text;
    } finally {
      if (mine === version) loaded.value = true;
    }
  }

  async function post<T>(serverId: string, route: string, body: Record<string, string | boolean | SourceFlags | PlanRefs>): Promise<T | null> {
    actionError.value = null;
    try {
      const out = await apiFetch<T>(`${base(serverId)}${route}`, { method: 'POST', body: JSON.stringify(body) });
      reachable.value = true;
      return out;
    } catch (e) {
      const { text, unreachable } = messageOf(e);
      actionError.value = text;
      if (unreachable) { reachable.value = false; loadError.value = text; }
      return null;
    }
  }

  /** Manual refresh of everything, or one account. Refused while a login runs. */
  async function refresh(serverId: string, accountId?: string, source?: SourceKind): Promise<void> {
    if (busy.value !== null || loginRunning.value) return;
    busy.value = 'refresh';
    busyAccountId.value = accountId ?? null;
    busySource.value = accountId && source ? source : null;
    try {
      const out = await post<{ refreshed: RefreshEntry[]; snapshot: UsageSnapshot }>(serverId, '/refresh', accountId ? (source ? { accountId, source } : { accountId }) : {});
      if (out) {
        ++version;
        snapshot.value = out.snapshot;
        lastRefresh.value = out.refreshed;
      }
    } finally {
      busy.value = null;
      busyAccountId.value = null;
      busySource.value = null;
    }
  }

  /** Open the login window for one account (on this computer the hub's monitor runs on). Refused while a login runs. */
  async function startLogin(serverId: string, accountId: string, source?: SourceKind): Promise<void> {
    if (busy.value !== null || loginRunning.value) return;
    busy.value = 'login';
    busyAccountId.value = accountId;
    try {
      const out = await post<{ started: boolean }>(serverId, '/login', { accountId, ...(source ? { source } : {}) });
      if (out) await fetchSnapshot(serverId);
    } finally {
      busy.value = null;
      busyAccountId.value = null;
    }
  }

  /** Start the CLI's own sign-in for a service (on this computer the monitor runs on). Returns whether it started; the refusal is in `switchError`. */
  async function startSwitch(serverId: string, service: SourceKind, accountId: string, deviceAuth = false, usageOnly = false): Promise<boolean> {
    switchError.value = null;
    try {
      switchView.value = await apiFetch<SwitchView>(`${base(serverId)}/switch`, { method: 'POST', body: JSON.stringify({ service, accountId, ...(deviceAuth ? { deviceAuth: true } : {}), ...(usageOnly ? { usageOnly: true } : {}) }) });
      reachable.value = true;
      return true;
    } catch (e) {
      switchError.value = messageOf(e).text;
      return false;
    }
  }

  /** Ask for the current state of the sign-in (the dialog polls this while it is running). */
  async function pollSwitch(serverId: string): Promise<void> {
    const current = switchView.value;
    if (!current || !switchActive(current)) return;
    try {
      const next = await apiFetch<SwitchView>(`${base(serverId)}/switch/${encodeURIComponent(current.switchId)}`, { cache: 'no-store' });
      if (switchView.value?.switchId === next.switchId) switchView.value = next;
    } catch (e) {
      switchError.value = messageOf(e).text;
    }
  }

  /** Send the code the sign-in page showed (Claude). Returns whether the monitor took it; a refusal is in `switchError`. */
  async function sendSwitchCode(serverId: string, code: string): Promise<boolean> {
    const current = switchView.value;
    if (!current) return false;
    switchError.value = null;
    try {
      switchView.value = await apiFetch<SwitchView>(`${base(serverId)}/switch/${encodeURIComponent(current.switchId)}/code`, { method: 'POST', body: JSON.stringify({ code }) });
      return true;
    } catch (e) {
      switchError.value = messageOf(e).text;
      return false;
    }
  }

  /** Complete this CLI session with the callback address from another device. */
  async function sendSwitchCallback(serverId: string, address: string): Promise<boolean> {
    const current = switchView.value;
    if (!current || !current.acceptsCallback || !switchActive(current)) return false;
    switchError.value = null;
    try {
      const next = await apiFetch<SwitchView>(`${base(serverId)}/switch/${encodeURIComponent(current.switchId)}/callback`, { method: 'POST', body: JSON.stringify({ address }) });
      if (switchView.value?.switchId === next.switchId && (switchActive(switchView.value) || !switchActive(next))) switchView.value = next;
      return true;
    } catch (e) { switchError.value = messageOf(e).text; return false; }
  }

  async function showSwitchWindow(serverId: string): Promise<void> {
    const current = switchView.value;
    if (!current || !switchActive(current)) return;
    switchError.value = null;
    try {
      const next = await apiFetch<SwitchView>(`${base(serverId)}/switch/${encodeURIComponent(current.switchId)}/window`, { method: 'POST', body: '{}' });
      if (switchView.value?.switchId === next.switchId) switchView.value = next;
    } catch (e) {
      switchError.value = messageOf(e).text;
    }
  }

  /** End the sign-in (the dialog's Cancel, and closing it while it runs). Never throws. */
  async function cancelSwitch(serverId: string): Promise<void> {
    const current = switchView.value;
    if (!current || !switchActive(current)) return;
    try {
      const next = await apiFetch<SwitchView>(`${base(serverId)}/switch/${encodeURIComponent(current.switchId)}/cancel`, { method: 'POST', body: '{}' });
      if (switchView.value?.switchId === next.switchId) switchView.value = next;
    } catch {
      /* the monitor ends the command by itself after 10 minutes */
    }
  }

  function leaveSwitch(): void {
    switchView.value = null;
    switchError.value = null;
  }

  /**
   * Create an account (the monitor picks its id) and, at once, open its sign-in window. Returns whether the account was
   * created; a failure of the login start afterwards is shown as an error but the account stays (it can be signed in with
   * its Log in button). Refused while a login runs.
   */
  async function addAccount(serverId: string, label: string, sources: SourceFlags, notes?: string, planRefs?: PlanRefs): Promise<boolean> {
    if (busy.value !== null || loginRunning.value) return false;
    busy.value = 'add';
    busyAccountId.value = null;
    let created: { id: string } | null = null;
    try {
      created = await post<{ id: string; label: string; sources: SourceFlags; notes: string | null }>(serverId, '/accounts', { label, sources, ...(notes ? { notes } : {}), ...(planRefs ? {planRefs} : {}) });
      if (created) await fetchSnapshot(serverId);
    } finally {
      busy.value = null;
    }
    if (!created) return false;
    if (sources.claude) await startLogin(serverId, created.id, 'claude');
    return true;
  }

  /** Rename an account and/or switch its Claude and Codex sources on or off. Refused while a login runs. */
  async function updateAccount(serverId: string, accountId: string, patch: { planRefs?: PlanRefs; label?: string; sources?: Partial<SourceFlags>; /** '' or null removes the notes */ notes?: string | null }): Promise<boolean> {
    if (busy.value !== null || loginRunning.value) return false;
    busy.value = 'edit';
    busyAccountId.value = accountId;
    try {
      actionError.value = null;
      try {
        await apiFetch(`${base(serverId)}/accounts/${encodeURIComponent(accountId)}`, { method: 'PATCH', body: JSON.stringify(patch) });
        reachable.value = true;
      } catch (e) {
        const { text, unreachable } = messageOf(e);
        actionError.value = text;
        if (unreachable) { reachable.value = false; loadError.value = text; }
        return false;
      }
      await fetchSnapshot(serverId);
      return true;
    } finally {
      busy.value = null;
      busyAccountId.value = null;
    }
  }

  /**
   * Remove an account and its saved sign-in (the panel asks for confirmation first). Returns null when refused or failed
   * (the reason is in `actionError`), else whether the profile folder was deleted. Refused here while a login runs.
   */
  async function removeAccount(serverId: string, accountId: string): Promise<{ profileDeleted: boolean; leftoverProfile: string | null } | null> {
    if (busy.value !== null || loginRunning.value) return null;
    busy.value = 'edit';
    busyAccountId.value = accountId;
    try {
      actionError.value = null;
      let result: { removed: boolean; profileDeleted: boolean; leftoverProfile?: string };
      try {
        result = await apiFetch<{ removed: boolean; profileDeleted: boolean; leftoverProfile?: string }>(`${base(serverId)}/accounts/${encodeURIComponent(accountId)}`, { method: 'DELETE' });
        reachable.value = true;
      } catch (e) {
        const { text, unreachable } = messageOf(e);
        actionError.value = text;
        if (unreachable) { reachable.value = false; loadError.value = text; }
        return null;
      }
      await fetchSnapshot(serverId);
      return { profileDeleted: result.profileDeleted === true, leftoverProfile: typeof result.leftoverProfile === 'string' ? result.leftoverProfile : null };
    } finally {
      busy.value = null;
      busyAccountId.value = null;
    }
  }

  async function endLogin(serverId: string, action: 'finish' | 'cancel'): Promise<void> {
    if (busy.value !== null) return;
    const accountId = loginAccountId.value;
    busy.value = action;
    busyAccountId.value = accountId;
    try {
      const out = await post<{ ok: boolean }>(serverId, `/login/${action}`, accountId ? { accountId } : {});
      if (out) await fetchSnapshot(serverId);
    } finally {
      busy.value = null;
      busyAccountId.value = null;
    }
  }

  function reset(): void {
    ++version;
    snapshot.value = null;
    loaded.value = false;
    reachable.value = true;
    loadError.value = null;
    actionError.value = null;
    lastRefresh.value = [];
    switchView.value = null;
    switchError.value = null;
    busy.value = null;
    busyAccountId.value = null;
  }

  return {
    snapshot, loaded, reachable, loadError, actionError, busy, busyAccountId, busySource, lastRefresh, switchView, switchError,
    loginAccountId, loginRunning,
    fetchSnapshot, refresh, startLogin, addAccount, updateAccount, removeAccount,
    startSwitch, pollSwitch, sendSwitchCode, sendSwitchCallback, showSwitchWindow, cancelSwitch, leaveSwitch,
    finishLogin: (serverId: string) => endLogin(serverId, 'finish'),
    cancelLogin: (serverId: string) => endLogin(serverId, 'cancel'),
    reset,
  };
});
