<script setup lang="ts">
/**
 * One account's card for ONE service (Claude or Codex section): name, named status, the in-use badge (the row is reserved on every
 * card), its limits and the two metadata sections as collapsible sections (open or closed by the page-level (service, section)
 * state, so all cards of the service agree; the plan moved into "Plan & credits") and the actions: Refresh for this service and a More popover (Edit account, Log in,
 * Remove account). Needs-login cards promote the service-specific Log in button into the body. Edit and Remove change the shared
 * account; Refresh and the login button act on this service (the sign-in window itself covers every site the account has).
 */
import { computed, nextTick, onBeforeUnmount, ref } from 'vue';
import type { CardView } from '../composables/usageCards';
import type {PlanMap,PlanRefs} from '../stores/usage';
import {planOf,planText,planWarning} from '../composables/usagePlans';
import { cardAnchor } from '../composables/usageCards';
import { limitSectionKey } from '../composables/usageSections';
import { vTip } from '../composables/tip';
import UsageLimit from './UsageLimit.vue';
import UsageMetaSection from './UsageMetaSection.vue';

const props = defineProps<{
  planMap?:PlanMap; planRefs?:PlanRefs; card: CardView;
  /** Something (a refresh, an edit) is running: actions are disabled. */
  busy: boolean;
  /** This card is the one being refreshed right now. */
  refreshing: boolean;
  /** A sign-in window is open somewhere: actions are disabled. */
  loginRunning: boolean;
  /** The open sign-in window belongs to this account. */
  loginHere: boolean;
  reachable: boolean;
  /** Which sections are open: the page-level (service, section) state, the same for every card of the service. */
  isOpen: (service: 'claude' | 'codex', key: string) => boolean;
}>();
const emit = defineEmits<{ refresh: []; login: []; edit: []; remove: []; done: []; cancel: []; toggle: [key: string]; switch: [usageOnly?: boolean] }>();
const configuredPlan=computed(()=>planText(planOf({planRefs:props.planRefs},props.card.source,props.planMap,props.card.rawPlan)));
const planMismatch=computed(()=>planWarning(props.planRefs?.[props.card.source],props.card.rawPlan,props.card.source,props.planMap));
const service = computed(() => props.card.source);
const resetsRow = computed(() => props.card.rows - 3);
const billingRow = computed(() => props.card.rows - 2);
/** The page scrolls inside `.usage-page` (one scroller). */
function backToTop(): void {
  const page = document.querySelector('.usage-page') as HTMLElement | null;
  if (page) page.scrollTo({ top: 0, behavior: 'smooth' }); else window.scrollTo({ top: 0, behavior: 'smooth' });
}
const notesRow = computed(() => props.card.rows - 1);
const NOTES_CAPTION = 'the owner\u2019s notes for this account. Agents see them as advice; nothing enforces them.';

const headingId = computed(() => `acc-${props.card.key.replace(/[^a-z0-9]+/gi, '-')}`);
const anchorId = computed(() => cardAnchor(props.card.key));
const label = computed(() => `${props.card.name} ${props.card.serviceName}`);
const disabled = computed(() => props.busy || props.loginRunning || !props.reachable);
const multi = computed(() => props.card.services.length > 1);
// The error sentence normally sits in the header slot; when that slot shows the in-use marker it goes into the footer.
const footerText = computed(() => (props.card.notice && props.card.headNote?.kind === 'in-use' ? `${props.card.fetched} · ${props.card.notice}` : props.card.fetched));

// ── the More popover: a normal disclosure with buttons (not an ARIA menu); Escape closes it and returns focus ──
const open = ref(false);
const root = ref<HTMLElement | null>(null);
const toggleBtn = ref<HTMLButtonElement | null>(null);
const popId = computed(() => `${headingId.value}-more`);

function onDocClick(e: MouseEvent): void {
  if (root.value && !root.value.contains(e.target as Node)) close(false);
}
function openMore(): void {
  open.value = !open.value;
  if (open.value) document.addEventListener('click', onDocClick, true);
  else document.removeEventListener('click', onDocClick, true);
}
function close(refocus: boolean): void {
  open.value = false;
  document.removeEventListener('click', onDocClick, true);
  if (refocus) void nextTick(() => toggleBtn.value?.focus());
}
function onFocusOut(e: FocusEvent): void {
  if (open.value && root.value && e.relatedTarget instanceof Node && !root.value.contains(e.relatedTarget)) close(false);
}
function pick(action: 'edit' | 'login' | 'remove'): void {
  // Focus goes back to the More button first (the menu item that was clicked disappears), so a dialog opened by the action
  // remembers a button that still exists and returns focus to it when it closes.
  toggleBtn.value?.focus();
  close(false);
  if (action === 'edit') emit('edit');
  else if (action === 'login') emit('login');
  else emit('remove');
}
onBeforeUnmount(() => document.removeEventListener('click', onDocClick, true));
</script>

