<script setup lang="ts">
/**
 * The Account usage page (design v3, W2.15): the heading with Add account and Refresh all, "In use now" (what Claude Code and Codex
 * use on this computer), provider reset/pace summaries, then the remembered Claude and Codex tabs with one card per account and service. Each card is a stack
 * of collapsible sections; a toggle applies to the same section on every card of that service and is remembered in this browser.
 * State and actions come from the usage store and the panel that hosts this view; nothing here switches an account on this computer
 * (the page is observational).
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from 'vue';
import { switchActive, useUsageStore } from '../stores/usage';
import { cardAnchor, inUseBlocks, nextCheckText, sectionViews, timeZoneLabel } from '../composables/usageCards';
import { ageText } from '../composables/usageFormat';
import { useUsageSectionState } from '../composables/usageSections';
import { sortAccounts, useUsageSort } from '../composables/usageSort';
import UsageInUseSummary from './UsageInUseSummary.vue';
import { useUsageTab } from '../composables/usageTabs';
import type { UsageTab } from '../composables/usageTabs';
import UsageSection from './UsageSection.vue';

const props = defineProps<{ now: Date; liveText: string }>();
const emit = defineEmits<{
  add: []; refreshAll: []; refresh: [accountId: string, source: 'claude' | 'codex']; login: [accountId: string, source: 'claude' | 'codex']; edit: [accountId: string]; switch: [accountId: string, service: 'claude' | 'codex', usageOnly?: boolean];
  remove: [accountId: string]; done: []; cancel: []; retry: [];
}>();

const usage = useUsageStore();
// The sections' open/closed state: one value per (service, section), shared by every card of the service. Polling never touches it.
const sectionState = useUsageSectionState();

// The sort choice per group (Sort select), kept in localStorage like the sections.
const sort = useUsageSort();
const tab = useUsageTab();
function selectTab(source: UsageTab): void { tab.select(source); }
async function showAccount(source: UsageTab, key: string): Promise<void> {
  if (!sections.value.find(section => section.source === source)?.cards.some(card => card.key === key)) return;
  selectTab(source);
  sectionState.setAll(source, true); // existing sections are shared across that provider's cards
  await nextTick();
  const card = document.getElementById(cardAnchor(key));
  card?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  card?.focus({ preventScroll: true });
}
/** A week-view row name or a plan button: the account's card for that service, whichever tab it is on. */
async function viewAccountById(source: UsageTab, accountId: string): Promise<void> {
  const card = sections.value.find((s) => s.source === source)?.cards.find((c) => c.accountId === accountId);
  if (!card) return;
  await showAccount(source, card.key);
  const el = document.getElementById(cardAnchor(card.key));
  el?.classList.add('flash');
  setTimeout(() => el?.classList.remove('flash'), 1600);
}
/** The page scrolls inside `.usage-page` (one scroller), so scroll that, not the window. */
function toTop(): void {
  const page = document.querySelector('.usage-page');
  if (page) (page as HTMLElement).scrollTo({ top: 0, behavior: 'smooth' }); else window.scrollTo({ top: 0, behavior: 'smooth' });
}
const showTop = ref(false);
function onScroll(e: Event): void { const el = e.target as HTMLElement | Document; const top = el instanceof Document ? window.scrollY : (el as HTMLElement).scrollTop; showTop.value = top > 300; }
onMounted(() => { document.addEventListener('scroll', onScroll, { capture: true, passive: true }); });
onBeforeUnmount(() => { document.removeEventListener('scroll', onScroll, { capture: true } as EventListenerOptions); });
function tabKey(event: KeyboardEvent, source: UsageTab): void {
  let target: UsageTab;
  if (event.key === 'Home') target = 'claude';
  else if (event.key === 'End') target = 'codex';
  else if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') target = source === 'claude' ? 'codex' : 'claude';
  else return;
  event.preventDefault(); selectTab(target);
  document.getElementById(`usage-tab-${target}`)?.focus();
}


