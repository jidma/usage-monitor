<script setup lang="ts">
/**
 * One "In use now" block: the account Claude Code (or Codex) uses on this computer, with its weekly meter, reset chips and provider pace. It reads the SAME card view model as the cards below (never its own numbers), has no operational
 * actions, and links to the account's card. When the current account cannot be placed it says so; provider-wide reset chips and pace keep their existing semantics.
 */
import { computed } from 'vue';
import type { AccountSnapshot, IntervalJson, MonitorActive, PaceHorizon, ProviderPace, PlanMap } from '../stores/usage';
import { hrs, iv, ivs, otherProvider, r1 } from '../composables/runway';
import { vTip } from '../composables/tip';
import UsageProviderPace from './UsageProviderPace.vue';
import type { InUseBlock } from '../composables/usageCards';
import { cardAnchor } from '../composables/usageCards';
import UsageMeter from './UsageMeter.vue';
import { pointsView, type PointsUnit } from '../composables/pointsUnit';

const props = defineProps<{ planMap?:PlanMap; accounts: AccountSnapshot[]; active?: MonitorActive; block: InUseBlock; pace?: ProviderPace; now: Date; available: boolean; intervalSec: number;
  tab: PaceHorizon; both: { intervals: IntervalJson[]; withResets: IntervalJson[] } | null; needs?: { claude: { withoutResets: number; withResets: number }; codex: { withoutResets: number; withResets: number } }; unit?: PointsUnit; totals?: { claude?: number; codex?: number }; chartShown?: boolean }>();
const emit = defineEmits<{ select: [cardKey: string]; selectTab: [h: PaceHorizon]; viewAccount: [accountId: string]; openPlan: []; openHow: []; toggleChart: [] }>();
const inUseId = computed(() => props.block.cardKey?.split(':')[0] ?? null);
const endIso = computed(() => props.pace?.forecast?.horizonEnd ?? '');
// pts or /100 (W2.161): each provider's pace is a share of its own total.
const need = (k: 'claude' | 'codex', r: number): string => { const v = pointsView(props.unit ?? 'pts', props.totals?.[k]); return v.unit === 'pts' ? `${r1(r)} pts/h` : `${v.rate(r)} ${v.rateUnit}`; };
const bothTip = computed(() => {
  if (!props.both) return '';
  const n = props.needs;
  return `Every Claude and every Codex account at 100% at the same time, at the two selected paces.\n${ivs(props.both.intervals, props.now, endIso.value)}\nWith weekly limit resets: ${ivs(props.both.withResets, props.now, endIso.value)}${n ? `\nBoth out would need Claude above ${need('claude', n.claude.withoutResets)} and Codex above ${need('codex', n.codex.withoutResets)}, sustained.` : ''}`;
});
const href = computed(() => (props.block.cardKey ? `#${cardAnchor(props.block.cardKey)}` : null));
</script>

<template>
  <article class="current-block" :class="{ placed: block.state === 'matched' }" :aria-label="`${block.toolName} in use now`" :data-tool="block.tool">
    <div v-if="both" class="both-out" data-testid="both-out" v-tip="bothTip" tabindex="0">⚠ Both out with {{ otherProvider(block.source) }}: <b class="num">{{ iv(both.intervals[0], now, endIso) }} · {{ hrs(both.intervals[0].hours) }}</b><template v-if="both.intervals.length > 1"> +{{ both.intervals.length - 1 }} more</template></div>
    <div v-else class="both-slot" />
    <div class="summary-upper">
    <header class="current-head">
      <div>
        <span class="tool">{{ block.toolName }}</span><span v-if="block.by" class="tool by" data-testid="in-use-by" v-tip="block.byTip ?? ''" tabindex="0"> · in use by {{ block.by }}</span>
        <h3>{{ block.name ?? block.stateText }}</h3>
      </div>
      <span v-if="block.statusText" class="badge" :class="block.statusTone ?? undefined">{{ block.statusText }}</span>
    </header>

    <p v-if="block.state !== 'matched'" class="state" data-testid="in-use-state">
      <template v-if="block.state === 'unknown' || block.state === 'ambiguous' || block.state === 'unmonitored' || block.state === 'off' || block.state === 'missing'">
        {{ block.stateText }}. The usage of this login is not shown until it can be placed.
      </template>
    </p>
    <template v-else>
      <p v-if="block.loginNote" class="state">{{ block.loginNote }}</p>
      <div v-if="block.meters.length > 0" class="summary-meters">
        <div v-for="meter in block.meters" :key="meter.key" class="summary-meter">
          <div class="metric-label">
            <strong>{{ meter.title }}</strong>
            <strong :class="meter.tone">{{ meter.usedText }}<template v-if="meter.leftText"> · {{ meter.leftText }}</template></strong>
          </div>
          <UsageMeter :limit="meter" :name="`${block.name} ${block.toolName}`" />
        </div>
      </div>
      <footer>
        <span>{{ block.fetched }}<template v-if="block.resets"> · {{ block.resets }}</template></span>
        <a v-if="href" :href="href" @click.prevent="emit('select', block.cardKey!)">View account ↓</a>
      </footer>
    </template>
    </div>
    <UsageProviderPace v-if="block.state === 'matched' || pace" :source="block.source" :pace="pace" :tab="tab" :accounts="accounts" :now="now" :in-use-id="inUseId" :both="both?.intervals ?? []" :unit="unit" :chart-shown="chartShown ?? true"
      @toggle-chart="emit('toggleChart')" @select-tab="(h) => emit('selectTab', h)" @view-account="(id) => emit('viewAccount', id)" @open-plan="emit('openPlan')" @open-how="emit('openHow')" />
  </article>
