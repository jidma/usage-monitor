<script setup lang="ts">
/**
 * "Pace · last 7 days" (W2.164): the provider's pace as an hourly series, each point the 6 h rolling pace (the pace tabs' rules S1-S5), computed
 * by the monitor from its stored history. This component only draws it: a null rate breaks the line (nothing is interpolated), a point graded
 * "low" is drawn fainter, the dashed line is the no-out pace, ticks mark weekly refills and used limit resets. Hover or keyboard focus reads one
 * point. It follows the pts | /100 toggle through `pv`. Plain SVG; no library.
 */
import { computed, ref } from 'vue';
import type { PaceHistory } from '../stores/usage';
import type { PointsView } from '../composables/pointsUnit';
import { gaps, geometry, lastWithRate, linePaths, nearest, VB_H, VB_W } from '../composables/paceChart';
import { whenShort } from '../composables/runway';
import { vTip } from '../composables/tip';

const props = withDefaults(defineProps<{ history?: PaceHistory | null; noOut?: number | null; pv: PointsView; now: Date; provider: string; open?: boolean }>(), { open: true }); // absent = shown (a Vue boolean prop would otherwise default to false)
const emit = defineEmits<{ toggle: [] }>();
const isOpen = computed(() => props.open);

const pts = computed(() => props.history?.points ?? []);
const g = computed(() => (props.history ? geometry(props.history, props.noOut) : null));
const paths = computed(() => (g.value ? linePaths(pts.value, g.value) : { solid: '', faint: '' }));
const holes = computed(() => (g.value ? gaps(pts.value, g.value) : []));
const hasLine = computed(() => pts.value.some((p) => p.rate !== null));
const noOutY = computed(() => (g.value && typeof props.noOut === 'number' ? g.value.y(props.noOut) : null));
const markers = computed(() => (g.value && props.history ? props.history.markers.map((m) => ({ ...m, left: g.value!.x(m.t) })) : []));
const days = computed(() => {
  const h = props.history;
  if (!h) return [];
  const t0 = Date.parse(h.from), t1 = Date.parse(h.to), out: { left: number; label: string; day: number }[] = [];
  const d = new Date(t0); d.setHours(0, 0, 0, 0);
  for (d.setDate(d.getDate() + 1); d.getTime() < t1; d.setDate(d.getDate() + 1)) {
    const left = ((d.getTime() - t0) / (t1 - t0)) * 100;
    if (left > 4 && left < 96) out.push({ left, label: d.toLocaleString('en-US', { weekday: 'short' }), day: d.getDate() });
  }
  return out;
});

const active = ref<number | null>(null);
const idx = computed(() => (active.value !== null && active.value < pts.value.length ? active.value : null));
const cursor = computed(() => (idx.value !== null && g.value ? { left: g.value.x(pts.value[idx.value].t), top: pts.value[idx.value].rate === null ? null : (g.value.y(pts.value[idx.value].rate!) / VB_H) * 100 } : null));
const unit = computed(() => props.pv.rateUnit);
const readout = computed(() => {
  if (!props.history || !pts.value.length) return '';
  const i = idx.value;
  if (i === null) {
    const l = lastWithRate(pts.value);
    if (l < 0) return 'no readings';
    // The newest point can be a gap (the monitor was down): then say when the last figure is from instead of calling it "latest".
    return l === pts.value.length - 1 ? `latest · ${props.pv.rate(pts.value[l].rate!)} ${unit.value}` : `last reading · ${props.pv.rate(pts.value[l].rate!)} ${unit.value} · ${whenShort(pts.value[l].t, props.now)}`;
  }
  const p = pts.value[i], at = whenShort(p.t, props.now);
  if (p.rate === null) return `${at} · no readings`;
  return `${at} · ${props.pv.rate(p.rate)} ${unit.value}${p.grade === 'low' ? ' · unreliable' : p.grade === 'idle' ? ' · no use' : ''}`;
});
const yLabel = computed(() => (g.value ? `${props.pv.rate(g.value.yMax)} ${unit.value}` : ''));
const tip = 'The provider pace over the last 7 days, one point per hour. Each point is the pace over the 6 h before it, measured with the same rules as the pace tabs.\nA break in the line = the monitor had no readings (nothing is guessed). Fainter = unreliable (too few 1% steps or partly covered).\nDashed = the pace below which no account runs out. Ticks: weekly refills (white), limit resets used (amber).';
const markerTip = (m: { kind: string; label: string; t: string }): string => `${m.label} ${m.kind === 'refill' ? 'refilled' : 'used a weekly limit reset'}\n${whenShort(m.t, props.now)}`;

function onMove(e: PointerEvent): void {
  const el = e.currentTarget as HTMLElement | null, r = el?.getBoundingClientRect();
  if (!r || !g.value || r.width <= 0) return;
  active.value = nearest(pts.value, g.value, (e.clientX - r.left) / r.width);
}
function onKey(e: KeyboardEvent): void {
  if (!pts.value.length) return;
  const n = pts.value.length, cur = idx.value ?? Math.max(0, lastWithRate(pts.value));
  const step = e.key === 'ArrowLeft' ? -1 : e.key === 'ArrowRight' ? 1 : 0;
  if (step) { active.value = Math.max(0, Math.min(n - 1, cur + step * (e.shiftKey ? 6 : 1))); e.preventDefault(); }
  else if (e.key === 'Home') { active.value = 0; e.preventDefault(); }
  else if (e.key === 'End') { active.value = n - 1; e.preventDefault(); }
  else if (e.key === 'Escape') active.value = null;
}
const ariaLabel = computed(() => `${props.provider} pace over the last 7 days. ${readout.value}`);
</script>

