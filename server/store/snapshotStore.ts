// Latest snapshot per (account, source) plus the remembered claude organization INDEX per account, kept in memory and
// written atomically to `state/latest.json` (temp file in the same directory, fsync, rename; mode 0600). Architecture
// §5 and §7.5.
//
//  - The file never holds a uuid: the organization is remembered by INDEX only. `save()` REFUSES to write a document
//    that contains a uuid-shaped string (a bug would then be a failed save, not a leaked id).
//  - `load()` returns what was saved with every `auth` reset to 'unknown' and every status 'stale', so a restart shows
//    the last values marked stale until the next fetch. A corrupt or unreadable file loads as empty.

import { mkdir, open, readFile, rename, rm } from 'node:fs/promises'
import path from 'node:path'
import { weeklyOnly } from '../model/weekly.js'
import { readChromeTrack, type ChromeTrack } from '../model/chromeUpdate.js'
import type { ActiveFlags, MonitorActive, SourceKind, SourceSnapshot } from '../model/snapshot.js'

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i
const VERSION = 1

export class StateContainsIdError extends Error {
  constructor() {
    super('refusing to save state that contains a uuid-shaped string')
    this.name = 'StateContainsIdError'
  }
}

/** The file operations the store uses; injectable so a test can make a write fail half way. */
export interface StoreFs {
  mkdir(dir: string): Promise<void>
  /** Write `data` to `file` (mode 0600), flush it to disk. */
  writeFileSync(file: string, data: string): Promise<void>
  rename(from: string, to: string): Promise<void>
  rm(file: string): Promise<void>
  readFile(file: string): Promise<string>
}

export const realFs: StoreFs = {
  mkdir: async (dir) => {
    await mkdir(dir, { recursive: true, mode: 0o700 })
  },
  writeFileSync: async (file, data) => {
    const handle = await open(file, 'wx', 0o600)
    try {
      await handle.writeFile(data, 'utf8')
      await handle.sync()
    } finally {
      await handle.close()
    }
  },
  rename,
  rm: (file) => rm(file, { force: true }),
  readFile: (file) => readFile(file, 'utf8')
}

export interface StoredState {
  version: number
  savedAt: string
  accounts: Record<string, { claudeOrgIndex: number | null }>
  sources: SourceSnapshot[]
  /** The last "in use on this computer" marker: booleans, state words and our own account ids only. */
  active?: { perAccount: Record<string, ActiveFlags>; monitor: MonitorActive }
  /** The Chrome major version of the last Claude fetch and a pending "Chrome updated" notice (W2.134). */
  chrome?: ChromeTrack
}

export interface StoredActive { perAccount: Record<string, ActiveFlags>; monitor: MonitorActive }

export interface SnapshotStore {
  get(accountId: string, source: SourceKind): SourceSnapshot | undefined
  set(snapshot: SourceSnapshot): void
  /** Forget one source (it was switched off). */
  remove(accountId: string, source: SourceKind): void
  /** Drop every stored source (and remembered org index) that `keep` does not accept; returns how many sources were dropped. */
  prune(keep: (accountId: string, source: SourceKind) => boolean): number
  /** Forget a whole account (its sources and its remembered organization index). */
  forgetAccount(accountId: string): void
  all(): SourceSnapshot[]
  getOrgIndex(accountId: string): number | null
  setOrgIndex(accountId: string, index: number | null): void
  /** Remember the latest marker so the next save carries it (and a restart can show it until the sites are seen again). */
  setActive(view: StoredActive): void
  /** The marker saved by the previous run (after load()), or null. */
  getActive(): StoredActive | null
  /** The Chrome version record (null until the first Claude fetch). */
  getChrome(): ChromeTrack | null
  setChrome(track: ChromeTrack): void
  /** Atomically write the state file. */
  save(now: Date): Promise<void>
  /** Replace the in-memory state with the file's content (auth 'unknown', status 'stale'). Returns how many sources loaded. */
  load(): Promise<number>
}

export interface SnapshotStoreOptions {
  /** `<home>/state` */
  dir: string
  fs?: StoreFs
  /** Used to name temp files; injectable for tests. */
  tempSuffix?: () => string
}

const key = (accountId: string, source: SourceKind): string => `${accountId}:${source}`

