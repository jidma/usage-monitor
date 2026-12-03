<script setup lang="ts">
/**
 * Account usage panel (`usage-monitor` capability, architecture §12).
 *
 * One card per monitored account. Each source (Claude, Codex) shows its usage bars, reset countdowns, the limit resets
 * available (with the next expiry), usage credits, the plan, when it was fetched and why a fetch failed. Claude is shown
 * as "% used", Codex as "% used (% left)", each limit with a pace line (speed over 1 h, 6 h, 12 h). The buttons are Refresh (all / one account) and Log in / Done / Cancel; while a login
 * is running every other button is disabled. Nothing here shows an id: only account labels and source names.
 *
 * Two layouts: `panel` (default; the feature panel on the server page, polls every 30 s) and `page` (the top-level Account usage
 * page: an overview grid of tiles on top, the detailed cards collapsed below, polls the hub every 60 s). Both poll only the hub;
 * the monitor's own 5-minute cycle is unchanged. While a login runs both poll every 3 s. State and actions live in `stores/usage.ts`; the display rules in
 * `composables/usageFormat.ts`.
 */
import { computed, nextTick, onMounted, onUnmounted, reactive, ref, watch } from 'vue';
import { useUsageStore } from '../stores/usage';
import UsageAccountsView from './UsageAccountsView.vue';
import UsageSwitchDialog from './UsageSwitchDialog.vue';
import { limitView } from '../composables/usageCards';
import type { AccountSnapshot, SourceSnapshot, UsageWindow, PlanRefs } from '../stores/usage';
import {
  accountsWith, activeNotices, activePillText, activePillTitle, ageText, balanceText, barFill, creditsText, localDate, localTime, minorText, nextExpiry, percentLabel, planText, pollIntervalMs,
  refreshNotes, removeOutcome, resetItemText, resetText, severityOf, sourceName, statusHint, statusLabel, trancheSpentMinor,
} from '../composables/usageFormat';

const props = withDefaults(defineProps<{ serverId: string; layout?: 'panel' | 'page' }>(), { layout: 'panel' });
const isPage = computed(() => props.layout === 'page');
const usage = useUsageStore();

const now = ref(new Date());
const expanded = reactive(new Set<string>());
let mounted = false;
let pollTimer: ReturnType<typeof setTimeout> | null = null;
let tickTimer: ReturnType<typeof setInterval> | null = null; // the time bars and countdowns advance every minute with no fetch
let controller: AbortController | null = null;

const accounts = computed<AccountSnapshot[]>(() => usage.snapshot?.accounts ?? []);
const loginRunning = computed(() => usage.loginRunning);
const anyBusy = computed(() => usage.busy !== null);
const labelOf = (accountId: string): string => accounts.value.find(a => a.id === accountId)?.label ?? 'Account';
const notes = computed(() => refreshNotes(usage.lastRefresh, labelOf));
const lastCycleAge = computed(() => ageText(usage.snapshot?.monitor.lastCycle?.finishedAt ?? null, now.value));
const nextCycle = computed(() => localTime(usage.snapshot?.monitor.nextCycleAt ?? null));
const activeCheckedAt = computed(() => usage.snapshot?.monitor.activeOnThisMac?.checkedAt ?? null);
const activeLines = computed(() => activeNotices(usage.snapshot?.monitor.activeOnThisMac));
const loginLabel = computed(() => (usage.loginAccountId ? labelOf(usage.loginAccountId) : null));

function sectionKey(account: AccountSnapshot, source: SourceSnapshot, section: string): string {
  return `${account.id}:${source.source}:${section}`;
}
function isOpen(key: string): boolean { return expanded.has(key); }
function toggle(key: string): void {
  if (expanded.has(key)) expanded.delete(key); else expanded.add(key);
}

function clearPoll(): void {
  if (pollTimer) clearTimeout(pollTimer);
  pollTimer = null;
}

async function load(): Promise<void> {
  clearPoll();
  controller?.abort();
  controller = new AbortController();
  await usage.fetchSnapshot(props.serverId, controller.signal);
  now.value = new Date();
  schedule();
}

function schedule(): void {
  clearPoll();
  if (!mounted) return;
  pollTimer = setTimeout(() => void load(), pollIntervalMs(usage.loginRunning, isPage.value ? 60_000 : 30_000));
}

async function act(run: () => Promise<void>): Promise<void> {
  clearPoll();
  await run();
  now.value = new Date();
  schedule();
}

// ── add / edit account ──
const LABEL_MAX = 40;
const dialog = ref<{ mode: 'add' } | { mode: 'edit'; accountId: string } | null>(null);
const formLabel = ref('');
const formClaude = ref(true);
const formCodex = ref(false);
const formNotes = ref('');
const formPlanRefs=ref<PlanRefs>({});
const planMap=computed(()=>usage.snapshot?.monitor.planMap);
const planOptions=(kind:'claude'|'codex')=>planMap.value?.plans.filter(p=>p.provider===kind)??[];
const formError = ref<string | null>(null);
const NOTES_MAX = 2000;
const notesCount = computed(() => [...formNotes.value].length);
const notesProblem = computed<string | null>(() => (notesCount.value > NOTES_MAX ? `Use at most ${NOTES_MAX} characters.` : null));

const hasSource = (account: AccountSnapshot, source: 'claude' | 'codex'): boolean => account.sources.some(s => s.source === source);
const sourcesProblem = computed<string | null>(() => (formClaude.value || formCodex.value ? null : 'Choose at least one: Claude or Codex.'));
const saving = computed(() => usage.busy === 'add' || usage.busy === 'edit');
const labelProblem = computed<string | null>(() => {
  const label = formLabel.value.trim();
  if (label.length === 0) return 'Enter a name for the account.';
  if (label.length > LABEL_MAX) return `Use at most ${LABEL_MAX} characters.`;
  return null;
});

