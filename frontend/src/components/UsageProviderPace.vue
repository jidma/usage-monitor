<script setup lang="ts">
/**
 * The runway section of one provider card (W2.150): pace tabs, three figures (left now · out forecast · no out below), the faster check,
 * the week view and the foot (renews unused · limit resets · Suggested plan). It renders the monitor's forecast and recomputes nothing.
 * The component is a fragment: each block is one row of the card's subgrid, so the Claude and Codex cards line up section by section (8 rows with the pace chart).
 */
import { computed, onMounted } from 'vue';
import type { AccountSnapshot, IntervalJson, PaceHorizon, ProviderPace, SourceKind } from '../stores/usage';
import { currentAccountLine, TABS, gradeClass, gradeWord, hl, hrs, iv, ivs, paceTip, pts, r1, weekRows, when, providerName } from '../composables/runway';
import { installTip, vTip } from '../composables/tip';
import UsageWeekView from './UsageWeekView.vue';
import UsagePaceChart from './UsagePaceChart.vue';
import { assumptionText, fallsBackToPts, pointsView, type PointsUnit } from '../composables/pointsUnit';

const props = defineProps<{ source: SourceKind; pace?: ProviderPace; tab: PaceHorizon; accounts: AccountSnapshot[]; now: Date; inUseId?: string | null; both: IntervalJson[]; unit?: PointsUnit; chartShown?: boolean }>();
const emit = defineEmits<{ selectTab: [h: PaceHorizon]; viewAccount: [accountId: string]; openPlan: []; openHow: []; toggleChart: [] }>();
onMounted(installTip);

const f = computed(() => props.pace?.forecast ?? null);
const q = computed(() => props.pace?.paceQuality?.[props.tab] ?? null);
const fc = computed(() => f.value?.byHorizon[props.tab] ?? null);
const endIso = computed(() => f.value?.horizonEnd ?? '');
const rows = computed(() => (props.pace && f.value ? weekRows(props.pace, fc.value, endIso.value) : []));
const notes = computed(() => Object.fromEntries(props.accounts.map((a) => [a.id, a.notes ?? ''])));
const name = computed(() => providerName(props.source));
// pts or /100 (W2.161): every point figure below goes through this one view; /100 is a share of the provider's total weekly capacity.
const pv = computed(() => pointsView(props.unit ?? 'pts', f.value?.leftNow.fullPoints));
const hint = computed(() => fallsBackToPts(props.unit ?? 'pts', f.value?.leftNow.fullPoints));
const rt = (r: number): string => `${pv.value.rate(r)} ${pv.value.rateUnit}`;
const wo = computed(() => fc.value?.withoutResets ?? null);
const wr = computed(() => fc.value?.withResets ?? null);

const signed = computed(() => fc.value?.outMinusSpareHours ?? null);
const signedMagnitude = computed(() => signed.value === null ? ''
  : Math.abs(signed.value) < 0.1 && signed.value !== 0 ? '<0.1' : String(Number(r1(Math.abs(signed.value)))));
const signedLabel = computed(() => signed.value === null ? '' : `${signedMagnitude.value} h spare`);
const outDuration = computed(() => wo.value && wo.value.outHours > 0 && wo.value.outHours < 0.1 ? '<0.1 h' : hrs(wo.value?.outHours ?? 0));
const outTip = computed(() => {
  if (!fc.value) return `Can't estimate at this window: pace ${q.value ? gradeWord(q.value) : 'unknown'}${q.value?.why ? ` (${q.value.why})` : ''}.`;
  if (signed.value === null) return 'No use seen; headroom in hours needs a positive pace.';
  return wo.value!.out.length
    ? `Out: hours with every ${name.value} account at 100% over the next 7 days at ${rt(fc.value.rate)}, without limit resets.`
    : `Spare: extra hours of work at ${rt(fc.value.rate)} that fit in 7 days up to the no-out pace (${rt(f.value!.noOutBelow.withoutResets)}), without limit resets.`;
});
// The faster check: only when the fastest reliable tab has an out that the selected tab does not.
const fastest = computed(() => {
  const h = props.pace?.fastestHorizon, ff = h ? f.value?.byHorizon[h] : null;
  return h && ff && h !== props.tab && ff.withoutResets.out.length && fc.value && !fc.value.withoutResets.out.length ? { h, ff } : null;
});
const exp = computed(() => [...new Set((f.value?.accounts ?? []).flatMap((a) => a.weeklyLimitResetExpiresAt))].sort());
const ru = computed(() => wo.value?.renewsUnused ?? []);
const renewsTip = computed(() => !fc.value ? "Can't estimate renewal waste at this pace window."
  : `Waste at expiry of balances held now or refilled in the first 6 days, through ${when(wo.value?.renewsUnusedCoversUntil ?? endIso.value, props.now)}${wo.value?.renewsUnusedCapped ? ' (14-day cap)' : ''}, without limit resets${ru.value.length ? ': ' + ru.value.map((u) => `${u.label} ${pv.value.withUnit(u.points)} at ${when(u.at, props.now)}`).join('; ') : '; no points renew unused'}${props.source === 'codex' ? '; Codex weeks start at first use, so idle refills lose no points' : ''}.`);
