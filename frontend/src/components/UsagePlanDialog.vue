<script setup lang="ts">
/**
 * "Suggested plan" (W2.150 rev 4 §8): the ONLY place that says what to do. It keeps the LEAST-WASTE order (`popupOnly`, W2.163) while the card's
 * forecast and week view drain the account in use first: the two orders are separate data, so this popup never reads `weekView`/`withoutResets`.
 * The least-waste order from the same simulation family as the week view,
 * "use now" with the existing Switch action, the limit resets the plan would use, and each account's note verbatim. Advice only: it does not
 * apply the notes and it is never sent to agents (the MCP tool carries no recommendation).
 */
import { computed, ref } from 'vue';
import type { AccountSnapshot, PaceHorizon, ProviderPace, SourceKind } from '../stores/usage';
import { pointsView, type PointsUnit } from '../composables/pointsUnit';
import { hl, hrs, inSpan, pts, r1, shortDay, shortWhen, when, providerName, weekRows } from '../composables/runway';

const props = defineProps<{ start: SourceKind; pace: Partial<Record<SourceKind, ProviderPace>>; tabs: Record<SourceKind, PaceHorizon>; accounts: AccountSnapshot[]; now: Date; inUse: Partial<Record<SourceKind, string | null>>; unit?: PointsUnit }>();
const emit = defineEmits<{ close: []; switch: [accountId: string, service: SourceKind] }>();
const kind = ref<SourceKind>(props.start);
const p = computed(() => props.pace[kind.value]);
const h = computed(() => props.tabs[kind.value]);
const f = computed(() => p.value?.forecast?.byHorizon[h.value] ?? null);
const pv = computed(() => pointsView(props.unit ?? 'pts', p.value?.forecast?.leftNow.fullPoints));
const end = computed(() => p.value?.forecast?.horizonEnd ?? '');
const po = computed(() => f.value?.popupOnly ?? null);
// The plan's own out (least-waste order, no limit resets) decides whether it needs limit resets. An older monitor without it falls back to the card data.
const planOut = computed(() => po.value?.out ?? f.value?.withoutResets.out ?? []);
const planResetsOut = computed(() => po.value?.withResets ?? f.value?.withResets ?? {out: [], outHours: 0});
const withResets = computed(() => planOut.value.length > 0);
const seqRows = computed(() => (withResets.value ? po.value?.weekViewWithResets : po.value?.weekView ?? f.value?.weekView?.rows) ?? []);
const seq = computed(() => seqRows.value.flatMap((r) => r.inUse.map((u) => ({ ...u, label: r.label }))).sort((a, b) => Date.parse(a.from) - Date.parse(b.from)));
const names = computed(() => [...new Set(seq.value.map((s) => s.label))]);
const noteOf = (label: string): string => props.accounts.find((a) => a.label === label)?.notes ?? '';
const ms = (iso: string): number => Date.parse(iso);
const useNow = computed(() => po.value?.useNow ?? null);
const isCurrent = computed(() => !!useNow.value && useNow.value.accountId === props.inUse[kind.value]);
void weekRows;
</script>

