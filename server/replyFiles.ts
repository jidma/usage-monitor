// Host-side usage tool transcripts. Only already guarded display output reaches this writer.
import {mkdir, lstat, chmod, readdir, open, unlink} from 'node:fs/promises'
import path from 'node:path'
import {randomBytes} from 'node:crypto'

export const REPLY_DIR = 'usage-monitor-replies'
const OWN_FILE = /^usage-\d+-[a-f0-9]{12}\.txt$/
const DAY = 24 * 60 * 60 * 1000
export const REPLY_SWEEP_MS = 5 * 60 * 1000
export type ReplyWriter = (text: string) => Promise<string>
export interface ReplyStore { write: ReplyWriter; cleanup: () => Promise<void> }

/** The configurable directory/clock keep tests away from real agents' transcripts. */
export function createReplyStore(dir = REPLY_DIR, now: () => number = Date.now): ReplyStore {
  async function ensureDirectory(): Promise<void> {
    await mkdir(dir, {recursive: true, mode: 0o700})
    const info = await lstat(dir)
    if (!info.isDirectory() || (process.getuid && info.uid !== process.getuid())) throw new Error('Invalid reply directory')
    await chmod(dir, 0o700)
  }
  async function cleanup(keep?: string): Promise<void> {
    await ensureDirectory()
    // Leave unrelated files and symlinks alone; protect the just-written reply while enforcing the 200-file cap.
    const older = []
    for (const name of await readdir(dir)) {
      const candidate = path.join(dir, name)
      if (!OWN_FILE.test(name) || candidate === keep) continue
      try {
        const stat = await lstat(candidate)
        if (stat.isFile() && (!process.getuid || stat.uid === process.getuid())) older.push({file: candidate, mtime: stat.mtimeMs})
      } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e }
    }
    older.sort((a, b) => b.mtime - a.mtime || b.file.localeCompare(a.file))
    let kept = keep ? 1 : 0
    for (const old of older) {
      if (old.mtime >= now() - DAY && kept < 200) { kept++; continue }
      await unlink(old.file).catch((e: NodeJS.ErrnoException) => { if (e.code !== 'ENOENT') throw e })
    }
  }
  return {
    cleanup: () => cleanup(),
    write: async (text) => {
      await ensureDirectory()
      const file = path.join(dir, `usage-${now()}-${randomBytes(6).toString('hex')}.txt`)
      const handle = await open(file, 'wx', 0o600)
      try { await handle.chmod(0o600); await handle.writeFile(text) } finally { await handle.close() }
      await cleanup(file)
      return file
    }
  }
}

export const createReplyWriter = (dir = REPLY_DIR, now: () => number = Date.now): ReplyWriter => createReplyStore(dir, now).write

/** One monitor-owned sweep also runs while no tools are called or provider fetching is disabled. */
export async function startReplyMaintenance(store: ReplyStore, onError: () => void = () => {}): Promise<() => void> {
  await store.cleanup().catch(onError)
  const timer = setInterval(() => { void store.cleanup().catch(onError) }, REPLY_SWEEP_MS)
  timer.unref()
  return () => clearInterval(timer)
}
