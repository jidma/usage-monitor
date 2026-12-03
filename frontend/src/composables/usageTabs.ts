/** Browser-only preference, like usage sort/sections; never changes snapshot or fetch state. */
import { ref } from 'vue';
import { browserStorage } from './usageSections';
export type UsageTab = 'claude' | 'codex';
export const TAB_STORAGE_KEY = 'mcp-hub.usage.v3.tab';
export function readUsageTab(storage: Pick<Storage, 'getItem'> | null): UsageTab {
  try { return storage?.getItem(TAB_STORAGE_KEY) === 'codex' ? 'codex' : 'claude'; } catch { return 'claude'; }
}
export function writeUsageTab(storage: Pick<Storage, 'setItem'> | null, tab: UsageTab): void {
  try { storage?.setItem(TAB_STORAGE_KEY, tab); } catch { /* blocked storage: in-memory tabs still work */ }
}
export function useUsageTab(storage: Storage | null = browserStorage()) {
  const selected = ref<UsageTab>(readUsageTab(storage));
  function select(tab: UsageTab): void { selected.value = tab; writeUsageTab(storage, tab); }
  return { selected, select };
}