function openAdd(): void {
  dialog.value = { mode: 'add' };
  formPlanRefs.value={claude:'',codex:''};
  formLabel.value = '';
  formClaude.value = true;
  formCodex.value = false;
  formNotes.value = '';
  formError.value = null;
}

function openEdit(account: AccountSnapshot): void {
  dialog.value = { mode: 'edit', accountId: account.id };
  formPlanRefs.value={claude:'',codex:'',...account.planRefs};
  formLabel.value = account.label;
  formClaude.value = hasSource(account, 'claude');
  formCodex.value = hasSource(account, 'codex');
  formNotes.value = account.notes ?? '';
  formError.value = null;
}

function closeDialog(): void {
  if (saving.value) return;
  dialog.value = null;
}

async function save(): Promise<void> {
  const d = dialog.value;
  if (!d || labelProblem.value || sourcesProblem.value || notesProblem.value) { formError.value = labelProblem.value ?? sourcesProblem.value ?? notesProblem.value; return; }
  const label = formLabel.value.trim();
  formError.value = null;
  clearPoll();
  let ok = false;
  if (d.mode === 'add') {
    ok = await usage.addAccount(props.serverId, label, { claude: formClaude.value, codex: formCodex.value }, formNotes.value.trim(),formPlanRefs.value);
  } else {
    const account = accounts.value.find(a => a.id === d.accountId);
    const patch: { planRefs?:PlanRefs; label?: string; sources?: { claude: boolean; codex: boolean }; notes?: string } = {};
    if(account && JSON.stringify(formPlanRefs.value)!==JSON.stringify({claude:'',codex:'',...account.planRefs})) patch.planRefs={claude:formPlanRefs.value.claude??'',codex:formPlanRefs.value.codex??''};
    if (account && label !== account.label) patch.label = label;
    if (account && (formClaude.value !== hasSource(account, 'claude') || formCodex.value !== hasSource(account, 'codex'))) patch.sources = { claude: formClaude.value, codex: formCodex.value };
    if (account && formNotes.value.trim() !== (account.notes ?? '').trim()) patch.notes = formNotes.value.trim(); // '' removes the notes
    ok = Object.keys(patch).length === 0 ? true : await usage.updateAccount(props.serverId, d.accountId, patch);
  }
  now.value = new Date();
  schedule();
  if (ok) dialog.value = null;
  else formError.value = usage.actionError; // the dialog stays open with the reason
}

// ── switch: sign Claude Code / Codex in to this account with the CLI's own login (the dialog shows the link) ──
const switching = ref<{ accountId: string; service: 'claude' | 'codex'; usageOnly: boolean } | null>(null);
const switchAccount = computed(() => accounts.value.find(a => a.id === switching.value?.accountId) ?? null);
function openSwitch(accountId: string, service: 'claude' | 'codex', usageOnly = false): void {
  switching.value = { accountId, service, usageOnly: usageOnly && service === 'codex' };
}

// ── remove account (behind a plain confirm dialog) ──
const removing = ref<AccountSnapshot | null>(null);
const removeNote = ref<{ text: string; isError: boolean } | null>(null);

// ── dialog focus: moved into the dialog when it opens, kept inside it with Tab, and put back where it came from when it closes ──
let opener: HTMLElement | null = null;
const FOCUSABLE = 'button:not(:disabled), input:not(:disabled), [href], select, textarea, [tabindex]:not([tabindex="-1"])';
function trapTab(e: KeyboardEvent): void {
  const box = (e.currentTarget as HTMLElement | null);
  if (!box) return;
  const items = [...box.querySelectorAll<HTMLElement>(FOCUSABLE)];
  if (items.length === 0) return;
  const first = items[0];
  const last = items[items.length - 1];
  const active = document.activeElement;
  if (e.shiftKey && active === first) { e.preventDefault(); last.focus(); }
  else if (!e.shiftKey && active === last) { e.preventDefault(); first.focus(); }
}
watch(() => [dialog.value !== null, removing.value !== null], async ([formOpen, removeOpen], [wasForm, wasRemove]) => {
  const open = formOpen || removeOpen;
  const wasOpen = wasForm || wasRemove;
  if (open && !wasOpen) {
    opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    await nextTick();
    document.querySelector<HTMLElement>('.dialog input[type="text"], .dialog .panel-btn')?.focus();
  } else if (!open && wasOpen) {
    const target = opener;
    opener = null;
    await nextTick();
    if (target && document.contains(target)) target.focus();
  }
});


function askRemove(account: AccountSnapshot): void {
  removing.value = account;
}

function cancelRemove(): void {
  if (usage.busy === 'edit') return;
  removing.value = null;
}

async function confirmRemove(): Promise<void> {
  const account = removing.value;
  if (!account) return;
  clearPoll();
  const result = await usage.removeAccount(props.serverId, account.id);
  now.value = new Date();
  schedule();
  removing.value = null;
  if (result) {
    forgetBlocks(account.id);
    removeNote.value = removeOutcome(account.label, result);
  }
}

