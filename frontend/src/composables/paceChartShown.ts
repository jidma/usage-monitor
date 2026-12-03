// Show or hide the "Pace · last 7 days" chart (W2.165): one choice for both provider cards, kept in this browser's localStorage like the
// pts | /100 toggle. Every read and write is guarded; anything unknown means shown (the default).
import { ref, type Ref } from 'vue';

export const PACE_CHART_SHOWN_KEY = 'mcp-hub.usage.pace-chart';

export function readPaceChartShown(storage: Pick<Storage, 'getItem'> | null): boolean {
  try { return storage?.getItem(PACE_CHART_SHOWN_KEY) !== 'hidden'; } catch { return true; }
}
export function writePaceChartShown(storage: Pick<Storage, 'setItem'> | null, shown: boolean): void {
  try { storage?.setItem(PACE_CHART_SHOWN_KEY, shown ? 'shown' : 'hidden'); } catch { /* blocked or full: the choice is just not remembered */ }
}
export function createPaceChartState(storage: Storage | null): { shown: Ref<boolean>; toggle: () => void } {
  const shown = ref(readPaceChartShown(storage));
  return { shown, toggle: () => { shown.value = !shown.value; writePaceChartShown(storage, shown.value); } };
}