</template>

<style scoped>
.current-block { padding: 14px 16px; border: 1px solid var(--u-border); border-radius: 10px; background: var(--u-surface); display: grid; grid-template-rows: subgrid; grid-row: span 8; row-gap: 0; min-width: 0; }
.both-out { margin: -14px -16px 10px; padding: 7px 16px; border-radius: 9px 9px 0 0; border-bottom: 1px solid #d24b4b; background: #4a1515; color: #ffc2c2; font-weight: 700; font-size: 12px; cursor: help; }
.both-out b { color: #fff; }
.both-slot { height: 0; }
.num { font-variant-numeric: tabular-nums; }
.summary-upper { min-width: 0; container-type: inline-size; }
.current-block.placed { border-color: #3d7297; background: linear-gradient(110deg, #192637, #171e26 75%); }
.current-head { display: flex; justify-content: space-between; align-items: center; margin-bottom: 10px; gap: 8px; }
.tool { font-size: 12px; color: var(--u-accent); }
h3 { margin: 0; font-size: 16px; line-height: 22px; font-weight: 600; overflow-wrap: anywhere; }
.badge { font-size: 12px; padding: 2px 8px; border-radius: 20px; white-space: nowrap; background: #26313c; color: var(--u-muted); flex-shrink: 0; }
.badge.good { background: #163626; color: var(--u-good); }
.badge.warn { background: #3c301a; color: var(--u-warn); }
.badge.danger { background: #402529; color: var(--u-danger); }
.badge.login { background: #302342; color: var(--u-login); }
.state { margin: 0; color: var(--u-muted); font-size: 13px; }
.summary-meters { display: grid; grid-template-columns: 1fr 1fr; gap: 14px; }
.summary-meter { min-width: 0; }
.summary-meter:only-child { grid-column: 1 / -1; }
.metric-label { display: flex; justify-content: space-between; gap: 6px; font-size: 12px; line-height: 18px; margin-bottom: 5px; font-variant-numeric: tabular-nums; }
.metric-label strong { font-weight: 500; }
.good { color: var(--u-good); }
.warn { color: var(--u-warn); }
.danger { color: var(--u-danger); }
.muted { color: var(--u-muted); }
.summary-forecast { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; margin-top: 12px; font-size: 12px; font-variant-numeric: tabular-nums; }
.summary-forecast > span { display: flex; flex-direction: column; gap: 3px; min-width: 0; }
.summary-forecast strong { font-weight: 500; color: var(--u-muted); }
footer { display: flex; justify-content: space-between; font-size: 12px; color: var(--u-muted); margin-top: 10px; gap: 8px; flex-wrap: wrap; }
footer a { color: var(--u-accent); text-decoration: none; }
footer a:hover { text-decoration: underline; }
footer a:focus-visible { outline: 2px solid var(--u-focus); outline-offset: 3px; }
/* The page sits beside the app's sidebar, so what matters is the block's own width, not the window's: two meters side by side
   need about 440 px; narrower blocks stack them. */
@container (max-width: 439px) { .summary-meters, .summary-forecast { grid-template-columns: 1fr; } }
@media (max-width: 759px) { footer a { min-height: 32px; display: inline-flex; align-items: center; } }
@media (max-width: 379px) { .current-block { padding: 12px; } }
</style>