const stackWidths = computed(() => rows.value.map((r) => ({ id: r.accountId, w: f.value && f.value.leftNow.fullPoints > 0 ? (r.leftPoints / f.value.leftNow.fullPoints) * 100 : 0 })));
const currentEmpty = computed(() => props.pace?.currentAccountEmpty?.[props.tab] ?? null);
</script>

<template>
  <!-- 3 · pace -->
  <div class="sec" data-testid="pace-tabs">
    <div class="ph"><span class="lab">Pace · {{ pv.rateUnit }}<small v-if="hint" data-testid="pts-hint" title="No weekly total for this provider, so points are shown"> (pts)</small></span><button type="button" class="lnk" @click="emit('openHow')">How this works ⓘ</button></div>
    <div class="tabs" role="group" :aria-label="`${name} pace window`">
      <button v-for="h in TABS" :key="h" type="button" :data-horizon="h" :aria-pressed="h === tab" v-tip="pace?.paceQuality ? paceTip(pace.paceQuality[h], h, pv) : undefined" @click="emit('selectTab', h)">
        <template v-if="pace?.paceQuality">
          <b class="num">{{ pace.paceQuality[h].grade === 'none' ? '—' : (pace.paceQuality[h].grade === 'low' ? '~' : '') + pv.rate(pace.paceQuality[h].rate ?? 0) }}</b><span>{{ hl(h) }}</span>
          <small :class="gradeClass(pace.paceQuality[h])">{{ gradeWord(pace.paceQuality[h]) }}</small>
        </template>
        <template v-else><b>—</b><span>{{ hl(h) }}</span></template>
      </button>
    </div>
    <div class="current-empty num" data-testid="current-account-empty" tabindex="0" v-tip="currentEmpty?.tooltip">{{ currentAccountLine(currentEmpty, now, pv) }}</div>
  </div>

  <!-- 3b · pace over the last 7 days (the monitor's series; this card only draws it) -->
  <div class="sec" data-testid="pace-history"><UsagePaceChart :history="pace?.paceHistory ?? null" :no-out="f?.noOutBelow.withoutResets ?? null" :pv="pv" :now="now" :provider="name" :open="chartShown ?? true" @toggle="emit('toggleChart')" /></div>

  <!-- 4 · three figures -->
  <div class="sec stats" data-testid="forecast-figures">
    <template v-if="f">
      <div class="st" v-tip="`${pv.unit === 'pts' ? `${pts(f.leftNow.points)} of ${pts(f.leftNow.fullPoints)} pts` : `${pv.n(f.leftNow.points)} of 100 (${pts(f.leftNow.points)} of ${pts(f.leftNow.fullPoints)} pts)`} left on ${f.leftNow.accounts} accounts\n${rows.map((r) => `${r.label} ${pv.n(r.leftPoints)}`).join(' · ')}`">
        <span class="lab">Left now</span>
        <div class="v num" data-testid="left-now">{{ pv.n(f.leftNow.points) }} <small>/ {{ pv.unit === 'pts' ? pts(f.leftNow.fullPoints) : pv.of }}</small></div>
        <div class="stack"><i v-for="s in stackWidths" :key="s.id" :style="{ width: `${s.w}%` }" /></div>
      </div>
      <div class="st" tabindex="0" v-tip="outTip" data-testid="out-forecast">
        <span class="lab" tabindex="0" v-tip="'Counts all points; reserves in account notes are not subtracted.'">Out forecast</span>
        <div class="v">
          <span v-if="!fc" class="g-low">?</span>
          <span v-else-if="!wo!.out.length" class="g-ok">None</span>
          <span v-else class="g-none num">Out · {{ outDuration }}</span>
          <small v-if="signed !== null && !wo!.out.length" class="num" data-testid="signed-hours"> · {{ signedLabel }}</small>
        </div>
        <div v-if="!fc" class="s">can't estimate · pace {{ q ? gradeWord(q) : 'unknown' }}</div>
        <div v-else-if="!wo!.out.length" class="s num">7 days at {{ rt(fc.rate) }}</div>
        <template v-else>
          <div class="s num">{{ iv(wo!.out[0], now, endIso) }}<template v-if="wo!.out.length > 1"> +{{ wo!.out.length - 1 }} more</template></div>
          <div class="s num">with resets: {{ wr!.out.length ? hrs(wr!.outHours) : 'none' }}<template v-if="wr!.resetsUsed"> · {{ wr!.resetsUsed }} used</template></div>
        </template>
      </div>
      <div class="st" v-tip="`The highest steady pace, held for the 7 days, with no out.\nAt least ${pv.rate(f.noOutBelow.withResets)} with weekly limit resets.\nIt does not depend on the measured pace.`" data-testid="no-out-below">
        <span class="lab" tabindex="0" v-tip="'Counts all points; reserves in account notes are not subtracted.'">No out below</span>
        <div class="v num">{{ pv.rate(f.noOutBelow.withoutResets) }} <small>{{ pv.rateUnit }}</small></div>
        <div class="s num">≥ {{ pv.rate(f.noOutBelow.withResets) }} with resets</div>
      </div>
    </template>
    <p v-else class="s">No forecast for this provider yet.</p>
  </div>

  <!-- 5 · faster check -->
  <div v-if="fastest" class="sec" data-testid="faster-check">
    <div class="fast num" v-tip="`At the fastest reliable pace (last ${hl(fastest.h)}).\n${ivs(fastest.ff.withoutResets.out, now, endIso)}\nWith weekly limit resets: ${ivs(fastest.ff.withResets.out, now, endIso)}${fastest.ff.withResets.resetsUsed ? ` (${fastest.ff.withResets.resetsUsed} used)` : ''}`">⚠ At {{ hl(fastest.h) }} pace {{ rt(fastest.ff.rate) }}: out {{ hrs(fastest.ff.withoutResets.outHours) }} · {{ iv(fastest.ff.withoutResets.out[0], now, endIso) }}</div>
  </div>
  <div v-else class="sec off" />

  <!-- 6 · week view -->
  <div class="sec" data-testid="week-section">
    <div class="wh">
      <span class="lab" v-tip="fc?.weekView ? assumptionText(fc.weekView.assumptionText, fc.rate, pv) : 'No forecast at this window. The rows show points left now and the weekly refill only.'">Next 7 days<template v-if="fc"> · at {{ rt(fc.rate) }}</template> ⓘ</span>
      <span class="lg"><span><i class="k-use" />in use</span><span><i class="k-wt" />waiting</span><span><i class="k-emp" />empty</span><span><i class="k-rf" />refill</span><span v-if="wo?.out.length"><i class="k-out" />all out</span></span>
    </div>
    <UsageWeekView v-if="f && rows.length" :rows="rows" :out="wo?.out ?? []" :both="both" :as-of="f.asOf" :end-iso="endIso" :now="now" :in-use-id="inUseId" :notes="notes" :provider="name" :pv="pv" @view-account="(id) => emit('viewAccount', id)" />
    <div v-if="f && !fc" class="nofc" v-tip="q ? paceTip(q, tab, pv) : undefined">No forecast · pace {{ q ? gradeWord(q) : 'unknown' }}</div>
    <p v-if="f && f.leftOut.length" class="s leftout" data-testid="left-out">Left out: {{ f.leftOut.map((l) => `${l.label} (${l.reason === 'needs-login' ? 'needs sign-in' : l.reason})`).join(', ') }}. Out times can only be later than shown.</p>
  </div>

  <!-- 7 · foot -->
  <div class="sec foot" data-testid="runway-foot">
    <span class="kv" tabindex="0" data-testid="renews-unused" v-tip="renewsTip">
      <span class="lab">Renews unused</span>
      <b v-if="!fc">—</b>
      <template v-else-if="ru.length"><b class="num g-low">≥ {{ pv.withUnit(wo!.renewsUnusedTotal) }}</b><small class="num">{{ ru.slice(0, 2).map((u) => `${u.label} ${when(u.at, now)}`).join(', ') }}<template v-if="ru.length > 2"> +{{ ru.length - 2 }}</template></small></template>
      <b v-else>0</b>
    </span>
    <span v-if="f" class="kv" data-testid="limit-reset-summary" v-tip="`${f.limitResets.weekly} weekly limit resets\nExpire: ${exp.map((e) => when(e, now)).join(', ')}${f.limitResets.otherCount ? `\n${f.limitResets.otherCount} others are Fable-only and add no weekly points (assumed).` : ''}`">
      <span class="lab">Limit resets</span>{{ ' ' }}<b class="num">{{ f.limitResets.weekly }}</b>
      <small class="num"> · expires {{ f.limitResets.weeklyFirstExpiresAt ? when(f.limitResets.weeklyFirstExpiresAt, now) : '—' }}<template v-if="f.limitResets.otherCount"> · +{{ f.limitResets.otherCount }} Fable-only</template></small>
    </span>
    <button type="button" class="btn" data-testid="open-plan" @click="emit('openPlan')">Suggested plan ▸</button>
  </div>
</template>

<style scoped>
.sec { border-top: 1px solid var(--u-border); padding: 11px 0; min-width: 0; font-size: 12px; }
.sec.off { padding: 0; border: 0; }
.num { font-variant-numeric: tabular-nums; }
.lab { font-size: 10px; letter-spacing: .06em; text-transform: uppercase; color: var(--u-muted); font-weight: 700; }
.lnk { color: var(--u-accent); background: none; border: 0; padding: 0; cursor: pointer; font-size: 12px; white-space: nowrap; font-family: inherit; }
.btn { color: var(--u-accent); background: transparent; border: 1px solid var(--u-accent); border-radius: 6px; padding: 5px 12px; cursor: pointer; white-space: nowrap; font-family: inherit; font-size: 12px; }
.g-ok { color: var(--u-good); } .g-low { color: var(--u-warn); } .g-none { color: var(--u-danger); } .g-idle { color: var(--u-muted); }
.ph { display: flex; justify-content: space-between; margin-bottom: 5px; }
.tabs { display: grid; grid-auto-flow: column; grid-auto-columns: minmax(0, 1fr); gap: 5px; }
.tabs button { color: var(--u-text); background: transparent; border: 1px solid var(--u-border); border-radius: 6px; padding: 5px 2px; cursor: pointer; line-height: 1.25; font-family: inherit; }
.tabs button b { font-size: 14px; }
.tabs button span { font-size: 11px; color: var(--u-muted); margin-left: 3px; }
.tabs button small { display: block; font-size: 10px; }
.tabs button[aria-pressed='true'] { background: #193c56; border-color: var(--u-accent); }
.current-empty { margin: 8px 0 0; color: var(--u-muted); font-size: 12px; }
.stats { display: grid; grid-template-columns: repeat(auto-fit, minmax(118px, 1fr)); gap: 12px 14px; }
.st { min-width: 0; }
.st { border-left: 1px solid var(--u-border); padding-left: 14px; }
.st:first-child { border-left: 0; padding-left: 0; }
.st .v { font-size: 22px; font-weight: 700; line-height: 1.2; margin-top: 2px; white-space: nowrap; }
.st[data-testid="out-forecast"] .v { white-space: normal; }
.st[data-testid="out-forecast"] .v small { display: inline-block; white-space: nowrap; }
.st .v small { font-size: 12px; font-weight: 400; color: var(--u-muted); }
.s { font-size: 11px; color: var(--u-muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; margin: 0; }
.stack { display: flex; height: 6px; border-radius: 3px; overflow: hidden; background: var(--u-track); margin-top: 6px; gap: 1px; }
.stack i { display: block; height: 100%; background: #3f8fd0; }
.stack i:nth-child(even) { background: #6db4ee; }
.fast { font-size: 12px; color: var(--u-warn); }
.wh { display: flex; justify-content: space-between; gap: 8px; flex-wrap: wrap; margin-bottom: 8px; }
.lg { font-size: 10px; color: var(--u-muted); display: flex; gap: 10px; align-items: center; flex-wrap: wrap; }
.lg i { display: inline-block; width: 14px; height: 8px; border-radius: 2px; margin-right: 4px; vertical-align: -1px; }
.k-use { background: #4fa8f0; } .k-wt { height: 2px !important; background: #3f6283; vertical-align: 3px !important; }
.k-emp { background: repeating-linear-gradient(135deg, #5a2b2e 0 3px, #2a1d22 3px 7px); } .k-rf { background: #fff; width: 2px !important; } .k-out { background: rgba(255, 90, 90, .4); }
.nofc { font-size: 12px; color: var(--u-warn); margin-top: 6px; }
.leftout { margin-top: 6px; white-space: normal; }
.foot { display: flex; align-items: center; gap: 8px 22px; flex-wrap: wrap; }
.kv b { margin: 0 4px; } .kv small { color: var(--u-muted); font-size: 12px; }
.foot .btn { margin-left: auto; }
@media (max-width: 820px) {
  .stats { gap: 10px; } .st { padding-left: 10px; } .st .v { font-size: 19px; } .s { white-space: normal; }
  .tabs button span { display: block; margin: 0; }
  .foot .btn { margin-left: 0; width: 100%; }
}
</style>