<template>
  <div class="chart" data-testid="pace-chart">
    <div class="ch-head">
      <button type="button" class="lab fold" data-testid="pace-toggle" :aria-expanded="isOpen" v-tip="tip" @click="emit('toggle')"><span class="chev" aria-hidden="true">{{ isOpen ? '▾' : '▸' }}</span> Pace · last 7 days ⓘ</button>
      <span v-if="isOpen" class="readout num" data-testid="pace-readout" aria-live="polite">{{ readout }}</span>
    </div>
    <div v-if="isOpen && history && pts.length && hasLine" class="plot" data-testid="pace-plot" tabindex="0" role="img" :aria-label="ariaLabel"
      @pointermove="onMove" @pointerdown="onMove" @pointerleave="active = null" @focus="active = idx ?? Math.max(0, lastWithRate(pts))" @blur="active = null" @keydown="onKey">
      <svg :viewBox="`0 0 ${VB_W} ${VB_H}`" preserveAspectRatio="none" aria-hidden="true">
        <line v-if="noOutY !== null" class="noout" data-testid="pace-no-out" x1="0" :y1="noOutY" :x2="VB_W" :y2="noOutY" vector-effect="non-scaling-stroke" />
        <path v-if="paths.faint" class="ln faint" data-testid="pace-faint" :d="paths.faint" vector-effect="non-scaling-stroke" />
        <path v-if="paths.solid" class="ln" data-testid="pace-line" :d="paths.solid" vector-effect="non-scaling-stroke" />
      </svg>
      <i v-for="(gp, i) in holes" :key="`g${i}`" class="gap" data-testid="pace-gap" :style="{ left: `${gp.left}%`, width: `${gp.width}%` }" />
      <i v-for="(m, i) in markers" :key="`m${i}`" class="mk" :class="m.kind === 'refill' ? 'rf' : 'lr'" :data-testid="m.kind === 'refill' ? 'pace-refill' : 'pace-limit-reset'" :style="{ left: `${m.left}%` }" v-tip="markerTip(m)" />
      <template v-if="cursor">
        <i class="cur" :style="{ left: `${cursor.left}%` }" />
        <i v-if="cursor.top !== null" class="dot" :style="{ left: `${cursor.left}%`, top: `${cursor.top}%` }" />
      </template>
      <span class="ymax num">{{ yLabel }}</span>
    </div>
    <div v-else-if="isOpen" class="plot none" data-testid="pace-empty">No pace history yet</div>
    <div v-if="isOpen" class="ax" aria-hidden="true"><i v-for="d in days" :key="d.left" :style="{ left: `${d.left}%` }">{{ d.label }}<b> {{ d.day }}</b></i></div>
  </div>
</template>

<style scoped>
.chart { min-width: 0; }
.ch-head { display: flex; justify-content: space-between; align-items: baseline; gap: 8px; margin-bottom: 5px; min-height: 16px; }
.lab { font-size: 10px; letter-spacing: .06em; text-transform: uppercase; color: var(--u-muted); font-weight: 700; }
.fold { background: none; border: 0; padding: 0; cursor: pointer; font-family: inherit; text-align: left; }
.fold:hover, .fold:focus-visible { color: var(--u-text); }
.fold:focus-visible { outline: 2px solid var(--u-focus); outline-offset: 2px; border-radius: 3px; }
.chev { display: inline-block; width: 1em; }
.readout { font-size: 11px; color: var(--u-muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; min-width: 0; }
.num { font-variant-numeric: tabular-nums; }
.plot { position: relative; height: 58px; border-bottom: 1px solid var(--u-border); background: linear-gradient(to bottom, transparent calc(50% - .5px), rgba(255, 255, 255, .06) calc(50% - .5px) calc(50% + .5px), transparent calc(50% + .5px)); cursor: crosshair; touch-action: pan-y; outline-offset: 2px; }
.plot.none { display: flex; align-items: center; justify-content: center; color: var(--u-muted); font-size: 11px; cursor: default; }
.plot svg { display: block; width: 100%; height: 100%; }
.ln { fill: none; stroke: #4fa8f0; stroke-width: 1.8; stroke-linejoin: round; stroke-linecap: round; }
.ln.faint { stroke: rgba(79, 168, 240, .38); stroke-dasharray: 2 2; }
.noout { stroke: rgba(240, 180, 41, .55); stroke-width: 1; stroke-dasharray: 4 3; }
.gap { position: absolute; top: 0; bottom: 0; background: repeating-linear-gradient(135deg, rgba(255, 255, 255, .09) 0 2px, transparent 2px 6px); pointer-events: none; }
.mk { position: absolute; bottom: 0; width: 2px; height: 9px; transform: translateX(-1px); }
.mk.rf { background: #fff; opacity: .85; }
.mk.lr { background: #f0b429; }
.mk::before { content: ''; position: absolute; left: -5px; right: -5px; top: -4px; bottom: 0; }
.cur { position: absolute; top: 0; bottom: 0; width: 1px; background: rgba(255, 255, 255, .35); pointer-events: none; }
.dot { position: absolute; width: 7px; height: 7px; margin: -3.5px 0 0 -3.5px; border-radius: 50%; background: #4fa8f0; border: 1.5px solid #fff; pointer-events: none; }
.ymax { position: absolute; left: 2px; top: 1px; font-size: 9px; color: var(--u-muted); pointer-events: none; }
.ax { position: relative; height: 14px; font-size: 10px; color: var(--u-muted); }
.ax i { position: absolute; top: 2px; transform: translateX(-50%); font-style: normal; white-space: nowrap; }
.ax b { font-weight: 400; opacity: .75; }
@media (max-width: 480px) { .ax b { display: none; } }
</style>
