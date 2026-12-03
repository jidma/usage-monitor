<script setup lang="ts">
/** "How this works" (W2.150): what the numbers mean and what is not included. Plain text only. */
const emit = defineEmits<{ close: [] }>();
</script>

<template>
  <div class="scrim" role="dialog" aria-modal="true" aria-labelledby="how-title" data-testid="how-dialog" @click.self="emit('close')" @keydown.esc="emit('close')">
    <div class="pop">
      <h3 id="how-title"><span>How this works</span><button type="button" class="x" aria-label="Close" @click="emit('close')">✕</button></h3>
      <ul class="how">
        <li><b>Points.</b> 1 pt = 1% of the base plan's week (Claude Pro, Codex Plus). An account's points = its percent × its plan multiplier.</li>
        <li><b>Pace.</b> Points used by all of a provider's accounts per hour over the last 1, 6, 12 or 24 hours, measured over the time the readings really cover. A reset inside the window is never negative use. "± N%" is the precision of the 1% readings, not forecast accuracy. <i>unreliable</i> = too few readings or 1% steps: a figure with a range and no forecast. <i>no use</i> = nothing seen. <i>unknown</i> = not enough readings to say.</li>
        <li><b>Out forecast.</b> When every account of the provider would be at 100%, over the next 7 days, if the pace stays as measured. It assumes the account in use on this computer is drained first, then the others soonest-refill-first (with no account in use: soonest-refill-first). The Suggested plan shows the least-waste order, which can bring it later. "With resets" also uses weekly limit resets.</li>
        <li><b>No out below.</b> The highest steady pace, held for the 7 days, with no out. "At least" with resets, because the choice of account is not proven the best.</li>
        <li><b>Both out.</b> Claude and Codex out at the same time at the two selected paces. It would need both paces held together, not a short burst.</li>
        <li><b>Week view.</b> Each account's 7 days: bright = in use at this pace, thin line = has points but waiting, stripes = empty, tick = refill (amber = points renew unused). It is a forecast, not a plan.</li>
        <li><b>Limit resets.</b> Only resets that refill the weekly quota count. Fable-only resets add no weekly points (assumed from their label).</li>
        <li><b>Not included.</b> Nobody's own use of an account, 5-hour session limits, and your notes. Suggestions are in "Suggested plan" only.</li>
      </ul>
    </div>
  </div>
</template>

<style scoped>
.scrim { position: fixed; inset: 0; background: rgba(3, 7, 12, .72); display: flex; align-items: flex-start; justify-content: center; padding: 5vh 12px; overflow: auto; z-index: 50; }
.pop { background: var(--u-surface, #171e26); border: 1px solid #2f4a63; border-radius: 10px; padding: 16px 18px; width: min(640px, 100%); color: var(--u-text); }
h3 { margin: 0 0 8px; font-size: 15px; display: flex; justify-content: space-between; align-items: center; }
.x { background: none; border: 0; color: var(--u-muted); cursor: pointer; font-size: 14px; }
.how { margin: 0; padding-left: 18px; font-size: 12.5px; line-height: 1.5; }
.how li { margin-bottom: 5px; }
</style>
