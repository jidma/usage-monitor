<script setup lang="ts">
/**
 * The two bars of a limit and the line under them, shared by the cards and the "In use now" summary (presentation only): the usage
 * bar (7 px; green below 80%, amber from 80%, red at 100%), the thinner elapsed-time bar 4 px below it (slate, same scale), then
 * "4 of 7 days gone" on the left and "Resets in 3 d" on the right. Missing usage draws no bar (the header says Unavailable),
 * missing elapsed time draws no time bar and says so, a not-started session draws an empty usage bar and no time bar.
 */
import { computed } from 'vue';
import type { LimitView } from '../composables/usageCards';

const props = defineProps<{ limit: LimitView; name: string }>();
const used = computed(() => Math.max(0, Math.min(100, props.limit.usedPercent ?? 0)));
const showBar = computed(() => props.limit.usedPercent !== null || props.limit.notStarted);
</script>

<template>
  <div class="meter">
    <div
      v-if="showBar" class="usage-track" role="progressbar" :aria-label="`${name} ${limit.title} usage`"
      aria-valuemin="0" aria-valuemax="100" :aria-valuenow="Math.round(used)" :aria-valuetext="`${Math.round(used)} percent used`"
    >
      <div class="fill" :class="limit.tone" :style="{ width: `${used}%` }" />
    </div>
    <div v-if="limit.time" class="time-track" aria-hidden="true"><div :style="{ width: `${limit.time.fraction}%` }" /></div>
    <div v-if="limit.underLeft || limit.underRight" class="under">
      <span v-if="limit.underLeft">{{ limit.underLeft }}</span>
      <span v-if="limit.underRight">{{ limit.underRight }}</span>
    </div>
  </div>
</template>

<style scoped>
.meter { min-width: 0; font-variant-numeric: tabular-nums; }
.good { color: var(--u-good); }
.warn { color: var(--u-warn); }
.danger { color: var(--u-danger); }
.muted { color: var(--u-muted); }
.usage-track { height: 7px; border-radius: 6px; background: var(--u-track); overflow: hidden; }
.fill { height: 100%; border-radius: 6px; background: currentColor; }
.time-track { height: 3px; background: var(--u-track); border-radius: 5px; overflow: hidden; margin-top: 4px; }
.time-track > div { height: 100%; background: var(--u-elapsed); }
.under { display: flex; justify-content: space-between; gap: 6px; flex-wrap: wrap; color: var(--u-muted); font-size: 12px; line-height: 17px; margin-top: 5px; }
@media (max-width: 379px) { .under { display: block; } .under span { display: block; } }
</style>
