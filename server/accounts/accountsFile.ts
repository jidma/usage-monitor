// Writing accounts.json (architecture §5). The file is rewritten atomically: a temp file in the same directory (mode 0600,
// flushed to disk), then a rename, so a crash can never leave half a file and a reader never sees one. Everything in the
// file that is not the account list (settings, unknown keys) is kept as it is.

import { mkdir, open, readFile, rename, rm } from 'node:fs/promises'
import path from 'node:path'
import { flagsOf } from '../config.js'
import type { AccountEntry, MonitorSettings } from '../config.js'

/** The file operations used here; injectable so a test can make a write fail half way. */
export interface AccountsFs {
  mkdir(dir: string): Promise<void>
  readFile(file: string): Promise<string>
  /** Create `file` exclusively with mode 0600, write `data`, flush it. */
  writeNew(file: string, data: string): Promise<void>
  rename(from: string, to: string): Promise<void>
  rm(file: string): Promise<void>
}

export const realAccountsFs: AccountsFs = {
  mkdir: async (dir) => { await mkdir(dir, { recursive: true, mode: 0o700 }) },
  readFile: (file) => readFile(file, 'utf8'),
  writeNew: async (file, data) => {
    const handle = await open(file, 'wx', 0o600)
    try {
      await handle.writeFile(data, 'utf8')
      await handle.sync()
    } finally {
      await handle.close()
    }
  },
  rename,
  rm: (file) => rm(file, { force: true })
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

/**
 * Write `accounts` into the file, keeping every other key of the current file (or, if there is no readable file, writing
 * `settings` as the settings). Atomic; throws on failure and leaves the previous file untouched.
 */
export async function writeAccountsFile(
  file: string,
  accounts: readonly AccountEntry[],
  settings: MonitorSettings,
  fs: AccountsFs = realAccountsFs,
  suffix: () => string = () => `${process.pid}-${Math.random().toString(36).slice(2, 10)}`,
  /** Other top-level keys to set (e.g. `retiredAccountIds`). */
  extra: Record<string, unknown> = {}
): Promise<void> {
  let doc: Record<string, unknown> = { settings }
  try {
    const parsed: unknown = JSON.parse(await fs.readFile(file))
    if (isRecord(parsed)) doc = parsed
  } catch {
    /* missing or unreadable: write a fresh document */
  }
  const next = { ...doc, ...extra, accounts: accounts.map((a) => ({ id: a.id, label: a.label, sources: flagsOf(a.sources), ...(a.planRefs===undefined?{}:{planRefs:a.planRefs}), ...(a.notes === undefined ? {} : { notes: a.notes }) })) }
  const dir = path.dirname(file)
  await fs.mkdir(dir)
  await keepFileBeforeNotes(file, doc, accounts, fs, suffix)
  const temp = path.join(dir, `.accounts-${suffix()}.tmp`)
  try {
    await fs.writeNew(temp, `${JSON.stringify(next, null, 2)}\n`)
    await fs.rename(temp, file)
  } catch (error) {
    await fs.rm(temp).catch(() => undefined) // never leave a temp file; the previous file is untouched
    throw error
  }
}

/** What the first write that adds notes leaves next to the file: the file as it was before, for a rollback to a build without notes. */
export const BEFORE_NOTES_SUFFIX = '.before-notes'

/**
 * The notes field (W2.19) needs no rewrite of an existing file: an account without "notes" loads as before. The first time a
 * write ADDS notes to a file that has none, the file as it was is kept as `accounts.json.before-notes` (mode 0600, written
 * to a temp file and renamed, never overwritten once it exists), the same safety net as `.before-sources-object`. A build
 * without notes ignores the field when reading, but it rewrites the file without it on its next edit: copy the backup back
 * to keep notes out of the way entirely. A failure to make the backup stops the write (nothing is changed).
 */
async function keepFileBeforeNotes(file: string, current: Record<string, unknown>, next: readonly AccountEntry[], fs: AccountsFs, suffix: () => string): Promise<void> {
  if (!next.some((a) => a.notes !== undefined)) return
  const had = Array.isArray(current.accounts) && current.accounts.some((a) => isRecord(a) && a.notes !== undefined)
  if (had) return
  const backup = `${file}${BEFORE_NOTES_SUFFIX}`
  try {
    await fs.readFile(backup)
    return // already kept
  } catch {
    /* none yet */
  }
  let text: string
  try {
    text = await fs.readFile(file)
  } catch {
    return // no file to keep (a fresh start)
  }
  const temp = path.join(path.dirname(file), `.accounts-backup-${suffix()}.tmp`)
  try {
    await fs.writeNew(temp, text)
    await fs.rename(temp, backup)
  } catch (error) {
    await fs.rm(temp).catch(() => undefined)
    throw error
  }
}

/** The ids of accounts that were removed (kept in accounts.json so an id is never reused: history rows are keyed by id). */
export async function readRetiredIds(file: string, fs: AccountsFs = realAccountsFs): Promise<string[]> {
  try {
    const parsed: unknown = JSON.parse(await fs.readFile(file))
    const list = isRecord(parsed) ? parsed.retiredAccountIds : undefined
    return Array.isArray(list) ? list.filter((x): x is string => typeof x === 'string').slice(0, 200) : []
  } catch {
    return []
  }
}
