<script setup lang="ts">
/**
 * The week view (W2.150 rev 4 §3): one row per account on a 7-day axis. Bright bar = in use at the selected pace, thin line = has points
 * but waiting, stripes = empty, white tick = the account's refill (amber when points renew unused), red band over all rows = every account
 * out. It only places what the monitor computed; nothing is forecast here.
 */
import { computed } from 'vue';
import type { IntervalJson, WeekRowJson } from '../stores/usage';
import { MIN_LABEL_H, WEEK_MS, hrs, iv, pts, when, whenShort } from '../composables/runway';
import { vTip } from '../composables/tip';
import { pointsView, type PointsView } from '../composables/pointsUnit';

const props = defineProps<{
  rows: WeekRowJson[]; out: IntervalJson[]; both: IntervalJson[]; asOf: string; endIso: string; now: Date; inUseId: string | null | undefined;
  notes: Record<string, string>; provider: string; pv?: PointsView;
}>();
const emit = defineEmits<{ viewAccount: [accountId: string] }>();

// pts or /100 (W2.161): in /100 each row is that account's share of the provider total, so the rows add up to Left now.
const v = computed(() => props.pv ?? pointsView('pts', null));
const t0 = computed(() => Date.parse(props.asOf));
const pct = (iso: string): number => Math.max(0, Math.min(100, (Date.parse(iso) - t0.value) / WEEK_MS * 100));
const hasFlag = computed(() => props.out.length > 0);
const first = computed(() => (hasFlag.value ? 2 : 1));
const days = computed(() => {
  const out: { at: number; label: string; day: number; mid: number }[] = [];
  const d = new Date(t0.value); d.setHours(0, 0, 0, 0);
  for (let t = d.getTime(); t < t0.value + WEEK_MS; ) {
    const a = Math.max(t, t0.value), nextDay = new Date(t); nextDay.setDate(nextDay.getDate() + 1); nextDay.setHours(0, 0, 0, 0);
    const b = Math.min(nextDay.getTime(), t0.value + WEEK_MS);
    out.push({ at: t, label: new Date(t).toLocaleString('en-US', { weekday: 'short' }), day: new Date(t).getDate(), mid: ((a + b) / 2 - t0.value) / WEEK_MS * 100, ...(b - a < 0.06 * WEEK_MS ? { hide: true } : {}) } as never);
    t = nextDay.getTime();
  }
  return out;
});
const gridLines = computed(() => days.value.filter((d) => d.at > t0.value).map((d) => ((d.at - t0.value) / WEEK_MS) * 100));
const endLabel = (u: WeekRowJson['inUse'][number]): string => (u.endsBy === 'horizon' || u.hours < MIN_LABEL_H ? '' : whenShort(u.to, props.now));
const barWidth = (u: WeekRowJson['inUse'][number]): number => pct(u.to) - pct(u.from);
const endsText: Record<string, string> = { empty: 'empty', refill: 'its refill', horizon: 'end of the 7 days', switch: 'switch' };
const stateTip = (r: WeekRowJson, s: WeekRowJson['states'][number]): string => `${r.label} ${s.state === 'empty' ? 'empty' : 'has points, not in use'}\n${iv(s, props.now, props.endIso, true)}`;
const useTip = (r: WeekRowJson, u: WeekRowJson['inUse'][number]): string => `${r.label} in use ${iv(u, props.now, props.endIso, true)}\n${v.value.withUnit(u.pointsUsed)} · ${v.value.n(u.leftAtStart)} → ${v.value.n(u.leftAtEnd)} left\nends: ${endsText[u.endsBy]}`;
const lost = (r: WeekRowJson): number => (r.refills[0] && r.refills[0].unusedPoints > 0.5 ? r.refills[0].unusedPoints : 0);
const refillText = (r: WeekRowJson): string => (r.weekNotStarted ? '↻ at first use' : r.refillAt ? `↻ ${when(r.refillAt, props.now)}` : '↻ unknown');
const refillTip = (r: WeekRowJson): string => (r.weekNotStarted ? `Week not started: its 7 days begin at first use${r.weekStartsAt ? ` (forecast ${when(r.weekStartsAt, props.now)})` : ''}.` : `Weekly refill${r.refillAt ? '\n' + when(r.refillAt, props.now, true) : ''}${lost(r) ? `\n${v.value.withUnit(lost(r))} renew unused at this pace` : ''}`);
</script>

