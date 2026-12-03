<script setup lang="ts">
/** Switch opens this account’s plain Chrome. The user signs in and pastes a code when requested. */
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useUsageStore, switchActive } from '../stores/usage';

const props = defineProps<{ serverId: string; accountId: string; label: string; service: 'claude' | 'codex'; notes: string | null; /** Codex sign-in into the account's own folder (for usage); this computer's login is not changed. */ usageOnly?: boolean }>();
const emit = defineEmits<{ close: []; finished: [] }>();

const usage = useUsageStore();
const serviceName = computed(() => (props.service === 'claude' ? 'Claude' : 'Codex'));
const view = computed(() => usage.switchView);
const active = computed(() => switchActive(view.value));
const code = ref('');
const address = ref('');
const sending = ref(false);
const copied = ref(false);
const copyError = ref(false);
const started = ref(false);
const root = ref<HTMLElement | null>(null);
const POLL_MS = 2000;
let timer: ReturnType<typeof setInterval> | undefined;
let copiedTimer: ReturnType<typeof setTimeout> | undefined;
const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null; // focus goes back to the Switch button on close

async function begin(deviceAuth = false): Promise<void> {
  code.value = '';
  address.value = '';
  copied.value = false;
  copyError.value = false;
  started.value = false;
  await usage.startSwitch(props.serverId, props.service, props.accountId, deviceAuth, props.usageOnly === true);
  started.value = true;
}

onMounted(() => {
  usage.leaveSwitch();
  void begin();
  timer = setInterval(() => { void usage.pollSwitch(props.serverId); }, POLL_MS);
  void nextTick(() => root.value?.querySelector<HTMLElement>('button, input')?.focus());
});

onBeforeUnmount(() => {
  if (timer) clearInterval(timer);
  if (copiedTimer) clearTimeout(copiedTimer);
  if (autoClose) clearTimeout(autoClose);
  void usage.cancelSwitch(props.serverId); // closing the dialog ends a sign-in that is still running
  usage.leaveSwitch();
  if (opener && document.contains(opener)) void nextTick(() => opener.focus());
});

// When the sign-in ends well, the card's "In use" mark follows through the monitor's own poller: fetch the snapshot now and again in 15 s.
let autoClose: ReturnType<typeof setTimeout> | undefined;
watch(() => view.value?.state, (state, before) => {
  if (state === 'done' && before !== 'done') {
    emit('finished');
    autoClose = setTimeout(() => emit('close'), 3000);
    void usage.fetchSnapshot(props.serverId);
    setTimeout(() => { void usage.fetchSnapshot(props.serverId); }, 15_000);
  }
});

const stateText = computed(() => {
  const v = view.value;
  if (!v) return usage.switchError ? 'Could not start' : 'Starting…';
  return ({
    starting: 'Starting…', switching: 'Switching…', 'needs-you': 'Your turn', 'waiting-for-browser': 'Waiting for you in the browser', 'waiting-for-code': 'Waiting for the code',
    done: 'Done ✓', error: 'Did not work', cancelled: 'Cancelled'
  } as const)[v.state];
});
const fallback = computed(() => view.value?.state === 'waiting-for-browser' || view.value?.state === 'waiting-for-code');
const stateTone = computed(() => (view.value?.state === 'done' ? 'good' : view.value?.state === 'error' || (!view.value && usage.switchError) ? 'bad' : 'wait'));
const canRetry = computed(() => (view.value !== null && !active.value && view.value.state !== 'done') || (view.value === null && started.value));
const offerDevice = computed(() => props.service === 'codex' && fallback.value && active.value && view.value?.deviceCode === null && view.value?.url !== null);

async function copy(): Promise<void> {
  const url = view.value?.url;
  if (!url) return;
  copyError.value = false;
  copied.value = false;
  try {
    await navigator.clipboard.writeText(url);
  } catch {
    const field = root.value?.querySelector<HTMLInputElement>('.link-field');
    field?.select();
    try { copied.value = document.execCommand?.('copy') === true; } catch { copied.value = false; }
    if (!copied.value) { copyError.value = true; return; }
  }
  copied.value = true;
  if (copiedTimer) clearTimeout(copiedTimer);
  copiedTimer = setTimeout(() => { copied.value = false; }, 2000);
}