<template>
  <article :id="anchorId" tabindex="-1" class="account" :class="[card.edge ? `edge-${card.edge}` : '', { active: card.inUse }]" :style="{ gridRow: `span ${card.rows}` }" :aria-labelledby="headingId" :data-card="card.key">
    <header class="card-head" style="grid-row: 1">
      <div class="head-top">
        <h3 :id="headingId">{{ card.name }}</h3>
        <span class="badge" :class="card.statusTone"><span class="sr-only">Source status: </span>{{ card.statusText }}</span>
      </div>
      <div class="head-bottom">
        <span v-if="card.headNote" class="head-note" :class="card.headNote.kind" :data-testid="card.headNote.kind === 'in-use' ? 'in-use' : 'head-note'" v-tip="card.headNote.tip" :tabindex="card.headNote.tip ? 0 : undefined">{{ card.headNote.text }}<span v-if="card.headNote.srSuffix" class="sr-only">{{ card.headNote.srSuffix }}</span></span>
      </div>
    <p class="configured-plan">{{configuredPlan}}</p><p v-if="planMismatch" class="configured-plan" role="status">{{planMismatch}}</p></header>

    <template v-if="card.body === 'limits'">
      <UsageLimit
        v-for="(limit, i) in card.limits" :key="limit.key" :limit="limit" :card-key="card.key" :label="label" :service="service"
        :open="isOpen(service, limitSectionKey(service, limit.key))" :row="card.slots[i]" @toggle="emit('toggle', limitSectionKey(service, limit.key))"
      />
      <UsageMetaSection
        v-if="card.resets" title="Limit resets" section-key="resets" :meta="card.resets" :card-key="card.key" :service="service"
        :open="isOpen(service, 'resets')" :row="resetsRow" @toggle="emit('toggle', 'resets')"
      />
      <UsageMetaSection
        v-if="card.billing" title="Plan & credits" section-key="billing" :meta="card.billing" :card-key="card.key" :service="service"
        :open="isOpen(service, 'billing')" :row="billingRow" @toggle="emit('toggle', 'billing')"
      />
    </template>

    <div v-else-if="card.body === 'login'" class="login-body" :style="{ gridRow: `2 / span ${card.rows - 3}` }">
      <span class="login-symbol" aria-hidden="true">↪</span>
      <h4>Bring this account into view</h4>
      <p>Sign in to show current limits.</p>
      <div v-if="loginHere" class="login-actions">
        <button class="primary" type="button" disabled>Waiting for sign-in…</button>
        <button type="button" @click="emit('done')">Done</button>
        <button type="button" @click="emit('cancel')">Cancel</button>
      </div>
      <button v-else class="primary" type="button" :disabled="disabled" :aria-describedby="multi ? `${popId}-help` : undefined" @click="emit('login')">{{ card.loginLabel }}</button>
      <p v-if="multi && !loginHere" :id="`${popId}-help`" class="help">One sign-in window opens for all of this account’s sites.</p>
    </div>

    <div v-else class="unavailable" :style="{ gridRow: `2 / span ${card.rows - 3}` }">
      <h4>Usage unavailable</h4>
      <p>{{ card.emptyNote }}</p>
      <button type="button" :disabled="disabled" @click="emit('refresh')">Retry</button>
    </div>

    <!-- the owner's notes for the account, on every card that has some (also a signed-out one): collapsed by default, text only -->
    <UsageMetaSection
      v-if="card.notes" title="Notes" section-key="notes" :meta="card.notes" :card-key="card.key" :service="service"
      :open="isOpen(service, 'notes')" :row="notesRow" preview-when-closed :caption="NOTES_CAPTION" @toggle="emit('toggle', 'notes')"
    />

    <footer class="card-footer" :style="{ gridRow: String(card.rows) }">
      <span>{{ refreshing ? 'Refreshing…' : footerText }}</span>
      <button type="button" class="to-top" data-testid="card-back-to-top" @click="backToTop">Back to top ↑</button>
      <div class="actions">
        <button type="button" :disabled="disabled" :aria-label="`Refresh ${label}`" @click="emit('refresh')">{{ refreshing ? 'Refreshing…' : 'Refresh' }}</button>
        <button type="button" class="switch-btn" disabled :aria-label="`Switch ${label} to this account: sign in with a link`" title="CLI Switch is unavailable in this standalone build. Use Log in." @click="emit('switch')">Switch</button>
        <button v-if="service === 'codex'" type="button" class="switch-btn" data-testid="usage-signin" :disabled="busy || !reachable" :aria-label="`Sign ${label} in for usage`" title="Sign this account in to Codex in its own folder, so its usage shows here. This computer's own Codex login is not changed." @click="emit('switch', true)">Sign in</button>
        <div ref="root" class="more" @keydown.esc.stop="close(true)" @focusout="onFocusOut">
          <button ref="toggleBtn" type="button" class="more-btn" :aria-expanded="open" :aria-controls="popId" :aria-label="`More actions for ${label}`" @click="openMore">More</button>
          <div v-if="open" :id="popId" class="menu" role="group" :aria-label="`Actions for ${card.name}`">
            <button type="button" :disabled="disabled" @click="pick('edit')">Edit account</button>
            <button type="button" :disabled="disabled" @click="pick('login')">{{ card.loginLabel }}</button>
            <button type="button" class="remove" :disabled="disabled" @click="pick('remove')">Remove account</button>
          </div>
        </div>
      </div>
    </footer>
  </article>
