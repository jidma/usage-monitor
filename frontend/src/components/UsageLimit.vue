<script setup lang="ts">
/**
 * One limit of an account card (Session, Weekly, Fable weekly, Codex weekly) as a collapsible section (design v3).
 *
 * Collapsed it is exactly: the header button (chevron, name, "67% used" and for Codex "33% left"), the usage bar with the thinner
 * elapsed bar, and the text under them ("4 of 7 days gone" / "Resets in 3 d"). Open it adds the pace table (1 h, 6 h, 12 h, 24 h
 * with projected finish and Before / After reset), the caption and the exact reset with the named time zone. The section owns NO
 * state: `open` comes from the page-level (service, section) value, so every card of the service shows the same sections open.
 * The limit sits in its own row of the section grid (CSS subgrid), so corresponding limits of neighbouring cards line up.
 */
import { computed } from 'vue';
import type { LimitView } from '../composables/usageCards';
import UsageMeter from './UsageMeter.vue';

const props = defineProps<{ limit: LimitView; cardKey: string; label: string; service: 'claude' | 'codex'; open: boolean; row: number }>();
const emit = defineEmits<{ toggle: [] }>();
const slug = computed(() => `${props.cardKey.replace(/[^a-z0-9]+/gi, '-')}-${props.limit.key}`);
const serviceName = computed(() => (props.service === 'claude' ? 'Claude' : 'Codex'));
</script>

<template>
  <section class="limit synced-section" :style="{ gridRow: String(row) }" :data-limit="limit.key">
    <h4>
      <button class="section-toggle" type="button" :aria-expanded="open" :aria-controls="`lim-${slug}`" @click="emit('toggle')">
        <span class="toggle-label"><span class="chevron" aria-hidden="true">›</span>{{ limit.title }}</span>
        <span class="value" :class="limit.tone">{{ limit.usedText }}<template v-if="limit.leftText"> · {{ limit.leftText }}</template></span>
        <span class="sr-only">; toggles this section for every {{ serviceName }} account</span>
      </button>
    </h4>
    <UsageMeter :limit="limit" :name="label" />
    <div v-show="open" :id="`lim-${slug}`" class="expanded" data-testid="limit-panel">
      <template v-if="limit.note">
        <p class="note">{{ limit.note.text }}</p>
        <p v-if="limit.note.sub" class="note sub">{{ limit.note.sub }}</p>
      </template>
      <p v-if="!limit.notStarted" class="exact-reset" data-testid="exact-reset">{{ limit.exactReset }}</p>
    </div>
  </section>
</template>

<style scoped>
.limit { padding: 8px 0 10px; border-top: 1px solid #303b47; min-width: 0; align-self: stretch; }
h4 { margin: 0; font-size: 13px; }
.section-toggle {
  display: flex; justify-content: space-between; align-items: center; gap: 8px; width: 100%; min-height: 32px; padding: 3px 0; margin-bottom: 4px;
  border: 0; background: transparent; color: var(--u-text); font: inherit; font-size: 13px; text-align: left; cursor: pointer; border-radius: 3px; font-variant-numeric: tabular-nums;
}
.section-toggle:hover:not(:disabled) { background: transparent; }
.section-toggle:focus-visible { outline: 2px solid var(--u-focus); outline-offset: 3px; }
.section-toggle:hover .toggle-label { color: var(--u-accent); }
.toggle-label { display: flex; gap: 6px; align-items: center; font-weight: 600; }
.chevron { color: var(--u-accent); display: inline-block; font-size: 20px; line-height: 20px; width: 10px; }
.section-toggle[aria-expanded='true'] .chevron { transform: rotate(90deg); }
.value { font-size: 12px; text-align: right; }
.good { color: var(--u-good); }
.warn { color: var(--u-warn); }
.danger { color: var(--u-danger); }
.muted { color: var(--u-muted); }
.expanded { margin-top: 10px; font-size: 12px; line-height: 17px; color: var(--u-muted); }
table { width: 100%; table-layout: fixed; border-collapse: collapse; font-size: 12px; line-height: 17px; background: #121923; border: 1px solid var(--u-border); font-variant-numeric: tabular-nums; }
th, td { padding: 7px 8px; text-align: left; vertical-align: top; border-bottom: 1px solid #293440; overflow-wrap: anywhere; }
thead th { font-weight: 500; color: var(--u-muted); }
tbody th { font-weight: 500; color: var(--u-text); }
th:first-child, th:nth-child(2) { width: max(19%, 48px); white-space: nowrap; }
td small { display: block; font-size: 12px; font-weight: 400; }
caption { caption-side: bottom; padding: 8px; text-align: left; font-size: 12px; border: 1px solid var(--u-border); border-top: 0; color: var(--u-muted); background: #121923; }
caption span { display: block; }
.forecast-note { margin: 8px 0 0; }
.note { margin: 0; }
.note.sub { margin-top: 2px; }
.exact-reset { margin: 6px 0 0; }
.sr-only { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip: rect(0, 0, 0, 0); white-space: nowrap; border: 0; }
@media (max-width: 1099px) { .limit { grid-row: auto !important; } }
@media (max-width: 759px) { .section-toggle { min-height: 44px; flex-wrap: wrap; } }
@media (max-width: 379px) { td, th { padding: 7px 6px; } }
</style>
