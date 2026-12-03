<script setup lang="ts">
/** "In use now": the logins Claude Code and Codex use on this computer, two equal provider cards, Claude first. Always shown; collapse state of the cards never affects it. */
import { computed, reactive, ref } from 'vue';
import type { AccountSnapshot, BothOutJson, MonitorActive, PaceHorizon, ProviderPace, PlanMap, SourceKind } from '../stores/usage';
import type { InUseBlock } from '../composables/usageCards';
import { bothOutFor, effectiveTab } from '../composables/runway';
import UsageInUseBlock from './UsageInUseBlock.vue';
import UsagePlanDialog from './UsagePlanDialog.vue';
import UsageHowDialog from './UsageHowDialog.vue';
import { createPointsUnitState, type PointsUnit } from '../composables/pointsUnit';
import { createPaceChartState } from '../composables/paceChartShown';
import { browserStorage } from '../composables/usageSections';

const props = defineProps<{ planMap?:PlanMap; accounts: AccountSnapshot[]; active?: MonitorActive; blocks: InUseBlock[]; providerPace?: Partial<Record<'claude' | 'codex', ProviderPace>>; bothOut?: BothOutJson | null; now: Date; available: boolean; intervalSec: number }>();
const emit = defineEmits<{ select: [source: 'claude' | 'codex', cardKey: string]; viewAccount: [source: SourceKind, accountId: string]; switch: [accountId: string, service: SourceKind] }>();
// The window each card shows: the clicked tab, else the monitor's default. The both-out line follows the two selected windows.
const chosen = reactive<Record<SourceKind, PaceHorizon | null>>({ claude: null, codex: null });
const tabs = computed<Record<SourceKind, PaceHorizon>>(() => ({ claude: effectiveTab(props.providerPace?.claude, chosen.claude), codex: effectiveTab(props.providerPace?.codex, chosen.codex) }));
const both = computed(() => bothOutFor(props.bothOut, tabs.value.claude, tabs.value.codex));
const dialog = ref<{ kind: 'plan'; start: SourceKind } | { kind: 'how' } | null>(null);
// The "pts | /100" display toggle (W2.161), remembered in this browser. Display only.
const { unit, set: setUnit } = createPointsUnitState(browserStorage());
const { shown: chartShown, toggle: toggleChart } = createPaceChartState(browserStorage());
const UNITS: { value: PointsUnit; label: string; tip: string }[] = [{ value: 'pts', label: 'pts', tip: 'Points, in each provider\'s own unit' }, { value: 'per100', label: '/100', tip: 'Out of 100: a share of each provider\'s total weekly points, so Claude and Codex compare' }];
const totals = computed(() => ({ claude: props.providerPace?.claude?.forecast?.leftNow.fullPoints, codex: props.providerPace?.codex?.forecast?.leftNow.fullPoints }));
const inUse = computed<Partial<Record<SourceKind, string | null>>>(() => ({ claude: props.blocks.find((b) => b.source === 'claude')?.cardKey?.split(':')[0] ?? null, codex: props.blocks.find((b) => b.source === 'codex')?.cardKey?.split(':')[0] ?? null }));
</script>

<template>
  <section class="in-use" aria-labelledby="in-use-heading" data-testid="in-use-now">
    <div class="summary-title">
      <h2 id="in-use-heading">In use now</h2>
      <p>The logins Claude Code and Codex use on this computer.</p>
      <div class="unit-toggle" role="group" aria-label="Show points as" data-testid="points-unit">
        <button v-for="u in UNITS" :key="u.value" type="button" :data-unit="u.value" :aria-pressed="unit === u.value" :title="u.tip" @click="setUnit(u.value)">{{ u.label }}</button>
      </div>
    </div>
    <div class="in-use-grid">
      <UsageInUseBlock v-for="block in blocks" :key="block.tool" :block="block" :accounts="accounts" :plan-map="planMap" :active="active" :pace="providerPace?.[block.source]" :now="now" :available="available" :interval-sec="intervalSec" :tab="tabs[block.source]" :both="both" :needs="bothOut?.needsAtLeast" :unit="unit" :totals="totals" :chart-shown="chartShown" @toggle-chart="toggleChart"
        @select="(key) => emit('select', block.source, key)" @select-tab="(h) => (chosen[block.source] = h)" @view-account="(id) => emit('viewAccount', block.source, id)" @open-plan="dialog = { kind: 'plan', start: block.source }" @open-how="dialog = { kind: 'how' }" />
    </div>
    <UsagePlanDialog v-if="dialog?.kind === 'plan'" :start="dialog.start" :pace="providerPace ?? {}" :tabs="tabs" :accounts="accounts" :now="now" :in-use="inUse" :unit="unit" @close="dialog = null" @switch="(id, s) => { dialog = null; emit('switch', id, s); }" />
    <UsageHowDialog v-if="dialog?.kind === 'how'" @close="dialog = null" />
  </section>
</template>

<style scoped>
.in-use { margin-bottom: 16px; }
.summary-title { display: flex; justify-content: space-between; align-items: baseline; gap: 8px 16px; margin-bottom: 10px; flex-wrap: wrap; }
h2 { margin: 0; font-size: 18px; line-height: 24px; }
.summary-title p { margin: 0; font-size: 12px; color: var(--u-muted); }
.unit-toggle { display: inline-flex; margin-left: auto; border: 1px solid var(--u-border); border-radius: 6px; overflow: hidden; }
.unit-toggle button { color: var(--u-muted); background: transparent; border: 0; padding: 3px 10px; font: inherit; font-size: 12px; cursor: pointer; font-variant-numeric: tabular-nums; }
.unit-toggle button + button { border-left: 1px solid var(--u-border); }
.unit-toggle button[aria-pressed='true'] { background: #193c56; color: var(--u-text); }
.unit-toggle button:focus-visible { outline: 2px solid var(--u-focus); outline-offset: -2px; }
.in-use-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 16px; align-items: stretch; row-gap: 0; }
@media (max-width: 759px) { .summary-title { display: block; } .summary-title p { margin-top: 3px; } .unit-toggle { margin-top: 6px; } }
@media (max-width: 599px) { .in-use-grid { grid-template-columns: minmax(0, 1fr); row-gap: 16px; } .in-use-grid :deep(.current-block) { display: flex; flex-direction: column; grid-row: auto; } }
</style>
