/**
 * Which sections of the account cards on the Account usage page are open (design W2.15, v3).
 *
 * The ONLY state is `(service, section) -> boolean`; it is never keyed by account. Every card of a service derives its section
 * from the same value, so toggling Weekly on one Claude card opens Weekly on every Claude card, below the fold included. Claude
 * and Codex are independent, also for an account that has both. The choice is kept in this browser's localStorage under
 * `mcp-hub.usage.v3.sections` (booleans only: no account names, ids, readings or credentials) and polling never replaces it.
 *
 * Pure functions plus one small composable; the storage is injectable so every rule is unit-tested without a browser.
 */
import { onScopeDispose, reactive } from 'vue';

export type SectionService = 'claude' | 'codex';

/** The sections of each service, in card order. */
export const SECTION_KEYS = {
  claude: ['weekly', 'fable', 'resets', 'billing', 'notes'],
  codex: ['weekly', 'resets', 'billing', 'notes'],
} as const;

export type SectionKey<S extends SectionService = SectionService> = (typeof SECTION_KEYS)[S][number];
export type SectionState = { [S in SectionService]: Record<SectionKey<S>, boolean> };

/** The section a limit of a card belongs to ("weekly-scoped" is Fable weekly; Codex has one weekly limit). */
export function limitSectionKey(service: SectionService, limitKey: string): string {
  if (service === 'claude') return limitKey === 'weekly-scoped' ? 'fable' : limitKey;
  return 'weekly';
}

export const SECTION_STORAGE_KEY = 'mcp-hub.usage.v3.sections';

/** Fresh default: everything collapsed (the cards show the bars and the text above and below them). */
export function defaultSectionState(): SectionState {
  return {
    claude: { weekly: false, fable: false, resets: false, billing: false, notes: false },
    codex: { weekly: false, resets: false, billing: false, notes: false },
  };
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Validates a parsed value: known keys with boolean values are taken, everything else (unknown keys, wrong types) is ignored. */
export function parseSectionState(value: unknown): SectionState {
  const state = defaultSectionState();
  if (!isRecord(value)) return state;
  for (const service of ['claude', 'codex'] as const) {
    const saved = value[service];
    if (!isRecord(saved)) continue;
    for (const key of SECTION_KEYS[service]) {
      const flag = Object.hasOwn(saved, key) ? saved[key] : undefined;
      if (typeof flag === 'boolean') (state[service] as Record<string, boolean>)[key] = flag;
    }
  }
  return state;
}

/** Reads the saved state; any problem (no storage, blocked, damaged JSON) gives the defaults. */
export function readSectionState(storage: Pick<Storage, 'getItem'> | null): SectionState {
  if (!storage) return defaultSectionState();
  try {
    const raw = storage.getItem(SECTION_STORAGE_KEY);
    return raw === null ? defaultSectionState() : parseSectionState(JSON.parse(raw));
  } catch {
    return defaultSectionState();
  }
}

/** Writes the state; false when the browser refuses (private mode, blocked storage): the page keeps working from memory. */
export function writeSectionState(storage: Pick<Storage, 'setItem'> | null, state: SectionState): boolean {
  if (!storage) return false;
  try {
    storage.setItem(SECTION_STORAGE_KEY, JSON.stringify(state));
    return true;
  } catch {
    return false;
  }
}

/** The browser's localStorage, or null when even touching it throws (some privacy modes). */
export function browserStorage(): Storage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

export function useUsageSectionState(storage: Storage | null = browserStorage()) {
  const state = reactive<SectionState>(readSectionState(storage));

  const isOpen = (service: SectionService, key: string): boolean => {
    const group = state[service] as Record<string, boolean>;
    return Object.hasOwn(group, key) && group[key];
  };

  function save(): void {
    writeSectionState(storage, state as SectionState);
  }

  function toggle(service: SectionService, key: string): void {
    const group = state[service] as Record<string, boolean>;
    if (!Object.hasOwn(group, key)) return;
    group[key] = !group[key];
    save();
  }

  /** Expand all / Collapse all of one service: only that service's own keys. */
  function setAll(service: SectionService, open: boolean): void {
    const group = state[service] as Record<string, boolean>;
    for (const key of SECTION_KEYS[service]) group[key] = open;
    save();
  }

  const allOpen = (service: SectionService): boolean => SECTION_KEYS[service].every((k) => isOpen(service, k));
  const noneOpen = (service: SectionService): boolean => SECTION_KEYS[service].every((k) => !isOpen(service, k));

  // Another tab changed the choice: take it (validated the same way). A removed key means "defaults".
  function onStorage(e: StorageEvent): void {
    if (e.key !== null && e.key !== SECTION_STORAGE_KEY) return;
    const next = e.newValue === null ? defaultSectionState() : parseSectionState(safeJson(e.newValue));
    for (const service of ['claude', 'codex'] as const) Object.assign(state[service], next[service]);
  }
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('storage', onStorage);
    onScopeDispose(() => window.removeEventListener('storage', onStorage));
  }

  return { state, isOpen, toggle, setAll, allOpen, noneOpen };
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}