<template>
  <div class="wk" data-testid="week-view">
    <div v-if="hasFlag" class="flag" style="grid-row: 1"><em v-for="o in out" :key="o.from" :style="{ left: `${(pct(o.from) + pct(o.to)) / 2}%` }">out {{ hrs(o.hours) }}</em></div>
    <template v-for="(r, i) in rows" :key="r.accountId">
      <div class="wn" :style="{ gridRow: i + first }">
        <button type="button" class="lnk" v-tip="`${r.label} · view account ↓\n\n${notes[r.accountId] ?? ''}`" @click="emit('viewAccount', r.accountId)">{{ r.label }}</button>
        <i v-if="r.accountId === inUseId" class="dot" v-tip="'In use on this computer now'" />
      </div>
      <div class="wp num" :style="{ gridRow: i + first }" v-tip="v.unit === 'pts' ? `${pts(r.leftPoints)} of ${pts(r.fullPoints)} pts left now` : `${v.n(r.leftPoints)} of ${provider}'s 100 left now; full: ${v.n(r.fullPoints)}\n(${pts(r.leftPoints)} of ${pts(r.fullPoints)} pts)`">{{ v.n(r.leftPoints) }}<small>/{{ v.unit === 'pts' ? pts(r.fullPoints) : '100' }}</small></div>
      <div class="trk" :style="{ gridRow: i + first }" :data-account="r.accountId">
        <i v-for="(s, j) in r.states.filter((x) => x.state !== 'in-use')" :key="`s${j}`" :class="s.state === 'empty' ? 'emp' : 'wt'" :style="{ left: `${pct(s.from)}%`, width: `${pct(s.to) - pct(s.from)}%` }" v-tip="stateTip(r, s)" />
        <template v-for="(u, j) in r.inUse" :key="`u${j}`">
          <i class="use" :style="{ left: `${pct(u.from)}%`, width: `${barWidth(u)}%` }" v-tip="useTip(r, u)"><span :class="{ d: barWidth(u) >= 15, m: barWidth(u) >= 26 }">{{ endLabel(u) }}</span></i>
          <em v-if="endLabel(u) && barWidth(u) < 26 && pct(u.to) <= 80" class="ul" :class="{ d: barWidth(u) < 15 }" :style="{ left: `${pct(u.to)}%` }">{{ endLabel(u) }}</em>
        </template>
        <i v-for="(x, j) in r.refills" :key="`r${j}`" class="rf" :class="{ lost: x.unusedPoints > 0.5 }" :style="{ left: `${pct(x.at)}%` }"
          v-tip="`${r.label} refills to ${v.withUnit(x.refillsToPoints)}\n${when(x.at, now, true)}${x.unusedPoints > 0.5 ? `\n${v.withUnit(x.unusedPoints)} renew unused` : ''}`" />
      </div>
      <div class="wr num" :style="{ gridRow: i + first }" v-tip="refillTip(r)">{{ refillText(r) }}<b v-if="lost(r)" class="g-low"> {{ v.n(lost(r)) }} unused</b></div>
    </template>
    <div class="ov" :style="{ gridRow: `${first} / span ${rows.length}` }">
      <i v-for="g in gridLines" :key="g" class="gl" :style="{ left: `${g}%` }" />
      <i v-for="o in out" :key="`o${o.from}`" class="ob" :style="{ left: `${pct(o.from)}%`, width: `${pct(o.to) - pct(o.from)}%` }" v-tip="`All ${provider} accounts empty\n${iv(o, now, endIso)} · ${hrs(o.hours)}`" />
      <i v-for="o in both" :key="`b${o.from}`" class="ob both" :style="{ left: `${pct(o.from)}%`, width: `${pct(o.to) - pct(o.from)}%` }" v-tip="`Claude and Codex both out\n${iv(o, now, endIso)} · ${hrs(o.hours)}`" />
    </div>
    <div class="ax" :style="{ gridRow: first + rows.length }"><i v-for="d in days.filter((x) => !(x as any).hide)" :key="d.at" :style="{ left: `${d.mid}%` }">{{ d.label }}<b> {{ d.day }}</b></i></div>
  </div>