// ── collapsible blocks: every account card and every source block inside it, ALL collapsed until opened. The state is kept
// per block (one set of keys) while the page stays open; it is not persisted. Tiles open their card. ──
const cardEls = new Map<string, HTMLElement>();
const accountKey = (account: AccountSnapshot): string => `a:${account.id}`;
const sourceKey = (account: AccountSnapshot, source: SourceSnapshot): string => `s:${account.id}:${source.source}`;
const showDetails = (account: AccountSnapshot): boolean => expanded.has(accountKey(account));
const showSource = (account: AccountSnapshot, source: SourceSnapshot): boolean => expanded.has(sourceKey(account, source));
function toggleDetails(account: AccountSnapshot): void { toggle(accountKey(account)); }
function openAccount(account: AccountSnapshot): void {
  expanded.add(accountKey(account));
  for (const s of account.sources) expanded.add(sourceKey(account, s));
}
function expandAll(): void { for (const a of accounts.value) openAccount(a); }
function forgetBlocks(accountId: string): void {
  for (const key of [...expanded]) if (key.startsWith(`a:${accountId}`) || key.startsWith(`s:${accountId}:`) || key.startsWith(`${accountId}:`)) expanded.delete(key);
}
async function selectTile(account: AccountSnapshot): Promise<void> {
  openAccount(account); // the card and its Claude / Codex blocks
  await nextTick();
  cardEls.get(account.id)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
}
function setCardEl(account: AccountSnapshot, el: unknown): void {
  if (el instanceof HTMLElement) cardEls.set(account.id, el); else cardEls.delete(account.id);
}
/** The pace lines of one window for the server-page cards, worded as on the Account usage page (recent and longer forecast, or the note). */

const refreshAll = () => act(() => usage.refresh(props.serverId));
const refreshOne = (account: AccountSnapshot) => act(() => usage.refresh(props.serverId, account.id));
const accountById = (id: string): AccountSnapshot | undefined => accounts.value.find(a => a.id === id);
const refreshSource = (id: string, source: 'claude' | 'codex') => act(() => usage.refresh(props.serverId, id, source));
const logInById = (id: string, source: 'claude' | 'codex') => { const a = accountById(id); if (a) void logIn(a, source); };
const editById = (id: string) => { const a = accountById(id); if (a) openEdit(a); };
const removeById = (id: string) => { const a = accountById(id); if (a) askRemove(a); };
// One polite announcement for what the user just did (a refresh, a failed action); polling never changes it.
const liveText = computed(() => [...notes.value, usage.actionError ?? ''].filter(x => x !== '').join('. '));
const logIn = (account: AccountSnapshot, source?: 'claude' | 'codex') => {
  const kind = source ?? account.sources[0]?.source;
  if (kind === 'codex') { openSwitch(account.id, 'codex', true); return Promise.resolve(); }
  return act(() => usage.startLogin(props.serverId, account.id, kind));
};
const done = () => act(() => usage.finishLogin(props.serverId));
const cancel = () => act(() => usage.cancelLogin(props.serverId));

function isLoginAccount(account: AccountSnapshot): boolean { return usage.loginAccountId === account.id; }

function busyText(account: AccountSnapshot, what: 'refresh' | 'login'): boolean {
  return usage.busy === what && (usage.busyAccountId === account.id);
}

function dotClass(status: string): string {
  return `dot dot-${status}`;
}

function windowSeverity(w: { usedPercent: number | null }): string {
  return `fill fill-${severityOf(w.usedPercent)}`;
}

/** Earliest expiry among the limit resets (the full snapshot lists them; a compact one carries the date directly). */
function resetsExpiry(source: SourceSnapshot): string | null {
  const r = source.limitResets;
  if (!r) return null;
  return nextExpiry(r.items ?? [{ expiresAt: r.nextExpiresAt ?? null }]);
}

function extraLines(source: SourceSnapshot): string[] {
  const c = source.claude;
  if (!c) return [];
  const lines: string[] = [];
  const e = c.extraUsage;
  if (e && e.enabled === true) {
    const used = e.usedCredits !== null ? balanceText(e.usedCredits / 100, e.currency?.toLowerCase() ?? 'usd') : null;
    const limit = e.monthlyLimit !== null ? balanceText(e.monthlyLimit / 100, e.currency?.toLowerCase() ?? 'usd') : null;
    lines.push(`Extra usage: ${used ?? 'n/a'}${limit ? ` of ${limit}` : ''}${e.utilization !== null ? ` (${Math.round(e.utilization)}%)` : ''}${e.spendLimitReached ? ' · limit reached' : ''}`);
  }
  const s = c.spend;
  if (s && s.enabled === true && s.usedMinor !== null) {
    const unit = (s.currency ?? 'usd').toLowerCase();
    const factor = 10 ** (s.exponent ?? 2);
    lines.push(`Spend: ${balanceText(s.usedMinor / factor, unit)}${s.limitMinor !== null ? ` of ${balanceText(s.limitMinor / factor, unit)}` : ''}${s.percent !== null ? ` (${Math.round(s.percent)}%)` : ''}`);
  }
  return lines;
}

// After a login ends, fetch that account once so it shows real values instead of waiting for the next scheduled check.
// A cancelled or failed login leaves every source signed out, which is skipped (nothing to fetch). The refresh waits
// until the store is idle: the Done/Cancel request that ended the login is still "busy" when the snapshot changes.
let loginSeenFor: string | null = null;
watch([() => usage.loginAccountId, () => usage.busy], ([accountId, busy]) => {
  if (accountId !== null) { loginSeenFor = accountId; return; }
  if (loginSeenFor === null || busy !== null) return;
  const account = accounts.value.find(a => a.id === loginSeenFor);
  loginSeenFor = null;
  if (account && account.sources.some(s => s.auth === 'authenticated')) void refreshOne(account);
});

watch(() => props.serverId, () => {
  usage.reset();
  expanded.clear();
  void load();
});

onMounted(() => {
  mounted = true;
  void load();
  tickTimer = setInterval(() => { now.value = new Date(); }, 60_000);
});