</template>

<style scoped>
.account { background: var(--u-surface); border: 1px solid var(--u-border); border-radius: 10px; padding: 14px; min-width: 0; position: relative; display: grid; grid-template-rows: subgrid; row-gap: 0; scroll-margin-top: 56px; }
.edge-warn { border-color: #655332; }
.edge-danger { border-color: #754647; }
.edge-login { border-color: #51456c; }
.account.active { box-shadow: inset 0 2px 0 var(--u-accent); }
.configured-plan{font-size:11px;color:var(--u-muted);margin:5px 0 0;overflow-wrap:anywhere}
.card-head { min-height: 62px; padding-bottom: 10px; align-self: stretch; }
.head-top, .head-bottom { display: flex; justify-content: space-between; align-items: center; gap: 8px; }
.head-top { align-items: flex-start; min-height: 24px; }
.head-bottom { min-height: 26px; margin-top: 2px; flex-wrap: wrap; font-size: 12px; }
h3 { margin: 0; font-size: 16px; line-height: 22px; font-weight: 600; overflow-wrap: anywhere; }
.card-head .badge { flex-shrink: 0; }
.badge { font-size: 12px; border-radius: 20px; padding: 2px 9px; white-space: nowrap; background: #26313c; color: var(--u-muted); }
.badge.good { background: #163626; color: var(--u-good); }
.badge.warn { background: #3c301a; color: var(--u-warn); }
.badge.danger { background: #402529; color: var(--u-danger); }
.badge.login { background: #302342; color: var(--u-login); }
.head-note { font-size: 12px; line-height: 18px; color: var(--u-muted); }
.head-note.in-use { color: var(--u-accent); border: 1px solid #3d7297; border-radius: 5px; padding: 2px 7px; width: fit-content; }
.login-body { padding: 22px 0 28px; border-top: 1px solid var(--u-border); margin: 0; }
.login-symbol { display: inline-flex; width: 38px; height: 38px; border-radius: 10px; background: #302342; color: var(--u-login); font-size: 24px; align-items: center; justify-content: center; margin-bottom: 14px; }
.login-body h4, .unavailable h4 { margin: 0; font-size: 15px; }
.login-body p, .unavailable p { color: var(--u-muted); font-size: 13px; margin: 6px 0 18px; }
.login-body .help { margin: 10px 0 0; font-size: 12px; }
.login-actions { display: flex; gap: 8px; flex-wrap: wrap; }
.unavailable { padding: 18px 0 22px; border-top: 1px solid var(--u-border); }
.to-top { background: none; border: 0; padding: 0; color: var(--u-accent); cursor: pointer; font-size: 12px; font-family: inherit; }
.card-footer { width: 100%; min-width: 0; align-self: end; display: flex; justify-content: space-between; gap: 8px; align-items: center; font-size: 12px; color: var(--u-muted); flex-wrap: wrap; border-top: 1px solid var(--u-border); padding-top: 12px; }
.card-footer > span { min-width: 0; overflow-wrap: anywhere; }
.actions { position: relative; display: flex; gap: 8px; align-items: center; flex-wrap: wrap; min-width: 0; max-width: 100%; }
.menu { position: absolute; right: 0; bottom: calc(100% + 6px); padding: 6px; background: var(--u-raised); border: 1px solid #596d83; border-radius: 6px; box-shadow: 0 8px 24px #0008; width: 170px; max-width: 100%; z-index: 5; display: flex; flex-direction: column; gap: 2px; }
.menu button { white-space: normal; overflow-wrap: anywhere; text-align: left; border: 0; background: none; width: 100%; }
.menu button:hover:not(:disabled) { background: #2a3746; }
.menu .remove { color: var(--u-danger); }
button { font: inherit; border: 1px solid #50657b; border-radius: 6px; background: #1b2b3c; color: #cfe7ff; padding: 5px 10px; min-height: 32px; white-space: nowrap; cursor: pointer; }
button:hover:not(:disabled) { background: #24384d; }
button:disabled { opacity: 0.55; cursor: not-allowed; }
button.primary { background: #193e60; border-color: #5385b1; color: #e7f3ff; }
button.primary:disabled { background: #21262d; border-color: #30363d; color: #8b949e; }
button:focus-visible { outline: 2px solid var(--u-focus); outline-offset: 3px; }
.sr-only { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip: rect(0, 0, 0, 0); white-space: nowrap; border: 0; }
@media (pointer: coarse), (max-width: 759px) { button { min-height: 44px; } }
@media (max-width: 1099px) {
  .account { display: flex; flex-direction: column; grid-row: auto !important; }
  .card-footer { margin-top: auto; }
  .login-body, .unavailable { flex: 1; grid-row: auto !important; }
}
@media (max-width: 379px) { .account { padding: 12px; } .head-bottom { gap: 4px; } .badge { padding-inline: 7px; } .card-footer > span { width: 100%; } }
</style>
