// A small safety net for a browser profile's sign-ins (W2.139). Before a launch with a Chrome version the profile has not run with
// yet, and at most once a day, the few files that hold the sign-ins are copied to a dated folder next to the profiles:
//   <backupRoot>/<profile>/<UTC stamp>-pre-chrome-<version>/   or   <UTC stamp>-daily/
// Restoring is manual (docs/profile-restore.md). Nothing here ever blocks or delays a launch for long: every failure is one log line
// and the launch goes on. The copied files are never read, logged or sent anywhere; folders are mode 700, files mode 600.
import { chmod, copyFile, mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'

/** Relative to the profile directory. Small files only: no caches, no whole profile. */
export const LOGIN_FILES = ['Local State', 'Default/Cookies', 'Default/Cookies-journal', 'Default/Login Data', 'Default/Login Data-journal', 'Default/Web Data'] as const
export const KEEP_PRE_CHROME = 5
export const KEEP_DAILY = 7
export const KEEP_LABELLED = 5

export interface ProfileBackupOptions {
  /** The profile's user-data-dir. */
  profileDir: string
  /** `<workspace>/<server>/profile-backups` */
  backupRoot: string
  /** The installed Chrome's version, or null when it cannot be read (then only the daily copy is taken). */
  installedVersion: () => string | null
  /** Is a Chrome running on this profile? Then nothing is copied (the files may be half written). Default: assume closed (the caller launches next). */
  isOpen?: () => boolean | Promise<boolean>
  now?: () => Date
  /** One short fixed line per problem; never a path, a file name or content. */
  log?: (line: string) => void
}

interface BackupState { lastVersion: string | null; lastDailyDate: string | null }

const VERSION = /^\d{1,4}(?:\.\d{1,6}){0,3}$/
const stamp = (d: Date): string => d.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')

/** The backup folder for a profile that lives in `<x>/profiles/<name>`: `<x>/profile-backups`; null for any other layout. */
export function defaultBackupRoot(profileDir: string): string | null {
  const parent = path.dirname(profileDir)
  return path.basename(parent) === 'profiles' ? path.join(path.dirname(parent), 'profile-backups') : null
}

async function readState(file: string): Promise<BackupState> {
  try {
    const raw = JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown>
    const v = typeof raw.lastVersion === 'string' && VERSION.test(raw.lastVersion) ? raw.lastVersion : null
    const d = typeof raw.lastDailyDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(raw.lastDailyDate) ? raw.lastDailyDate : null
    return { lastVersion: v, lastDailyDate: d }
  } catch { return { lastVersion: null, lastDailyDate: null } }
}

async function writeState(file: string, s: BackupState): Promise<void> {
  const tmp = `${file}.${process.pid}.tmp`
  await writeFile(tmp, JSON.stringify(s), { mode: 0o600 })
  await rename(tmp, file)
}

/** The version Chrome itself wrote into the profile the last time it ran ("Last Version"), when we have no record of our own yet. */
async function profileVersion(profileDir: string): Promise<string | null> {
  try {
    const v = (await readFile(path.join(profileDir, 'Last Version'), 'utf8')).trim()
    return VERSION.test(v) ? v : null
  } catch { return null }
}

async function copyLogins(profileDir: string, dest: string): Promise<number> {
  const partial = `${dest}.partial`
  await rm(partial, { recursive: true, force: true })
  await mkdir(partial, { recursive: true, mode: 0o700 })
  let copied = 0
  try {
    for (const rel of LOGIN_FILES) {
      const from = path.join(profileDir, rel)
      try { if (!(await stat(from)).isFile()) continue } catch { continue } // absent (for example Web Data): fine
      const to = path.join(partial, rel)
      await mkdir(path.dirname(to), { recursive: true, mode: 0o700 })
      await copyFile(from, to)
      await chmod(to, 0o600)
      copied++
    }
    if (copied === 0) { await rm(partial, { recursive: true, force: true }); return 0 }
    await chmod(partial, 0o700)
    await rename(partial, dest)
    return copied
  } catch (e) {
    await rm(partial, { recursive: true, force: true }).catch(() => undefined)
    throw e
  }
}

async function prune(dir: string): Promise<void> {
  const names = (await readdir(dir)).filter((n) => !n.endsWith('.partial'))
  for (const [suffix, keep] of [['-daily', KEEP_DAILY], ['pre-chrome-', KEEP_PRE_CHROME]] as const) {
    const mine = names.filter((n) => (suffix === '-daily' ? n.endsWith(suffix) : n.includes(`-${suffix}`))).sort() // the stamp sorts oldest first
    for (const old of mine.slice(0, Math.max(0, mine.length - keep))) await rm(path.join(dir, old), { recursive: true, force: true })
  }
}

/** Call right before a launch. Never throws. */
export async function backupBeforeLaunch(o: ProfileBackupOptions): Promise<void> {
  try {
    const now = (o.now ?? (() => new Date()))()
    const profile = path.basename(o.profileDir)
    try { if (!(await stat(o.profileDir)).isDirectory()) return } catch { return } // a new profile has nothing to protect yet
    const dir = path.join(o.backupRoot, profile)
    await mkdir(dir, { recursive: true, mode: 0o700 })
    await chmod(o.backupRoot, 0o700).catch(() => undefined)
    await chmod(dir, 0o700).catch(() => undefined)
    const stateFile = path.join(dir, 'state.json')
    const state = await readState(stateFile)
    const version = o.installedVersion()
    const known = state.lastVersion ?? (await profileVersion(o.profileDir))
    const today = now.toISOString().slice(0, 10)
    const versionChanged = version !== null && known !== null && version !== known
    const dailyDue = state.lastDailyDate !== today
    if (!versionChanged && !dailyDue) {
      if (version !== null && state.lastVersion !== version) await writeState(stateFile, { ...state, lastVersion: version })
      return
    }
    if (await o.isOpen?.()) return // try again at the next launch; never copy a profile that is running
    let next = { ...state }
    if (versionChanged) {
      await copyLogins(o.profileDir, path.join(dir, `${stamp(now)}-pre-chrome-${version}`))
      next = { lastVersion: version, lastDailyDate: today } // a fresh copy also counts as today's
    } else {
      await copyLogins(o.profileDir, path.join(dir, `${stamp(now)}-daily`))
      next = { lastVersion: version ?? state.lastVersion, lastDailyDate: today }
    }
    await writeState(stateFile, next)
    await prune(dir)
  } catch {
    try { o.log?.('profile login backup failed; launching anyway') } catch { /* a logger must not matter either */ }
  }
}

export interface BackupNowOptions {
  profileDir: string
  /** `<workspace>/<server>/profile-backups` */
  backupRoot: string
  /** Lower-case letters, digits and dashes, 1-20 characters, e.g. `login`. The folder is `<UTC stamp>-<label>`. */
  label: string
  /** Is a Chrome running on this profile? Then nothing is copied. */
  isOpen?: () => boolean | Promise<boolean>
  now?: () => Date
  log?: (line: string) => void
}

const LABEL = /^[a-z0-9-]{1,20}$/

/**
 * One backup on demand (W2.146): the same files, modes and folder layout as backupBeforeLaunch, in `<stamp>-<label>`; the last
 * KEEP_LABELLED folders with that label are kept. It never touches state.json (the daily and version bookkeeping). Never throws.
 * Returns the new folder's name, or null when nothing was copied (profile open, nothing to copy, a bad label, or a failure).
 */
export async function backupNow(o: BackupNowOptions): Promise<string | null> {
  try {
    if (!LABEL.test(o.label) || o.label === 'daily' || o.label.startsWith('pre-chrome')) return null
    try { if (!(await stat(o.profileDir)).isDirectory()) return null } catch { return null }
    if (await o.isOpen?.()) return null // never copy a profile that is running
    const now = (o.now ?? (() => new Date()))()
    const dir = path.join(o.backupRoot, path.basename(o.profileDir))
    await mkdir(dir, { recursive: true, mode: 0o700 })
    await chmod(o.backupRoot, 0o700).catch(() => undefined)
    await chmod(dir, 0o700).catch(() => undefined)
    const name = `${stamp(now)}-${o.label}`
    if (await copyLogins(o.profileDir, path.join(dir, name)) === 0) return null
    const mine = (await readdir(dir)).filter((n) => !n.endsWith('.partial') && n.endsWith(`-${o.label}`) && /^\d{8}T\d{6}Z-/.test(n)).sort()
    for (const old of mine.slice(0, Math.max(0, mine.length - KEEP_LABELLED))) await rm(path.join(dir, old), { recursive: true, force: true })
    return name
  } catch {
    try { o.log?.('profile login backup failed') } catch { /* a logger must not matter either */ }
    return null
  }
}
