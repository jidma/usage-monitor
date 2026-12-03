// Usage history: one JSONL row per successful source fetch, one file per UTC day, pruned to `historyDays` + 1 day files
// (architecture §7.5). Rows carry numbers and fixed labels only, never ids or names.
//
//   {"t":"2030-01-03T12:00:00.000Z","a":"max1","s":"claude","w":{"session":0,"weekly":37},"cr":77,"rs":2,"st":"ok"}
//
// `w` is keyed by window KIND (`session`, `weekly`, `weekly-scoped`, `codex-primary`, ...; a second window of the same
// kind gets a `-2` suffix), `cr` is the credit balance, `rs` the number of limit resets available.

import { appendFile, mkdir, readFile, readdir, rm } from 'node:fs/promises'
import path from 'node:path'
import { weeklyOnly } from '../model/weekly.js'
import { historyKeys } from '../model/pace.js'
import { weeklyLimitResetCount } from '../model/forecast.js'
import type { SourceKind, SourceSnapshot, SourceStatus } from '../model/snapshot.js'

export interface HistoryRow {
  t: string
  a: string
  s: SourceKind
  w: Record<string, number>
  /** Optional reset and duration metadata; older rows remain readable. */
  r?: Record<string, string | null>
  d?: Record<string, number | null>
  cr: number | null
  rs: number | null
  /** Weekly limit resets available (those that refill the weekly quota); absent on older rows, where `rs` is used (W2.150). */
  rw?: number | null
  st: SourceStatus
}

const FILE = /^(\d{4})-(\d{2})-(\d{2})\.jsonl$/
const DAY_MS = 24 * 3600 * 1000

/** The row for a successfully fetched source (null if it has no fetch time). Pure. */
export function buildHistoryRow(snapshot: SourceSnapshot): HistoryRow | null {
  if (snapshot.fetchedAt === null) return null
  snapshot = weeklyOnly(snapshot)
  const w: Record<string, number> = {}
  const r: Record<string, string | null> = {}
  const d: Record<string, number | null> = {}
  const keys = historyKeys(snapshot.windows)
  snapshot.windows.forEach((win, i) => {
    const key = keys[i]
    if (key !== null && win.usedPercent !== null) { w[key] = win.usedPercent; r[key] = win.resetsAt; d[key] = win.windowSeconds }
  })
  return {
    t: snapshot.fetchedAt!,
    a: snapshot.accountId,
    s: snapshot.source,
    w, r, d,
    cr: snapshot.credits?.balance ?? null,
    rs: snapshot.limitResets?.available ?? null,
    rw: weeklyLimitResetCount(snapshot),
    st: snapshot.status
  }
}

/** `2030-01-03` for the UTC day of an ISO timestamp, else null. */
function dayOf(t: string): string | null {
  const ms = Date.parse(t)
  return Number.isFinite(ms) ? new Date(ms).toISOString().slice(0, 10) : null
}

export interface HistoryOptions {
  /** `<home>/history` */
  dir: string
  /** How many UTC days to keep, today included (default 30). */
  historyDays?: number
}

export interface History {
  append(row: HistoryRow): Promise<void>
  /** Rows for one source from the last `hours` hours (<= 720), oldest first. */
  read(accountId: string, source: SourceKind, hours: number, now: Date): Promise<HistoryRow[]>
  /** Delete day files older than the retention window. Returns the deleted file names. Only `YYYY-MM-DD.jsonl` files are touched. */
  prune(now: Date): Promise<string[]>
}

export function createHistory(options: HistoryOptions): History {
  const dir = options.dir
  const keepDays = Math.max(1, Math.floor(options.historyDays ?? 30))
  let chain: Promise<unknown> = Promise.resolve()

  async function append(row: HistoryRow): Promise<void> {
    const day = dayOf(row.t)
    if (day === null) throw new Error('history row has no valid timestamp')
    const line = `${JSON.stringify(row)}\n`
    // Serialize appends so two concurrent rows can never interleave inside one file.
    const next = chain.then(async () => {
      await mkdir(dir, { recursive: true, mode: 0o700 })
      await appendFile(path.join(dir, `${day}.jsonl`), line, { mode: 0o600 })
    })
    chain = next.catch(() => undefined)
    await next
  }

  async function read(accountId: string, source: SourceKind, hours: number, now: Date): Promise<HistoryRow[]> {
    const span = Math.min(Math.max(1, hours), 720) * 3600 * 1000
    const from = now.getTime() - span
    const files = await listDays()
    const rows: HistoryRow[] = []
    for (const { name, startMs } of files) {
      if (startMs + DAY_MS <= from || startMs > now.getTime()) continue
      let text: string
      try {
        text = await readFile(path.join(dir, name), 'utf8')
      } catch {
        continue
      }
      for (const line of text.split('\n')) {
        if (!line) continue
        try {
          const row = JSON.parse(line) as HistoryRow
          const t = Date.parse(row.t)
          if (row.a === accountId && row.s === source && t >= from && t <= now.getTime()) rows.push(row)
        } catch {
          /* a torn line is skipped, never fatal */
        }
      }
    }
    return rows.sort((x, y) => Date.parse(x.t) - Date.parse(y.t))
  }

  async function listDays(): Promise<{ name: string; startMs: number }[]> {
    let names: string[]
    try {
      names = await readdir(dir)
    } catch {
      return []
    }
    return names
      .flatMap((name) => {
        const m = FILE.exec(name)
        if (!m) return []
        const startMs = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]))
        return Number.isFinite(startMs) ? [{ name, startMs }] : []
      })
      .sort((x, y) => x.startMs - y.startMs)
  }

  async function prune(now: Date): Promise<string[]> {
    // Keep today and the `keepDays` UTC days before it (keepDays + 1 day files). A query for the last `keepDays` days
    // (`usage_history hours=720`) starts part way through the day `keepDays` days ago, so that day's file must still be
    // there or the oldest day of the answer would be incomplete (3.1 review P3 #5).
    const todayStart = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())
    const oldestKept = todayStart - keepDays * DAY_MS
    const removed: string[] = []
    for (const { name, startMs } of await listDays()) {
      if (startMs < oldestKept) {
        await rm(path.join(dir, name), { force: true })
        removed.push(name)
      }
    }
    return removed
  }

  return { append, read, prune }
}