export function createSnapshotStore(options: SnapshotStoreOptions): SnapshotStore {
  const fs = options.fs ?? realFs
  const file = path.join(options.dir, 'latest.json')
  const suffix = options.tempSuffix ?? (() => `${process.pid}-${Math.random().toString(36).slice(2, 10)}`)
  const sources = new Map<string, SourceSnapshot>()
  const orgIndex = new Map<string, number | null>()
  let active: StoredActive | null = null
  let chrome: ChromeTrack | null = null
  let saving: Promise<void> = Promise.resolve()

  const document = (now: Date): StoredState => {
    const accounts: StoredState['accounts'] = {}
    for (const [id, index] of orgIndex) accounts[id] = { claudeOrgIndex: index }
    return { version: VERSION, savedAt: now.toISOString(), accounts, sources: [...sources.values()], ...(active ? { active } : {}), ...(chrome ? { chrome } : {}) }
  }

  async function writeOnce(now: Date): Promise<void> {
    const text = `${JSON.stringify(document(now), null, 2)}\n`
    if (UUID.test(text)) throw new StateContainsIdError()
    await fs.mkdir(options.dir)
    const temp = path.join(options.dir, `.latest-${suffix()}.tmp`)
    try {
      await fs.writeFileSync(temp, text)
      await fs.rename(temp, file)
    } catch (error) {
      await fs.rm(temp).catch(() => undefined) // the previous file is untouched; never leave a temp behind
      throw error
    }
  }

  return {
    get: (accountId, source) => sources.get(key(accountId, source)),
    set: (snapshot) => {
      sources.set(key(snapshot.accountId, snapshot.source), weeklyOnly(snapshot))
    },
    remove: (accountId, source) => {
      sources.delete(key(accountId, source))
    },
    prune: (keep) => {
      let dropped = 0
      for (const [k, v] of [...sources.entries()]) {
        if (!keep(v.accountId, v.source)) {
          sources.delete(k)
          dropped++
        }
      }
      for (const id of [...orgIndex.keys()]) if (![...sources.values()].some((v) => v.accountId === id && keep(id, 'claude')) && !keep(id, 'claude')) orgIndex.delete(id)
      return dropped
    },
    forgetAccount: (accountId) => {
      for (const k of [...sources.keys()]) if (k.startsWith(`${accountId}:`)) sources.delete(k)
      orgIndex.delete(accountId)
    },
    setActive: (view) => { active = view },
    getActive: () => active,
    getChrome: () => chrome,
    setChrome: (track) => { chrome = track },
    all: () => [...sources.values()],
    getOrgIndex: (accountId) => orgIndex.get(accountId) ?? null,
    setOrgIndex: (accountId, index) => {
      orgIndex.set(accountId, index !== null && Number.isInteger(index) && index >= 0 ? index : null)
    },
    save: (now) => {
      // Writes are serialized: two overlapping saves can never race on the same rename.
      const run = saving.then(() => writeOnce(now))
      saving = run.catch(() => undefined)
      return run
    },
    load: async () => {
      sources.clear()
      orgIndex.clear()
      active = null
      chrome = null
      let parsed: unknown
      try {
        parsed = JSON.parse(await fs.readFile(file))
      } catch {
        return 0
      }
      if (typeof parsed !== 'object' || parsed === null || (parsed as StoredState).version !== VERSION) return 0
      const doc = parsed as StoredState
      for (const [id, a] of Object.entries(doc.accounts ?? {})) {
        const index = a?.claudeOrgIndex
        orgIndex.set(id, typeof index === 'number' && Number.isInteger(index) && index >= 0 ? index : null)
      }
      for (const s of Array.isArray(doc.sources) ? doc.sources : []) {
        if (!s || typeof s.accountId !== 'string' || (s.source !== 'claude' && s.source !== 'codex') || !Array.isArray(s.windows)) continue
        const deadline = typeof s.retryAfterAt === 'string' ? Date.parse(s.retryAfterAt) : NaN
        const retryAfterAt = Number.isFinite(deadline) ? new Date(deadline).toISOString() : null
        sources.set(key(s.accountId, s.source), weeklyOnly({ ...s, auth: 'unknown', status: 'stale', loginInProgress: false, ...(s.retryAfterAt !== undefined ? { retryAfterAt } : {}), nextAttemptAt: retryAfterAt }))
      }
      active = readStoredActive(doc.active)
      chrome = readChromeTrack(doc.chrome)
      return sources.size
    }
  }
}

const STATES = new Set(['matched', 'unmonitored', 'ambiguous', 'unknown', 'off'])
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

/** The saved marker, re-validated field by field (a hand-edited file can carry nothing but booleans, state words and short ids). */
function readStoredActive(raw: unknown): StoredActive | null {
  if (!isRecord(raw) || !isRecord(raw.monitor) || !isRecord(raw.perAccount)) return null
  const kind = (v: unknown) => {
    if (!isRecord(v) || typeof v.state !== 'string' || !STATES.has(v.state)) return null
    const id = typeof v.accountId === 'string' && /^[a-z0-9-]{1,32}$/.test(v.accountId) ? v.accountId : null
    return { state: v.state as MonitorActive['claudeCode']['state'], accountId: id, ...(v.state === 'unknown' && v.reason === 'unplaced' ? { reason: 'unplaced' as const } : {}) }
  }
  const claudeCode = kind(raw.monitor.claudeCode)
  const codex = kind(raw.monitor.codex)
  if (!claudeCode || !codex) return null
  const perAccount: Record<string, ActiveFlags> = {}
  for (const [id, f] of Object.entries(raw.perAccount)) {
    if (/^[a-z0-9-]{1,32}$/.test(id) && isRecord(f)) perAccount[id] = { claudeCode: f.claudeCode === true, codex: f.codex === true }
  }
  const checkedAt = typeof raw.monitor.checkedAt === 'string' && Number.isFinite(Date.parse(raw.monitor.checkedAt)) ? raw.monitor.checkedAt : null
  return { perAccount, monitor: { claudeCode, codex, checkedAt } }
}