<template>
  <div class="scrim" role="dialog" aria-modal="true" aria-labelledby="plan-title" data-testid="plan-dialog" @click.self="emit('close')" @keydown.esc="emit('close')">
    <div class="pop">
      <h3 id="plan-title"><span>Suggested plan</span><button type="button" class="x" aria-label="Close" @click="emit('close')">✕</button></h3>
      <p class="sub">Least-waste order only · your notes are not applied · not sent to agents</p>
      <div class="ptabs" role="group" aria-label="Provider">
        <button v-for="k in (['claude', 'codex'] as const)" :key="k" type="button" :aria-pressed="kind === k" @click="kind = k">{{ providerName(k) }}</button>
      </div>
      <p v-if="!f || !po" class="mut" data-testid="plan-none">No plan at the {{ hl(h) }} window: the pace there is not measured well enough.</p>
      <p v-else-if="!seq.length || !useNow" class="mut" data-testid="plan-none">No use seen in the last {{ hl(h) }}: nothing to plan.</p>
      <template v-else>
        <div class="usenow" data-testid="use-now">
          <span class="mut">Use now</span><b>{{ useNow.label }}</b>
          <span class="mut num grow">until {{ when(useNow.until, now, true) }} · {{ pv.withUnit(useNow.points) }}<template v-if="isCurrent"> · in use</template></span>
          <button v-if="!isCurrent" type="button" class="btn" data-testid="plan-switch" @click="emit('switch', useNow.accountId, kind)">Switch to {{ useNow.label }}</button>
        </div>
        <p class="mut num meta">At {{ pv.rate(f.rate) }} {{ pv.rateUnit }} (last {{ hl(h) }})<template v-if="withResets"> · with {{ po.limitResetsApplied.length }} weekly limit resets<template v-if="planResetsOut.out.length"> · still out {{ hrs(planResetsOut.outHours) }}</template><template v-else>, no out</template></template><template v-else> · no limit reset needed</template></p>
        <div class="tw"><table class="tbl num" data-testid="plan-table">
          <thead><tr><th>Account</th><th>From</th><th>To</th><th>In</th><th class="r">{{ pv.unit === 'pts' ? 'pts' : '/100' }}</th></tr></thead>
          <tbody><tr v-for="(s, i) in seq" :key="i"><td><b>{{ s.label }}</b><template v-if="s.limitReset"> <span class="rs" title="Weekly limit reset used">↺</span></template></td><td>{{ shortWhen(s.from) }}</td><td>{{ ms(s.to) >= ms(end) - 60000 ? 'after ' + shortWhen(end) : shortWhen(s.to) }}</td><td>{{ inSpan(s.from, now) }}</td><td class="r">{{ pv.n(s.pointsUsed) }}</td></tr></tbody>
        </table></div>
        <template v-if="po.limitResetsApplied.length">
          <div class="lab">Limit resets ↺</div>
          <div class="tw"><table class="tbl num" data-testid="limit-reset-table">
            <thead><tr><th>Account</th><th>Use on</th><th>In</th><th>Expires</th></tr></thead>
            <tbody><tr v-for="x in po.limitResetsApplied" :key="x.at" data-testid="limit-reset-entry"><td><b>{{ x.label }}</b></td><td>{{ shortWhen(x.at) }}</td><td>{{ inSpan(x.at, now) }}</td><td>{{ shortDay(x.expiresAt) }}</td></tr></tbody>
          </table></div>
        </template>
        <div class="lab top">Notes, not applied above</div>
        <p v-for="nm in names" :key="nm" class="pnote"><b>{{ nm }}.</b> {{ noteOf(nm) }}</p>
      </template>
    </div>
  </div>
</template>

<style scoped>
.scrim { position: fixed; inset: 0; background: rgba(3, 7, 12, .72); display: flex; align-items: flex-start; justify-content: center; padding: 5vh 12px; overflow: auto; z-index: 50; }
.pop { background: var(--u-surface, #171e26); border: 1px solid #2f4a63; border-radius: 10px; padding: 16px 18px; width: min(720px, 100%); color: var(--u-text); font-size: 13px; }
h3 { margin: 0; font-size: 15px; display: flex; justify-content: space-between; align-items: center; }
.x { background: none; border: 0; color: var(--u-muted); cursor: pointer; font-size: 14px; }
.sub { font-size: 11px; color: var(--u-muted); margin: 3px 0 12px; }
.ptabs { display: flex; gap: 6px; margin-bottom: 12px; }
.ptabs button { color: var(--u-text); background: transparent; border: 1px solid var(--u-border); border-radius: 6px; padding: 3px 12px; cursor: pointer; font-family: inherit; }
.ptabs button[aria-pressed='true'] { background: #193c56; border-color: var(--u-accent); }
.usenow { display: flex; align-items: baseline; gap: 8px; flex-wrap: wrap; background: var(--u-raised, #202a36); border-radius: 8px; padding: 9px 12px; }
.usenow b { font-size: 17px; }
.grow { flex: 1; }
.mut { color: var(--u-muted); }
.meta { font-size: 12px; margin: 10px 0 0; }
.num { font-variant-numeric: tabular-nums; }
.btn { color: var(--u-accent); background: transparent; border: 1px solid var(--u-accent); border-radius: 6px; padding: 5px 12px; cursor: pointer; font-family: inherit; }
.tw { overflow-x: auto; margin: 12px 0 6px; }
.tbl { width: 100%; border-collapse: collapse; font-size: 12px; white-space: nowrap; }
.tbl th { text-align: left; font-size: 10px; letter-spacing: .06em; text-transform: uppercase; color: var(--u-muted); font-weight: 700; padding: 3px 12px 5px 0; border-bottom: 1px solid var(--u-border); }
.tbl td { padding: 5px 12px 5px 0; border-top: 1px solid var(--u-border); }
.tbl tbody tr:first-child td { border-top: 0; }
.tbl .r { text-align: right; padding-right: 0; }
.rs { color: var(--u-warn); }
.lab { font-size: 10px; letter-spacing: .06em; text-transform: uppercase; color: var(--u-muted); font-weight: 700; }
.lab.top { margin-top: 12px; }
.pnote { font-size: 12px; color: #c3cedb; margin: 6px 0; }
.pnote b { color: var(--u-text); }
</style>