const accounts = computed(() => usage.snapshot?.accounts ?? []);
// The order of each group depends on the snapshot and the choice only, not on `now`: the cards move on a refresh or when the user
// changes the option, never because the clock ticked.
const orders = computed(() => {
  const at = new Date(usage.snapshot?.generatedAt ?? NaN);
  return { claude: sortAccounts(accounts.value, 'claude', sort.state.claude, at).map((a) => a.id), codex: sortAccounts(accounts.value, 'codex', sort.state.codex, at).map((a) => a.id) };
});
const sections = computed(() => sectionViews(accounts.value, props.now, orders.value, usage.snapshot?.monitor.codexInUseBy ?? null));
const blocks = computed(() => inUseBlocks(accounts.value, usage.snapshot?.monitor.activeOnThisMac, props.now, usage.snapshot?.monitor.codexInUseBy ?? null));
const checked = computed(() => ageText(usage.snapshot?.monitor.lastCycle?.finishedAt ?? null, props.now));
const nextCheck = computed(() => nextCheckText(usage.snapshot?.monitor.nextCycleAt ?? null, props.now));
const zone = computed(() => timeZoneLabel(props.now));
const labelOf = (id: string): string | null => accounts.value.find((a) => a.id === id)?.label ?? null;
const loginLabel = computed(() => (usage.loginAccountId ? labelOf(usage.loginAccountId) : null));
const busy = computed(() => usage.busy !== null);
const noAccounts = computed(() => usage.loaded && usage.reachable && accounts.value.length === 0);
const disabledHeader = computed(() => busy.value || usage.loginRunning || !usage.reachable);
</script>

