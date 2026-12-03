<script setup lang="ts">
/**
 * One service group (Claude or Codex) of the Account usage page: heading with the count, the hint that section toggles apply to
 * every card of the group, Expand all / Collapse all (only this group's own sections), the legend of the two bars, then the account
 * cards in the monitor's order (3 columns from 1350 px, 2 from 1100 px, 1 below). A group with no accounts keeps its heading.
 * The open/closed state of the sections is NOT kept here: it is the page's (service, section) value, passed down as `isOpen`.
 */
import { computed, nextTick, ref, watch } from 'vue';
import type { SectionView } from '../composables/usageCards';
import type {PlanMap,AccountSnapshot} from '../stores/usage';
import { SORT_OPTIONS } from '../composables/usageSort';
import type { SortOption } from '../composables/usageSort';
import UsageAccountCard from './UsageAccountCard.vue';

const props = defineProps<{
  planMap?:PlanMap; accounts?:AccountSnapshot[]; section: SectionView; busy: boolean; busyAccountId: string | null; busySource: 'claude' | 'codex' | null;
  busyKind: 'refresh' | 'login' | 'finish' | 'cancel' | 'add' | 'edit' | null; loginRunning: boolean; loginAccountId: string | null; reachable: boolean;
  isOpen: (service: 'claude' | 'codex', key: string) => boolean; allOpen: boolean; noneOpen: boolean; sort: SortOption;
}>();
const emit = defineEmits<{
  add: []; refresh: [accountId: string]; login: [accountId: string]; edit: [accountId: string]; remove: [accountId: string]; done: []; cancel: []; switch: [accountId: string, usageOnly?: boolean];
  toggle: [key: string]; setAll: [open: boolean]; sort: [value: SortOption];
}>();
const hint = computed(() => `Section toggles apply to all ${props.section.title} cards`);
const sortOptions = computed(() => SORT_OPTIONS[props.section.source]);
const sortId = computed(() => `${props.section.id}-sort`);

// A card that moves is re-inserted by Vue, which makes the browser drop the focus that was inside it: put it back on the same element.
const grid = ref<{ $el: HTMLElement } | null>(null);
watch(() => props.section.cards.map((c) => c.key).join('|'), () => {
  const el = document.activeElement;
  const host = grid.value?.$el;
  if (!(el instanceof HTMLElement) || !host?.contains(el)) return;
  void nextTick(() => { if (el.isConnected && document.activeElement !== el) el.focus({ preventScroll: true }); });
}, { flush: 'pre' });
</script>

<template>
  <section class="service" :aria-labelledby="section.id" :data-section="section.source">
    <div class="service-heading">
      <div>
        <div class="service-title">
          <h2 :id="section.id">{{ section.title }}</h2>
          <span class="count">{{ section.count }} {{ section.count === 1 ? 'account' : 'accounts' }}</span>
        </div>
        <p class="hint" data-testid="group-hint">{{ hint }}<template v-if="section.count > 0"> · <span class="legend-item"><i aria-hidden="true" /> usage</span> · <span class="legend-item"><i class="time" aria-hidden="true" /> time gone</span></template></p>
      </div>
      <div v-if="section.count > 0" class="group-actions">
        <label class="sort" :for="sortId">
          <span>Sort</span>
          <select :id="sortId" :value="sort" :aria-label="`Sort ${section.title} accounts`" data-action="sort" @change="emit('sort', ($event.target as HTMLSelectElement).value as SortOption)">
            <option v-for="o in sortOptions" :key="o.id" :value="o.id">{{ o.label }}</option>
          </select>
        </label>
        <button type="button" data-action="expand-all" :disabled="allOpen" :aria-label="`Expand all ${section.title} sections`" @click="emit('setAll', true)">Expand all</button>
        <button type="button" data-action="collapse-all" :disabled="noneOpen" :aria-label="`Collapse all ${section.title} sections`" @click="emit('setAll', false)">Collapse all</button>
      </div>
    </div>

    <div v-if="section.count === 0" class="empty">
      <h3>No {{ section.title }} accounts yet</h3>
      <p>Add an account with {{ section.title }} to see {{ section.source === 'codex' ? 'weekly usage' : 'its limits' }} here.</p>
      <button type="button" :disabled="busy || loginRunning || !reachable" @click="emit('add')">Add account</button>
    </div>
    <TransitionGroup v-else ref="grid" tag="div" name="card-move" class="grid" :class="`grid-${section.source}`">
      <UsageAccountCard
        v-for="card in section.cards" :plan-map="planMap" :plan-refs="accounts?.find(a=>a.id===card.accountId)?.planRefs" :key="card.key" :card="card" :busy="busy" :is-open="isOpen"
        :refreshing="busyKind === 'refresh' && (busyAccountId === null || (busyAccountId === card.accountId && (busySource === null || busySource === card.source)))"
        :login-running="loginRunning" :login-here="loginAccountId === card.accountId" :reachable="reachable"
        @toggle="(key) => emit('toggle', key)"
        @refresh="emit('refresh', card.accountId)" @login="emit('login', card.accountId)" @edit="emit('edit', card.accountId)" @switch="(usageOnly) => emit('switch', card.accountId, usageOnly)"
        @remove="emit('remove', card.accountId)" @done="emit('done')" @cancel="emit('cancel')"
      />
    </TransitionGroup>
  </section>
