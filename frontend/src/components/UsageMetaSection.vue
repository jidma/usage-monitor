<script setup lang="ts">
/**
 * A metadata section of a card (Limit resets, Plan & credits): no usage bar. Its header carries one useful value ("4 available",
 * "Max"); the details are shown when the section is open. Observational values only; redeeming or buying is out of scope here.
 * Like the limits, it owns no state: `open` is the page-level (service, section) value.
 */
import { computed } from 'vue';
import type { MetaView } from '../composables/usageCards';

const props = defineProps<{
  title: string; meta: MetaView; cardKey: string; sectionKey: string; service: 'claude' | 'codex'; open: boolean; row: number;
  /** The header value is a preview of the content (Notes): it is shown only while the section is collapsed. */
  previewWhenClosed?: boolean;
  /** A muted line above the details (what the content is). */
  caption?: string;
}>();
const emit = defineEmits<{ toggle: [] }>();
const panelId = computed(() => `meta-${props.cardKey.replace(/[^a-z0-9]+/gi, '-')}-${props.sectionKey}`);
const serviceName = computed(() => (props.service === 'claude' ? 'Claude' : 'Codex'));
</script>

<template>
  <section class="meta synced-section" :style="{ gridRow: String(row) }" :data-section="sectionKey">
    <h4>
      <button class="section-toggle" type="button" :aria-expanded="open" :aria-controls="panelId" @click="emit('toggle')">
        <span class="toggle-label"><span class="chevron" aria-hidden="true">›</span>{{ title }}</span>
        <span v-if="!(previewWhenClosed && open)" class="value" :class="{ preview: previewWhenClosed }">{{ meta.value }}</span>
        <span class="sr-only">; toggles this section for every {{ serviceName }} account</span>
      </button>
    </h4>
    <div v-show="open" :id="panelId" class="expanded" data-testid="meta-panel">
      <p v-if="caption" class="caption">{{ caption }}</p>
      <p v-for="(line, i) in meta.lines" :key="i" :class="{ text: previewWhenClosed }">{{ line }}</p>
      <ul v-if="meta.items.length > 0">
        <li v-for="(item, i) in meta.items" :key="i">{{ item }}</li>
      </ul>
    </div>
  </section>
</template>

<style scoped>
.synced-section { border-top: 1px solid #303b47; min-width: 0; padding: 6px 0 8px; align-self: stretch; }
h4 { margin: 0; font-size: 13px; }
.section-toggle {
  display: flex; justify-content: space-between; align-items: center; gap: 8px; width: 100%; min-height: 32px; padding: 3px 0;
  border: 0; background: transparent; color: var(--u-text); font: inherit; font-size: 12px; text-align: left; cursor: pointer; border-radius: 3px;
}
.section-toggle:hover:not(:disabled) { background: transparent; }
.section-toggle:focus-visible { outline: 2px solid var(--u-focus); outline-offset: 3px; }
.section-toggle:hover .toggle-label { color: var(--u-accent); }
.toggle-label { display: flex; gap: 6px; align-items: center; font-weight: 600; font-size: 13px; }
.chevron { color: var(--u-accent); display: inline-block; font-size: 20px; line-height: 20px; width: 10px; }
.section-toggle[aria-expanded='true'] .chevron { transform: rotate(90deg); }
.value { color: var(--u-muted); white-space: nowrap; }
.value.preview { min-width: 0; overflow: hidden; text-overflow: ellipsis; font-style: italic; }
.toggle-label { flex-shrink: 0; }
.expanded { margin-top: 8px; font-size: 12px; line-height: 17px; color: var(--u-muted); }
.expanded p { margin: 0 0 4px; }
.expanded .caption { font-size: 11px; opacity: 0.85; }
.expanded .text { white-space: pre-wrap; overflow-wrap: anywhere; color: var(--u-text); }
.expanded ul { margin: 4px 0 0; padding-left: 16px; }
.sr-only { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip: rect(0, 0, 0, 0); white-space: nowrap; border: 0; }
@media (max-width: 1099px) { .synced-section { grid-row: auto !important; } }
@media (max-width: 759px) { .section-toggle { min-height: 44px; } }
</style>