<template>
  <div class="usage-view">
    <a class="skip" href="#usage-main">Skip to account usage</a>
    <div id="usage-main" class="page-head">
      <div>
        <h1>Account usage</h1>
      </div>
      <div class="toolbar">
        <span v-if="checked">Checked {{ checked }}</span>
        <button type="button" :disabled="disabledHeader" :title="usage.loginRunning ? 'Disabled while a login is running' : 'Add another account and sign in to it'" @click="emit('add')">Add account</button>
        <button type="button" class="primary" :disabled="disabledHeader || accounts.length === 0" @click="emit('refreshAll')">{{ usage.busy === 'refresh' && usage.busyAccountId === null ? 'Refreshing...' : 'Refresh all' }}</button>
      </div>
    </div>

    <div role="status" aria-live="polite" class="sr-only">{{ liveText }}</div>

    <div v-if="usage.loaded && !usage.reachable" class="problem" role="alert">
      <strong>{{ accounts.length === 0 ? 'Couldn’t load accounts' : 'Account usage is unavailable' }}</strong>
      <span>{{ usage.loadError }}</span>
      <span v-if="accounts.length > 0" class="muted">Showing the last values received.</span>
      <button type="button" @click="emit('retry')">Retry</button>
    </div>
    <p v-if="usage.actionError" class="problem" role="alert">{{ usage.actionError }}</p>
    <div v-if="usage.loginRunning && !switchActive(usage.switchView)" class="login-banner" role="status">
      A sign-in window is open on this computer<template v-if="loginLabel"> for <strong>{{ loginLabel }}</strong></template>. Sign in there, then quit Chrome or press Done. Other buttons are disabled until it ends.
    </div>

    <div v-if="usage.snapshot?.monitor.chromeUpdate" class="chrome-banner" role="status" data-testid="chrome-update-banner">
      {{ usage.snapshot.monitor.chromeUpdate.message }}
    </div>

    <div v-if="!usage.loaded" class="loading" aria-busy="true">
      <h2>Loading usage…</h2>
      <div class="skeletons" aria-hidden="true"><div class="skeleton" /><div class="skeleton short" /><div class="skeleton" /></div>
    </div>

    <template v-else-if="!(usage.loaded && !usage.reachable && accounts.length === 0)">
      <UsageInUseSummary :plan-map="usage.snapshot?.monitor.planMap" :accounts="accounts" :active="usage.snapshot?.monitor.activeOnThisMac" :blocks="blocks" :provider-pace="usage.snapshot?.monitor.providerPace" :both-out="usage.snapshot?.monitor.bothOut" :now="now" :available="usage.reachable" :interval-sec="usage.snapshot?.monitor.intervalSec ?? 300" @select="showAccount" @view-account="viewAccountById" @switch="(id, service) => emit('switch', id, service)" />

      <p v-if="noAccounts" class="none">No accounts are configured in the usage monitor.</p>
      <div class="account-tabs" role="tablist" aria-label="Account provider">
        <button v-for="section in sections" :id="`usage-tab-${section.source}`" :key="section.source" role="tab" type="button" :aria-selected="tab.selected.value === section.source" :aria-controls="`usage-panel-${section.source}`" :tabindex="tab.selected.value === section.source ? 0 : -1" @click="selectTab(section.source)" @keydown="tabKey($event, section.source)">{{ section.title }} <span>{{ section.count }}</span></button>
      </div>
      <div v-for="section in sections" v-show="tab.selected.value === section.source" :id="`usage-panel-${section.source}`" :key="section.source" role="tabpanel" :aria-labelledby="`usage-tab-${section.source}`">
      <UsageSection
        :section="section" :plan-map="usage.snapshot?.monitor.planMap" :accounts="accounts" :busy="busy" :busy-account-id="usage.busyAccountId" :busy-source="usage.busySource" :busy-kind="usage.busy"
        :login-running="usage.loginRunning" :login-account-id="usage.loginAccountId" :reachable="usage.reachable"
        :is-open="sectionState.isOpen" :all-open="sectionState.allOpen(section.source)" :none-open="sectionState.noneOpen(section.source)" :sort="sort.state[section.source]" @sort="(value) => sort.set(section.source, value)"
        @toggle="(key) => sectionState.toggle(section.source, key)" @set-all="(open) => sectionState.setAll(section.source, open)"
        @add="emit('add')" @refresh="(id) => emit('refresh', id, section.source)" @login="(id) => emit('login', id, section.source)" @edit="(id) => emit('edit', id)" @switch="(id, usageOnly) => emit('switch', id, section.source, usageOnly)"
        @remove="(id) => emit('remove', id)" @done="emit('done')" @cancel="emit('cancel')"
      />
      </div>

      <button v-if="showTop" type="button" class="totop" data-testid="back-to-top" @click="toTop">Back to top ↑</button>
      <footer class="page-foot">
        <span><template v-if="nextCheck">{{ nextCheck }} · </template>Times in {{ zone }}</span>
        <span>All account activity counts in totals. Quotas use manually configured plan multipliers.</span>
        <span>pts/h = base-plan points per hour; prices do not set quota.</span>
      </footer>
    </template>
  </div>
</template>