</template>

<style scoped>
.wk { display: grid; grid-template-columns: max-content max-content minmax(0, 1fr) max-content; grid-auto-rows: 18px; column-gap: 10px; row-gap: 7px; align-items: center; font-size: 12px; }
.num { font-variant-numeric: tabular-nums; }
.wn { grid-column: 1; font-weight: 600; white-space: nowrap; display: flex; align-items: center; gap: 5px; }
.lnk { color: var(--u-text); font-size: 13px; font-weight: 600; background: none; border: 0; padding: 0; cursor: pointer; font-family: inherit; }
.lnk:hover { text-decoration: underline; }
.dot { width: 7px; height: 7px; border-radius: 50%; background: var(--u-accent); box-shadow: 0 0 0 2px rgba(112, 189, 255, .25); }
.wp { grid-column: 2; text-align: right; font-size: 12px; font-weight: 700; }
.wp small { font-weight: 400; color: var(--u-muted); font-size: 11px; }
.wr { grid-column: 4; font-size: 11px; color: var(--u-muted); white-space: nowrap; }
.g-low { color: var(--u-warn); font-weight: 700; margin-left: 4px; }
.trk { grid-column: 3; position: relative; height: 16px; border-radius: 3px; background: var(--u-track); }
.wt { position: absolute; top: 7px; height: 2px; background: #3f6283; }
.emp { position: absolute; top: 0; bottom: 0; background: repeating-linear-gradient(135deg, #5a2b2e 0 3px, #2a1d22 3px 7px); }
.use { position: absolute; top: -1px; bottom: -1px; min-width: 3px; border-radius: 3px; background: #4fa8f0; overflow: hidden; text-align: right; font-size: 10px; font-weight: 700; line-height: 18px; color: #04233c; white-space: nowrap; }
.use span { padding-right: 5px; display: none; }
.use span.d { display: inline; }
.ul { position: absolute; top: 1px; margin-left: 4px; padding: 0 3px; border-radius: 2px; background: rgba(12, 17, 24, .8); color: #d4e9fb; font-style: normal; font-size: 10px; font-weight: 600; line-height: 14px; white-space: nowrap; pointer-events: none; display: none; }
.ul.d { display: block; }
.rf { position: absolute; top: -4px; bottom: -4px; width: 2px; margin-left: -1px; background: #fff; border-radius: 1px; }
.rf::before { content: ''; position: absolute; top: -2px; left: -2px; width: 6px; height: 6px; border-radius: 50%; background: inherit; }
.rf.lost { background: var(--u-warn); }
.ov { grid-column: 3; position: relative; align-self: stretch; pointer-events: none; }
.gl { position: absolute; top: 0; bottom: 0; width: 1px; background: rgba(255, 255, 255, .07); }
.ob { position: absolute; top: 0; bottom: 0; background: rgba(255, 90, 90, .16); border-left: 1px dashed #ff6b6b; border-right: 1px dashed #ff6b6b; pointer-events: auto; }
.ob.both { background: rgba(255, 60, 60, .42); border-style: solid; }
.flag { grid-column: 3; position: relative; height: 13px; align-self: end; }
.flag em { position: absolute; transform: translateX(-50%); font-style: normal; font-size: 10px; font-weight: 700; color: var(--u-danger); white-space: nowrap; text-transform: uppercase; letter-spacing: .04em; }
.ax { grid-column: 3; position: relative; height: 13px; font-size: 10px; color: var(--u-muted); }
.ax i { position: absolute; transform: translateX(-50%); font-style: normal; white-space: nowrap; }
.ax i b { font-weight: 400; }
@media (max-width: 820px), (max-width: 759px) {
  .wk { grid-template-columns: max-content max-content minmax(0, 1fr); column-gap: 8px; }
  .wr, .wp small { display: none; }
  .lnk { max-width: 64px; overflow: hidden; text-overflow: ellipsis; }
  .use span.d { display: none; }
  .use span.m { display: inline; }
  .ul.d { display: none; }
  .ul.m { display: block; }
  .ax i b { display: none; }
  .ax i:nth-child(even) { display: none; }
}
</style>