</template>

<style scoped>
.service { margin-bottom: 28px; }
.service-heading { display: flex; justify-content: space-between; align-items: center; gap: 12px; margin-bottom: 12px; flex-wrap: wrap; }
.service-title { display: flex; align-items: baseline; gap: 10px; }
h2 { margin: 0; font-size: 18px; line-height: 24px; scroll-margin-top: 56px; }
.count { color: var(--u-muted); font-size: 12px; }
.hint { margin: 3px 0 0; font-size: 12px; color: var(--u-muted); }
.legend-item { display: inline-flex; align-items: center; gap: 5px; }
.legend-item i { width: 16px; height: 5px; background: var(--u-good); border-radius: 6px; display: inline-block; }
.legend-item i.time { height: 3px; background: var(--u-elapsed); }
.group-actions { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; }
.group-actions button, .empty button { font: inherit; font-size: 12px; border: 1px solid #50657b; border-radius: 6px; background: transparent; color: #cfe7ff; padding: 5px 10px; min-height: 32px; cursor: pointer; white-space: nowrap; }
.group-actions button:hover:not(:disabled), .empty button:hover:not(:disabled) { background: #24384d; }
.group-actions button:disabled, .empty button:disabled { opacity: 0.55; cursor: not-allowed; }
.group-actions button:focus-visible, .empty button:focus-visible { outline: 2px solid var(--u-focus); outline-offset: 3px; }
.sort { display: inline-flex; flex-wrap: wrap; min-width: 0; max-width: 100%; align-items: center; gap: 6px; font-size: 12px; color: var(--u-muted); }
.sort select { max-width: 100%; min-width: 0; font: inherit; font-size: 12px; border: 1px solid #50657b; border-radius: 6px; background: #1b2b3c; color: #cfe7ff; padding: 5px 8px; min-height: 32px; cursor: pointer; }
.sort select:hover { background: #24384d; }
.sort select:focus-visible { outline: 2px solid var(--u-focus); outline-offset: 3px; }
.grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 16px; align-items: stretch; }
.empty { border: 1px solid var(--u-border); border-radius: 8px; background: var(--u-surface); padding: 20px; }
.empty h3 { margin: 0; font-size: 16px; }
.empty p { margin: 8px 0 16px; color: var(--u-muted); font-size: 13px; }
/* The move of a card when the order changes (the TransitionGroup adds the -move class while it slides). */
.card-move-move { transition: transform 0.35s ease; }
@media (prefers-reduced-motion: reduce) { .card-move-move { transition: none; } }
@media (max-width: 1349px) { .grid { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
@media (max-width: 1099px) { .grid { grid-template-columns: 1fr; } }
@media (max-width: 759px) { .group-actions button, .sort select { min-height: 44px; } .service-heading { align-items: flex-start; } }
</style>