onUnmounted(() => {
  mounted = false;
  clearPoll();
  if (tickTimer) clearInterval(tickTimer);
  controller?.abort();
});
</script>

<template>
  <section class="usage-panel" :aria-labelledby="isPage ? undefined : 'usage-title'">
    <UsageAccountsView
      v-if="isPage" :now="now" :live-text="liveText"
      @add="openAdd" @refresh-all="refreshAll" @refresh="(id, source) => refreshSource(id, source)" @login="(id, source) => logInById(id, source)" @edit="(id) => editById(id)" @switch="openSwitch"
      @remove="(id) => removeById(id)" @done="done" @cancel="cancel" @retry="load"
    />
    <template v-else>
    <div class="panel-header">
      <component :is="isPage ? 'h1' : 'h2'" id="usage-title" class="panel-title">Account usage</component>
      <div class="header-actions">
        <span v-if="lastCycleAge" class="meta">checked {{ lastCycleAge }}</span>
        <button v-if="accounts.length > 0" class="panel-btn" type="button" @click="expanded.clear()">Collapse all</button>
        <button v-if="accounts.length > 0" class="panel-btn" type="button" @click="expandAll">Expand all</button>
        <button
          class="panel-btn" type="button"
          :disabled="anyBusy || loginRunning || !usage.reachable"
          :title="loginRunning ? 'Disabled while a login is running' : 'Add another account and sign in to it'"
          @click="openAdd"
        >Add account</button>
        <button
          class="panel-btn" type="button"
          :disabled="anyBusy || loginRunning || !usage.reachable || accounts.length === 0"
          :title="loginRunning ? 'Disabled while a login is running' : undefined"
          @click="refreshAll"
        >{{ usage.busy === 'refresh' && usage.busyAccountId === null ? 'Refreshing...' : 'Refresh all' }}</button>
      </div>
    </div>

    <div class="panel-body">
      <p v-if="!usage.loaded" class="empty-state">Loading usage...</p>

      <div v-if="usage.loaded && !usage.reachable" class="unreachable" role="alert">
        <strong>Account usage is unavailable.</strong>
        <span>{{ usage.loadError }}</span>
        <span class="meta">Keep the application window open. Restart start.bat if the monitor has stopped.</span>
        <button class="panel-btn" type="button" @click="load">Try again</button>
        <span v-if="accounts.length > 0" class="meta">Showing the last values received.</span>
      </div>

      <p v-if="usage.actionError" class="panel-error" role="alert">{{ usage.actionError }}</p>
      <p v-if="removeNote" :class="removeNote.isError ? 'panel-error' : 'notes-line'" :role="removeNote.isError ? 'alert' : 'status'">{{ removeNote.text }} <button class="link-btn" type="button" @click="removeNote = null">Dismiss</button></p>

      <div v-if="loginRunning" class="login-banner" role="status">
        <span>
          A sign-in window is open on this computer<template v-if="loginLabel"> for <strong>{{ loginLabel }}</strong></template>.
          Sign in there, then quit Chrome or press Done. Other buttons are disabled until it ends.
        </span>
      </div>

      <ul v-if="notes.length > 0" class="notes" aria-label="Last refresh">
        <li v-for="note in notes" :key="note">{{ note }}</li>
      </ul>

      <ul v-if="activeLines.length > 0" class="active-notice" aria-label="In use on this computer" data-testid="active-notice">
        <li v-for="line in activeLines" :key="line">{{ line }}</li>
      </ul>

      <p v-if="usage.loaded && usage.reachable && accounts.length === 0" class="empty-state">
        No accounts are configured in the usage monitor.
      </p>

      <div v-for="account in accounts" :key="account.id" :ref="(el) => setCardEl(account, el)" class="account-card">
        <div class="account-head">
          <button class="block-toggle" type="button" :aria-expanded="showDetails(account)" :aria-label="`${showDetails(account) ? 'Collapse' : 'Expand'} ${account.label}`" @click="toggleDetails(account)">
            <span class="chevron" :class="{ open: showDetails(account) }" aria-hidden="true">▸</span>
            <span class="account-name">{{ account.label }}</span>
            <span class="badge" :class="`badge-${account.status}`">{{ statusLabel(account.status) }}</span>
          </button>
          <span class="badge-slot" data-slot="in-use"><span v-if="activePillText(account.activeOnThisMac)" class="in-use-pill" :title="activePillTitle(account.activeOnThisMac, activeCheckedAt) ?? undefined">{{ activePillText(account.activeOnThisMac) }}</span></span>
          <span class="spacer" />
          <template v-if="isLoginAccount(account)">
            <button class="panel-btn primary" type="button" :disabled="usage.busy === 'finish'" @click="done">Done</button>
            <button class="panel-btn" type="button" :disabled="usage.busy === 'cancel'" @click="cancel">Cancel</button>
          </template>
          <template v-else>
            <button
              class="panel-btn" type="button"
              :disabled="anyBusy || loginRunning || !usage.reachable"
              :title="loginRunning ? 'Disabled while a login is running' : 'Rename this account or turn Codex on or off'"
              @click="openEdit(account)"
            >Edit</button>
            <button
              class="panel-btn" type="button"
              :disabled="anyBusy || loginRunning || !usage.reachable"
              :title="loginRunning ? 'Disabled while a login is running' : undefined"
              @click="refreshOne(account)"
            >{{ busyText(account, 'refresh') ? 'Refreshing...' : 'Refresh' }}</button>
            <button
              class="panel-btn" type="button"
              :disabled="anyBusy || loginRunning || !usage.reachable"
              :title="loginRunning ? 'Another login is running' : 'Opens a sign-in window on this computer'"
              @click="logIn(account)"
            >{{ busyText(account, 'login') ? 'Opening...' : 'Log in' }}</button>
            <button
              class="panel-btn danger" type="button"
              :disabled="anyBusy || loginRunning || !usage.reachable"
              :title="loginRunning ? 'Disabled while a login is running' : 'Remove this account and its saved sign-in'"
              @click="askRemove(account)"
            >Remove</button>
          </template>
        </div>

        <template v-if="showDetails(account)">
        <div v-for="source in account.sources" :key="source.source" class="source">
          <button class="source-head block-toggle" type="button" :aria-expanded="showSource(account, source)" :aria-label="`${showSource(account, source) ? 'Collapse' : 'Expand'} ${sourceName(source.source)}`" @click="toggle(sourceKey(account, source))">
            <span class="chevron" :class="{ open: showSource(account, source) }" aria-hidden="true">▸</span>
            <span :class="dotClass(source.status)" aria-hidden="true" />
            <span class="source-name">{{ sourceName(source.source) }}</span>
            <span class="badge small" :class="`badge-${source.status}`">{{ statusLabel(source.status) }}</span>
            <span v-if="planText(source.plan)" class="chip">{{ planText(source.plan) }}</span>
            <span class="spacer" />
            <span class="meta" :title="localTime(source.fetchedAt) ?? undefined">
              {{ source.fetchedAt ? `fetched ${ageText(source.fetchedAt, now)}` : 'not fetched yet' }}
            </span>
          </button>
          <template v-if="showSource(account, source)">

          <p v-if="source.loginInProgress" class="hint">Login in progress...</p>
          <p v-else-if="statusHint(source.status, source.fetchedAt !== null)" class="hint">{{ statusHint(source.status, source.fetchedAt !== null) }}</p>
          <p v-if="source.lastError && source.status !== 'needs-login'" class="hint warn">
            Last attempt failed: {{ source.lastError.detail }}<template v-if="source.nextAttemptAt"> · retry after {{ localTime(source.nextAttemptAt) }}</template>
          </p>

          <ul v-if="source.windows.length > 0" class="bars">
            <li v-for="(w, i) in source.windows.filter(w=>w.kind!=='session'&&w.windowSeconds!==18000)" :key="i" class="bar-row">
              <div class="bar-label">
                <span>{{ w.label }}</span>
                <span class="bar-value">{{ percentLabel(source.source, w.usedPercent) }}</span>
              </div>
              <div
                class="bar" role="progressbar" :aria-label="`${sourceName(source.source)} ${w.label}`"
                :aria-valuenow="Math.round(barFill(source.source, w.usedPercent))" aria-valuemin="0" aria-valuemax="100"
              >
                <div :class="windowSeverity(w)" :style="{ width: `${barFill(source.source, w.usedPercent)}%` }" />
              </div>
              <div class="bar-reset">{{ resetText(w, now) }}</div>
            </li>
          </ul>
          <p v-else-if="source.status !== 'needs-login'" class="meta">No usage windows yet.</p>

          <div v-if="source.limitResets" class="line">
            <span class="line-label">Limit resets</span>
            <span>
              {{ source.limitResets.available }} available<template v-if="resetsExpiry(source)"> · next expires {{ localDate(resetsExpiry(source)) }}</template>
            </span>
            <button
              v-if="(source.limitResets.items?.length ?? 0) > 0 || (source.limitResets.history30d?.length ?? 0) > 0"
              class="link-btn" type="button" :aria-expanded="isOpen(sectionKey(account, source, 'resets'))"
              @click="toggle(sectionKey(account, source, 'resets'))"
            >{{ isOpen(sectionKey(account, source, 'resets')) ? 'Hide' : 'Details' }}</button>
          </div>
          <div v-if="source.limitResets && isOpen(sectionKey(account, source, 'resets'))" class="detail">
            <ul v-if="(source.limitResets.items?.length ?? 0) > 0" class="plain">
              <li v-for="(item, i) in source.limitResets.items" :key="i">{{ resetItemText(item) }}</li>
            </ul>
            <template v-if="(source.limitResets.history30d?.length ?? 0) > 0">
              <div class="detail-title">History, last 30 days</div>
              <ul class="plain">
                <li v-for="(item, i) in source.limitResets.history30d" :key="i">{{ resetItemText(item) }}</li>
              </ul>
            </template>
          </div>

          <div v-if="source.credits" class="line">
            <span class="line-label">Usage credits</span>
            <span>{{ creditsText(source.credits) }}<template v-if="source.credits.nextExpiresAt"> · next expires {{ localDate(source.credits.nextExpiresAt) }}</template></span>
            <button
              v-if="(source.credits.tranches?.length ?? 0) > 0"
              class="link-btn" type="button" :aria-expanded="isOpen(sectionKey(account, source, 'credits'))"
              @click="toggle(sectionKey(account, source, 'credits'))"
            >{{ isOpen(sectionKey(account, source, 'credits')) ? 'Hide' : 'Details' }}</button>
          </div>
          <table v-if="source.credits && isOpen(sectionKey(account, source, 'credits')) && (source.credits.tranches?.length ?? 0) > 0" class="tranches">
            <thead><tr><th>Granted</th><th>Spent</th><th>Remaining</th><th>Expires</th></tr></thead>
            <tbody>
              <tr v-for="(t, i) in source.credits.tranches" :key="i">
                <td>{{ minorText(t.grantedMinor, source.credits.unit) }}</td>
                <td>{{ minorText(trancheSpentMinor(t), source.credits.unit) }}</td>
                <td>{{ minorText(t.remainingMinor, source.credits.unit) }}</td>
                <td>{{ localDate(t.expiresAt) ?? 'no expiry' }}</td>
              </tr>
            </tbody>
          </table>

          <div v-for="(text, i) in extraLines(source)" :key="`x${i}`" class="line"><span>{{ text }}</span></div>

          <template v-if="source.claude?.breakdown && source.claude.breakdown.length > 0">
            <div class="line">
              <span class="line-label">Usage by product</span>
              <button class="link-btn" type="button" :aria-expanded="isOpen(sectionKey(account, source, 'breakdown'))" @click="toggle(sectionKey(account, source, 'breakdown'))">
                {{ isOpen(sectionKey(account, source, 'breakdown')) ? 'Hide' : 'Show' }}
              </button>
            </div>
            <ul v-if="isOpen(sectionKey(account, source, 'breakdown'))" class="bars compact">
              <li v-for="row in source.claude.breakdown" :key="row.key" class="bar-row">
                <div class="bar-label"><span>{{ row.label }}</span><span class="bar-value">{{ Math.round(row.percent) }}%</span></div>
                <div class="bar small"><div class="fill fill-ok" :style="{ width: `${Math.min(100, Math.max(0, row.percent))}%` }" /></div>
              </li>
            </ul>
          </template>

          <ul v-if="source.warnings.length > 0" class="warnings">
            <li v-for="w in source.warnings" :key="w">{{ w }}</li>
          </ul>
          </template>
        </div>
        </template>
      </div>

      <p v-if="nextCycle" class="meta footer">Next automatic check around {{ nextCycle }}.</p>
    </div>

    </template>

    <div v-if="removing" class="dialog-backdrop" @click.self="cancelRemove">
      <div class="dialog" role="alertdialog" aria-modal="true" aria-labelledby="usage-remove-title" @keydown.esc="cancelRemove" @keydown.tab="trapTab">
        <h3 id="usage-remove-title">Remove account</h3>
        <p class="hint">Remove {{ removing.label }}? This signs the monitor out of this account and deletes its saved sign-in. Your account itself is not affected.</p>
        <p v-if="removing.sources.length > 1" class="hint" data-testid="remove-scope">This removes the whole account, both {{ removing.sources.map(s => sourceName(s.source)).join(' and ') }}.</p>
        <div class="dialog-actions">
          <button class="panel-btn" type="button" :disabled="usage.busy === 'edit'" @click="cancelRemove">Cancel</button>
          <button class="panel-btn danger" type="button" :disabled="usage.busy === 'edit'" @click="confirmRemove">{{ usage.busy === 'edit' ? 'Removing...' : 'Remove account' }}</button>
        </div>
      </div>
    </div>

    <div v-if="dialog" class="dialog-backdrop" @click.self="closeDialog">
      <form class="dialog" role="dialog" aria-modal="true" aria-labelledby="usage-dialog-title" @submit.prevent="save" @keydown.esc="closeDialog" @keydown.tab="trapTab">
        <h3 id="usage-dialog-title">{{ dialog.mode === 'add' ? 'Add an account' : 'Edit account' }}</h3>
        <label class="field">
          <span>Name</span>
          <input v-model="formLabel" type="text" :maxlength="LABEL_MAX + 20" autocomplete="off" placeholder="For example: Work" autofocus />
        </label>
        <fieldset class="field sources">
          <legend>What this account has</legend>
          <label class="check">
            <input v-model="formClaude" type="checkbox" name="source-claude" />
            <span>Claude</span>
          </label>
          <label class="check">
            <input v-model="formCodex" type="checkbox" name="source-codex" />
            <span>Codex</span>
          </label>
        </fieldset>
        <template v-if="planMap">
          <label v-for="kind in (['claude','codex'] as const).filter(k=>k==='claude'?formClaude:formCodex)" :key="kind" class="field">
            <span>{{kind==='codex'?'Codex':'Claude'}} plan override (optional)</span>
            <select v-model="formPlanRefs[kind]" :name="`${kind}-plan`"><option value="">Automatic (detected plan)</option><option v-for="plan in planOptions(kind)" :key="plan.id" :value="plan.id">{{plan.name}} · ${{plan.priceUsdMonthly??'unknown'}}/mo · {{plan.usageMultiplier??'unknown'}}× quota{{plan.confidence==='reported'?' (Reported)':plan.confidence==='not published'?' (Unconfirmed)':''}}</option></select>
          </label>
          <p class="hint">Automatic uses the detected plan. Override only if needed; disagreements are shown on the card. Prices do not set quota.</p>
        </template>
        <label class="field notes-field">
          <span>Notes (optional)</span>
          <textarea v-model="formNotes" name="notes" rows="5" autocomplete="off" spellcheck="true" aria-describedby="usage-notes-hint usage-notes-count" placeholder="For example: Last resort. Keep it under about 50% weekly."></textarea>
          <span id="usage-notes-count" class="notes-count" :class="{ over: notesProblem }" aria-live="polite">{{ notesCount }} / {{ NOTES_MAX }}</span>
        </label>
        <p id="usage-notes-hint" class="hint">Plain text. Agents that check usage are shown it as advice; nothing enforces it. No links, email addresses or ids.</p>
        <p v-if="dialog.mode === 'add' && sourcesProblem" class="hint">Tick Claude, Codex or both to continue.</p>
        <p v-else-if="dialog.mode === 'add'" class="hint">
          For Claude, a Chrome window opens after adding the account: sign in, then close it. For Codex, use Sign in on the new Codex card to sign in through the CLI.
        </p>
        <p v-else class="hint">
          Turning a source on adds it to this account; you then sign in to it with Log in. Turning it off hides it. Your sign-in and history are kept.
        </p>
        <p v-if="formError || (labelProblem && formLabel.length > 0) || sourcesProblem || notesProblem" class="panel-error" role="alert">{{ formError ?? labelProblem ?? sourcesProblem ?? notesProblem }}</p>
        <div class="dialog-actions">
          <button class="panel-btn" type="button" :disabled="saving" @click="closeDialog">Cancel</button>
          <button class="panel-btn primary" type="submit" :disabled="saving || labelProblem !== null || sourcesProblem !== null || notesProblem !== null">
            {{ saving ? 'Saving...' : dialog.mode === 'add' ? 'Add and sign in' : 'Save' }}
          </button>
        </div>
      </form>
    </div>
    <UsageSwitchDialog
      v-if="isPage && switching && switchAccount" :server-id="serverId" :account-id="switching.accountId" :service="switching.service" :usage-only="switching.usageOnly"
      :label="switchAccount.label" :notes="switchAccount.notes ?? null" @close="switching = null"
    />
  </section>