async function sendCode(): Promise<void> {
  const value = code.value.trim();
  if (!value || sending.value) return;
  sending.value = true;
  const ok = await usage.sendSwitchCode(props.serverId, value);
  sending.value = false;
  if (ok) code.value = '';
}

async function sendCallback(): Promise<void> {
  if (!address.value.trim() || sending.value) return;
  sending.value = true;
  try { if (await usage.sendSwitchCallback(props.serverId, address.value.trim())) address.value = ''; }
  finally { sending.value = false; }
}

async function useDeviceCode(): Promise<void> {
  await usage.cancelSwitch(props.serverId);
  await begin(true);
}

async function close(): Promise<void> {
  emit('close');
}

function trapTab(e: KeyboardEvent): void {
  const items = [...(root.value?.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), a[href]') ?? [])];
  if (items.length === 0) return;
  const first = items[0];
  const last = items[items.length - 1];
  if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
  else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
}
</script>

<template>
  <div class="sw-backdrop" @click.self="close">
    <div ref="root" class="sw-dialog" role="dialog" aria-modal="true" aria-labelledby="usage-switch-title" data-testid="switch-dialog" @keydown.esc="close" @keydown.tab="trapTab">
      <h3 id="usage-switch-title">{{ usageOnly ? `Sign ${label} in to Codex for usage` : `Switch ${serviceName} to ${label}` }}</h3>

      <p v-if="usageOnly" class="sw-lead" data-testid="usage-only-lead">Signing <strong>{{ label }}</strong> in to Codex in its own folder, so its usage shows on its card. Finish the sign-in in the Chrome window opened for this account. <strong>This computer's own Codex login is not changed.</strong></p>

      <p v-else-if="fallback" class="sw-lead">The monitor could not open Chrome for <strong>{{ label }}</strong>. Copy the link below and open it in a browser where you are signed in as <strong>{{ label }}</strong>; this computer's {{ serviceName }} sign-in follows.</p>
      <p v-else class="sw-lead">Switching this computer's {{ serviceName }} to <strong>{{ label }}</strong>. Finish the sign-in in the Chrome window opened for this account. Fetches for this account resume when the window closes.</p>

      <div class="sw-status" :class="stateTone" role="status" aria-live="polite" data-testid="switch-state">
        <strong>{{ stateText }}</strong>
        <span v-if="view">{{ view.message }}</span>
        <span v-else-if="usage.switchError">{{ usage.switchError }}</span>
      </div>

      <div v-if="view?.url && active" class="sw-link" data-testid="switch-link">
        <input class="link-field" type="text" readonly :value="view.url" aria-label="Sign-in link" @focus="($event.target as HTMLInputElement).select()" />
        <div class="sw-row">
          <button type="button" class="sw-btn" data-action="copy" @click="copy">{{ copied ? 'Copied' : 'Copy link' }}</button>
        </div>
      </div>

      <form v-if="view?.acceptsCallback && active" class="sw-code" data-testid="switch-callback" @submit.prevent="sendCallback">
        <label for="usage-switch-callback">On another device: when it lands on a localhost page that fails, copy that address and paste it below.</label>
        <div class="sw-row">
          <input id="usage-switch-callback" v-model="address" type="text" autocomplete="off" spellcheck="false" maxlength="4096" placeholder="Paste the localhost address" />
          <button type="submit" class="sw-btn primary" :disabled="sending || address.trim() === ''">{{ sending ? 'Sending…' : 'Finish sign-in' }}</button>
        </div>
      </form>
      <p v-if="view?.url && active" class="sw-lead">You can also copy the link into another browser where you are signed in as {{ label }}.</p>
      <p v-if="copyError" class="sw-error" role="status">Select the link and copy it manually.</p>

      <p v-if="view?.deviceCode" class="sw-device" data-testid="switch-device-code">
        Enter this code on that page: <strong>{{ view.deviceCode }}</strong>
      </p>

      <form v-if="view?.acceptsCode && !view.acceptsCallback && active" class="sw-code" data-testid="switch-code" @submit.prevent="sendCode">
        <label for="usage-switch-code">After you approve, the page shows a code. Paste it here:</label>
        <div class="sw-row">
          <input id="usage-switch-code" v-model="code" type="text" autocomplete="off" spellcheck="false" placeholder="Paste the whole code" />
          <button type="submit" class="sw-btn primary" :disabled="sending || code.trim() === ''">{{ sending ? 'Sending…' : 'Send code' }}</button>
        </div>
      </form>

      <p v-if="usage.switchError && view" class="sw-error" role="alert">{{ usage.switchError }}</p>

      <section v-if="notes" class="sw-notes" aria-label="Notes for this account" data-testid="switch-notes">
        <h4>Notes for {{ label }}</h4>
        <p>{{ notes }}</p>
      </section>

      <div class="sw-actions">
        <button v-if="offerDevice" type="button" class="sw-btn" data-action="device" @click="useDeviceCode">Use a device code instead</button>
        <button v-if="canRetry" type="button" class="sw-btn" data-action="retry" @click="begin()">Try again</button>
        <button v-if="active" type="button" class="sw-btn danger" data-action="cancel" @click="close">Cancel</button>
        <button v-else type="button" class="sw-btn primary" data-action="close" @click="close">Close</button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.sw-backdrop { position: fixed; inset: 0; background: rgba(1, 4, 9, 0.7); display: flex; align-items: center; justify-content: center; z-index: 60; }
.sw-dialog { width: min(520px, 94vw); max-height: 92vh; overflow: auto; display: flex; flex-direction: column; gap: 12px; padding: 18px 20px; background: #171e26; border: 1px solid #35414e; border-radius: 10px; color: #e7edf4; font-size: 13px; line-height: 1.45; }
h3 { margin: 0; font-size: 16px; }
h4 { margin: 0 0 4px; font-size: 12px; color: #a9b6c5; }
p { margin: 0; }
.sw-lead { color: #a9b6c5; }
.sw-status { display: flex; flex-direction: column; gap: 2px; padding: 8px 10px; border-radius: 6px; border: 1px solid #35414e; background: #1b2430; }
.sw-status.good { border-color: #2c6b45; background: #12281c; color: #51c87c; }
.sw-status.bad { border-color: #754647; background: #261719; color: #ff9393; }
.sw-status span { color: #c3cfdc; font-size: 12px; }
.sw-link, .sw-code { display: flex; flex-direction: column; gap: 8px; }
.sw-row { display: flex; gap: 8px; flex-wrap: wrap; }
input[type='text'] { flex: 1; min-width: 0; background: #0c1118; border: 1px solid #35414e; border-radius: 6px; color: #e7edf4; padding: 7px 9px; font: inherit; font-size: 12px; }
input[type='text']:focus-visible { outline: 2px solid #a5d6ff; outline-offset: 1px; }
label { color: #a9b6c5; font-size: 12px; }
.sw-btn { display: inline-flex; align-items: center; justify-content: center; font: inherit; font-size: 12px; min-height: 32px; padding: 5px 12px; border: 1px solid #50657b; border-radius: 6px; background: #1b2b3c; color: #cfe7ff; cursor: pointer; text-decoration: none; white-space: nowrap; }
.sw-btn:hover:not(:disabled) { background: #24384d; }
.sw-btn:disabled { opacity: 0.55; cursor: not-allowed; }
.sw-btn:focus-visible { outline: 2px solid #a5d6ff; outline-offset: 3px; }
.sw-btn.primary { background: #193e60; border-color: #5385b1; color: #e7f3ff; }
.sw-btn.danger { border-color: #754647; color: #ff9393; background: #261719; }
.sw-device { padding: 8px 10px; border: 1px dashed #5385b1; border-radius: 6px; }
.sw-device strong { font-size: 18px; letter-spacing: 1.5px; font-variant-numeric: tabular-nums; }
.sw-error { color: #ff9393; font-size: 12px; }
.sw-notes { padding: 8px 10px; border-radius: 6px; background: #121923; border: 1px solid #293440; }
.sw-notes p { white-space: pre-wrap; overflow-wrap: anywhere; color: #c3cfdc; font-size: 12px; }
.sw-actions { display: flex; justify-content: flex-end; gap: 8px; flex-wrap: wrap; }
@media (max-width: 759px) { .sw-btn { min-height: 44px; } }
</style>