<style scoped>
.usage-view :deep(.flash) { border-color: var(--u-accent); box-shadow: 0 0 0 2px rgba(112, 189, 255, .35); }
.totop { position: fixed; right: 18px; bottom: 18px; background: var(--u-raised); border: 1px solid var(--u-accent); color: var(--u-text); border-radius: 16px; padding: 6px 12px; cursor: pointer; z-index: 5; font-family: inherit; font-size: 12px; }
.usage-view {
  --u-bg: #0c1118; --u-surface: #171e26; --u-raised: #202a36; --u-border: #35414e; --u-text: #e7edf4; --u-muted: #a9b6c5; --u-accent: #70bdff;
  --u-good: #51c87c; --u-warn: #f1c05e; --u-danger: #ff9393; --u-login: #c6a0ff; --u-elapsed: #8493a5; --u-track: #293440; --u-focus: #a5d6ff;
  background: var(--u-bg); color: var(--u-text); padding: 12px 24px; max-width: 1808px; margin: 0 auto; min-height: 100%; font-size: 14px; line-height: 1.45;
}
.skip { position: absolute; left: -9999px; background: var(--u-raised); color: var(--u-text); padding: 10px; z-index: 20; }
.skip:focus { left: 8px; top: 8px; }
.page-head { display: flex; align-items: center; justify-content: space-between; gap: 16px; margin-bottom: 10px; flex-wrap: wrap; scroll-margin-top: 56px; }
h1 { margin: 0; font-size: 20px; line-height: 26px; letter-spacing: -0.5px; font-weight: 700; }
.toolbar { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.toolbar span { font-size: 12px; margin-right: 4px; color: var(--u-muted); }
button { font: inherit; border: 1px solid #50657b; border-radius: 6px; background: #1b2b3c; color: #cfe7ff; padding: 5px 10px; min-height: 32px; white-space: nowrap; cursor: pointer; }
button:hover:not(:disabled) { background: #24384d; }
button:disabled { opacity: 0.55; cursor: not-allowed; }
button.primary { background: #193e60; border-color: #5385b1; color: #e7f3ff; }
button:focus-visible, a:focus-visible { outline: 2px solid var(--u-focus); outline-offset: 3px; }
a { color: var(--u-accent); text-decoration: none; }
.problem { display: flex; flex-direction: column; align-items: flex-start; gap: 6px; padding: 10px 12px; margin: 0 0 16px; color: #f0c674; background: #1d1a0f; border: 1px solid #4a3f12; border-radius: 6px; font-size: 13px; }
.muted { color: var(--u-muted); }
.chrome-banner { padding: 8px 12px; margin-bottom: 16px; color: #e3b341; background: #2a1f05; border: 1px solid #6e5a1a; border-radius: 6px; font-size: 13px; line-height: 1.5; }
.login-banner { padding: 8px 12px; margin-bottom: 16px; color: #79c0ff; background: #0d1b2e; border: 1px solid #1f4e79; border-radius: 6px; font-size: 13px; line-height: 1.5; }
.loading { border: 1px solid var(--u-border); border-radius: 8px; background: var(--u-surface); padding: 20px; }
.loading h2 { margin: 0; font-size: 16px; }
.skeleton { height: 8px; background: #35414e; border-radius: 8px; margin: 16px 0; width: 100%; }
.skeleton.short { width: 60%; }
.account-tabs { display: flex; gap: 4px; border-bottom: 1px solid var(--u-border); margin: 22px 0 18px; }
.account-tabs button { border: 0; border-bottom: 3px solid transparent; border-radius: 6px 6px 0 0; background: transparent; padding: 10px 16px; color: var(--u-muted); }
.account-tabs button[aria-selected='true'] { color: var(--u-accent); border-bottom-color: var(--u-accent); background: #152538; }
.account-tabs span { font-size: 12px; margin-left: 6px; color: var(--u-muted); }
.none { color: var(--u-muted); }
.page-foot { font-size: 12px; color: var(--u-muted); display: flex; gap: 8px 24px; flex-wrap: wrap; border-top: 1px solid var(--u-border); padding-top: 16px; }
.sr-only { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip: rect(0, 0, 0, 0); white-space: nowrap; border: 0; }
@media (min-width: 2028px) { .usage-view { max-width: 1760px; } }
@media (max-width: 1099px) { .usage-view { padding: 12px 16px; } }
@media (max-width: 759px) { .page-head { gap: 8px; } button { min-height: 44px; } .page-foot { display: block; } .page-foot span { display: block; margin-bottom: 6px; } .toolbar { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); width: 100%; gap: 6px; } .toolbar button { min-width: 0; white-space: normal; font-size: 12px; padding: 5px 8px; } .toolbar span { grid-column: 1 / -1; order: 3; font-size: 11px; } }
@media (max-width: 379px) { .usage-view { padding: 10px; } }
@media (prefers-reduced-motion: reduce) { * { scroll-behavior: auto; } }
</style>