</template>

<style scoped>
.usage-panel { flex-shrink: 0; border-bottom: 1px solid #0f3460; }
.panel-header { flex-wrap: wrap; display: flex; justify-content: space-between; align-items: center; padding: 8px 16px; background: #16213e; border-bottom: 1px solid #0f3460; gap: 8px; }
.panel-header h2, .panel-header h1 { margin: 0; font-size: 13px; font-weight: 600; color: #aaa; text-transform: uppercase; letter-spacing: 0.5px; }
.header-actions { display: flex; align-items: center; gap: 10px; }
.panel-body { min-width: 0; padding: 10px 16px; background: #0d1117; display: flex; flex-direction: column; gap: 10px; }
.empty-state { margin: 0; color: #8b949e; font-size: 12px; }
.meta { color: #8b949e; font-size: 11px; }
.footer { margin: 0; }
.panel-error { margin: 0; padding: 6px 10px; color: #f85149; background: #1c1014; border: 1px solid #3d1418; border-radius: 4px; font-size: 11px; }
.unreachable { display: flex; flex-direction: column; align-items: flex-start; gap: 6px; padding: 10px 12px; color: #f0c674; background: #1d1a0f; border: 1px solid #4a3f12; border-radius: 6px; font-size: 12px; line-height: 1.5; }
.login-banner { padding: 8px 12px; color: #79c0ff; background: #0d1b2e; border: 1px solid #1f4e79; border-radius: 6px; font-size: 12px; line-height: 1.5; }
.notes { margin: 0; padding: 6px 10px 6px 24px; color: #c9d1d9; background: #161b22; border: 1px solid #30363d; border-radius: 4px; font-size: 11px; }
.account-card { padding: 10px 12px; background: #161b22; border: 1px solid #30363d; border-radius: 6px; min-width: 0; display: flex; flex-direction: column; gap: 10px; }
.account-head { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.account-name { font-size: 14px; font-weight: 600; color: #e6edf3; }
.spacer { flex: 1; }
.source { padding: 8px 10px; background: #0d1117; border: 1px solid #21262d; border-radius: 5px; display: flex; flex-direction: column; gap: 6px; }
.source-head { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.source-name { font-size: 12px; font-weight: 600; color: #c9d1d9; }
.dot { width: 8px; height: 8px; border-radius: 50%; background: #6e7681; display: inline-block; }
.dot-ok { background: #3fb950; }
.dot-high { background: #d29922; }
.dot-limit-hit, .dot-error { background: #f85149; }
.dot-needs-login { background: #a371f7; }
.dot-stale { background: #6e7681; }
.badge { padding: 1px 8px; border-radius: 10px; font-size: 11px; font-weight: 600; background: #21262d; color: #c9d1d9; }
.badge.small { font-size: 10px; padding: 0 6px; }
.badge-ok { background: #12301c; color: #3fb950; }
.badge-high { background: #3a2c0b; color: #d29922; }
.badge-limit-hit, .badge-error { background: #3d1418; color: #f85149; }
.badge-needs-login { background: #2a1a4a; color: #a371f7; }
.badge-stale { background: #21262d; color: #8b949e; }
.chip { padding: 1px 7px; border-radius: 4px; font-size: 10px; color: #8b949e; border: 1px solid #30363d; }
.hint { margin: 0; font-size: 11px; color: #8b949e; line-height: 1.4; }
.hint.warn { color: #d29922; }
.bars { margin: 0; padding: 0; list-style: none; display: flex; flex-direction: column; gap: 7px; }
.bars.compact { gap: 4px; padding-left: 10px; }
.bar-row { display: flex; flex-direction: column; gap: 2px; }
.bar-label { display: flex; justify-content: space-between; font-size: 12px; color: #c9d1d9; }
.bar-value { color: #8b949e; font-variant-numeric: tabular-nums; }
.bar { height: 8px; background: #21262d; border-radius: 4px; overflow: hidden; }
.bar.small { height: 5px; }
.fill { height: 100%; border-radius: 4px; transition: width 0.3s; }
.fill-ok { background: #3fb950; }
.fill-high { background: #d29922; }
.fill-limit { background: #f85149; }
.bar-reset { font-size: 11px; color: #8b949e; }
.line { display: flex; align-items: baseline; gap: 8px; flex-wrap: wrap; font-size: 12px; color: #c9d1d9; }
.line-label { color: #8b949e; min-width: 96px; }
.detail { padding: 6px 10px; background: #161b22; border: 1px solid #21262d; border-radius: 4px; font-size: 11px; color: #c9d1d9; }
.detail-title { margin-top: 6px; color: #8b949e; font-weight: 600; }
.plain { margin: 0; padding-left: 16px; display: flex; flex-direction: column; gap: 2px; }
.tranches { border-collapse: collapse; font-size: 11px; color: #c9d1d9; }
.tranches th { text-align: left; color: #8b949e; font-weight: 600; padding: 2px 14px 2px 0; }
.tranches td { padding: 2px 14px 2px 0; font-variant-numeric: tabular-nums; }
.warnings { margin: 0; padding-left: 16px; font-size: 11px; color: #d29922; }
.panel-btn { display: inline-flex; align-items: center; justify-content: center; background: #0f3460; border: 1px solid #1a4a7a; color: #c9d1d9; padding: 4px 9px; border-radius: 4px; cursor: pointer; font-size: 11px; line-height: 1.25; }
.panel-btn:hover:not(:disabled) { background: #1a4a7a; color: #fff; }
.panel-btn:disabled { opacity: 0.5; cursor: not-allowed; }
.panel-btn.primary { background: #1f6f3a; border-color: #2ea043; color: #fff; }
.dialog-backdrop { position: fixed; inset: 0; background: rgba(1, 4, 9, 0.7); display: flex; align-items: center; justify-content: center; z-index: 50; }
.dialog { box-sizing:border-box; max-height:calc(100dvh - 32px); overflow-y:auto; width: min(420px, 92vw); display: flex; flex-direction: column; gap: 12px; padding: 16px 18px; background: #161b22; border: 1px solid #30363d; border-radius: 8px; color: #c9d1d9; }
.dialog h3 { margin: 0; font-size: 15px; color: #e6edf3; }
.field { display: flex; flex-direction: column; gap: 4px; font-size: 12px; }
.field input[type='text'] { background: #0d1117; border: 1px solid #30363d; border-radius: 4px; color: #e6edf3; padding: 6px 8px; font-size: 13px; }
.field input[type='text']:focus { outline: 1px solid #58a6ff; }
.field textarea { background: #0d1117; border: 1px solid #30363d; border-radius: 4px; color: #e6edf3; padding: 6px 8px; font: inherit; font-size: 13px; line-height: 1.4; resize: vertical; min-height: 72px; max-height: 260px; white-space: pre-wrap; }
.field textarea:focus { outline: 1px solid #58a6ff; }
.notes-count { align-self: flex-end; color: #8b949e; font-variant-numeric: tabular-nums; }
.notes-count.over { color: #ff9393; }
.check { display: flex; align-items: center; gap: 8px; font-size: 13px; }
.dialog select{min-width:0;width:100%;background:#0d1117;color:#c9d1d9;border:1px solid #30363d;padding:6px;border-radius:5px}
.dialog-actions { flex-shrink:0; display: flex; justify-content: flex-end; gap: 8px; }
.panel-btn.danger { background: #3d1418; border-color: #5a1d22; color: #f85149; }
.panel-btn.danger:hover:not(:disabled) { background: #5a1d22; color: #fff; }
.panel-title { margin: 0; font-size: 13px; font-weight: 600; color: #aaa; text-transform: uppercase; letter-spacing: 0.5px; }
.notes-line { margin: 0; padding: 6px 10px; color: #c9d1d9; background: #161b22; border: 1px solid #30363d; border-radius: 4px; font-size: 11px; }
.tile-section { display: flex; flex-direction: column; gap: 8px; }
.section-title { margin: 4px 0 0; font-size: 13px; font-weight: 600; color: #aaa; text-transform: uppercase; letter-spacing: 0.5px; }

.panel-btn.primary:disabled { background: #21262d; border-color: #30363d; color: #6e7681; }
.sources { border: none; padding: 0; margin: 0; display: flex; flex-direction: column; gap: 6px; }
.sources legend { padding: 0; margin-bottom: 4px; font-size: 12px; color: #8b949e; }
.bar-pace { font-size: 11px; color: #8b949e; font-variant-numeric: tabular-nums; }
.pace-warn { color: #d29922; }
.pace-danger { color: #f85149; }
.pace-muted { color: #8b949e; }
.tile-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 10px; }
.tile-cell { min-width: 0; }
@media (max-width: 1000px) { .tile-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
@media (max-width: 700px) { .tile-grid { grid-template-columns: minmax(0, 1fr); } }
.block-toggle { all: unset; box-sizing: border-box; display: inline-flex; align-items: center; gap: 8px; cursor: pointer; min-width: 0; border-radius: 4px; }
.block-toggle:hover .account-name, .block-toggle:hover .source-name { text-decoration: underline; }
.block-toggle:focus-visible { outline: 2px solid #58a6ff; }
.source-head.block-toggle { width: 100%; }
.chevron { display: inline-block; width: 12px; color: #8b949e; font-size: 12px; transition: transform 0.15s; }
.chevron.open { transform: rotate(90deg); }
.badge-slot:empty { display: none; }
.in-use-pill { padding: 1px 9px; border-radius: 10px; border: 1px solid #58a6ff; color: #58a6ff; background: transparent; font-size: 11px; font-weight: 600; white-space: nowrap; }
.active-notice { margin: 0; padding: 6px 10px 6px 24px; color: #c9d1d9; background: #161b22; border: 1px solid #30363d; border-radius: 4px; font-size: 11px; }
.link-btn { background: none; border: none; color: #58a6ff; cursor: pointer; font-size: 11px; padding: 0; }
.link-btn:hover { text-decoration: underline; }
</style>

<style>
/* The Account usage page on a narrow window: a smaller sidebar and tighter padding, so the tiles are not cut off. */
@media (max-width: 720px) {
  .usage-page .panel-body { padding: 8px 8px; }
  .usage-page .panel-header { padding: 6px 8px; }
}
</style>
