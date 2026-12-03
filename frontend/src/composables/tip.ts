// One floating tooltip for the runway section (W2.150): fed by `v-tip`, shown on hover, keyboard focus and tap (phones have no hover),
// hidden on scroll. Plain DOM, bundled with the app: no library, no CDN.
import type { Directive } from 'vue';

let tipEl: HTMLElement | null = null;
let installed = false;

function element(): HTMLElement {
  if (tipEl) return tipEl;
  tipEl = document.createElement('div');
  tipEl.id = 'usage-tip'; tipEl.setAttribute('role', 'tooltip'); tipEl.hidden = true;
  tipEl.style.cssText = 'position:fixed;z-index:60;max-width:300px;background:#0a0f15;color:#e7edf4;border:1px solid #3a4a5c;border-radius:6px;padding:7px 9px;font-size:12px;line-height:1.4;white-space:pre-line;box-shadow:0 6px 18px rgba(0,0,0,.5);pointer-events:none';
  document.body.appendChild(tipEl);
  return tipEl;
}
export function hideTip(): void { if (tipEl) tipEl.hidden = true; }
function showTip(target: HTMLElement): void {
  const tip = element();
  tip.textContent = target.dataset.tip ?? '';
  tip.hidden = false;
  const r = target.getBoundingClientRect(), w = tip.offsetWidth, h = tip.offsetHeight;
  tip.style.left = `${Math.max(6, Math.min(window.innerWidth - w - 6, r.left + r.width / 2 - w / 2))}px`;
  tip.style.top = `${r.bottom + h + 10 > window.innerHeight ? Math.max(6, r.top - h - 6) : r.bottom + 6}px`;
}
export function installTip(): void {
  if (installed || typeof document === 'undefined') return;
  installed = true;
  for (const ev of ['mouseover', 'focusin', 'click'] as const) {
    document.addEventListener(ev, (e) => {
      const el = (e.target as Element | null)?.closest?.('[data-tip]') as HTMLElement | null;
      if (el) showTip(el); else hideTip();
    });
  }
  window.addEventListener('scroll', hideTip, { passive: true, capture: true });
}

const set = (el: HTMLElement, value: string | undefined): void => { if (value) el.dataset.tip = value; else delete el.dataset.tip; };
export const vTip: Directive<HTMLElement, string | undefined> = {
  mounted(el, binding) { set(el, binding.value); },
  updated(el, binding) { set(el, binding.value); },
  unmounted(el) { delete el.dataset.tip; }
};
