// Monitor-owned plain Codex account_id mapping, explicitly approved for local persistence.
// Identifiers are not tokens. Neither the identifiers nor this file leave through snapshots/tools/logs.
import { randomBytes } from 'node:crypto'
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
export interface SwitchOwnership { accountId: string; localAccountId: string }
export interface SwitchOwnershipStore {
  entries(): SwitchOwnership[]
  /** Synchronous atomic commit: failure leaves both the previous file and the published map alone. */
  bind(entry: SwitchOwnership): boolean
  forgetAccount(accountId: string): void
}
const valid = (v: unknown): v is SwitchOwnership => {
  if (!v || typeof v !== 'object') return false
  const e = v as SwitchOwnership
  return typeof e.accountId === 'string' && /^[a-z0-9-]{1,32}$/.test(e.accountId) && typeof e.localAccountId === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(e.localAccountId)
}
const fields = (e: SwitchOwnership): SwitchOwnership => ({ accountId: e.accountId, localAccountId: e.localAccountId })

export function createSwitchOwnershipStore(opts: { dir: string; keep?: (accountId: string) => boolean; read?: () => unknown; write?: (text: string) => void }): SwitchOwnershipStore {
  const file = path.join(opts.dir, 'codex-ownership.json')
  let entries: SwitchOwnership[] = []
  try {
    const raw = (opts.read ?? (() => JSON.parse(readFileSync(file, 'utf8'))))() as { version?: unknown; entries?: unknown }
    if (raw?.version === 1 && Array.isArray(raw.entries) && raw.entries.every(valid)) entries = raw.entries.filter(e => !opts.keep || opts.keep(e.accountId)).map(fields)
  } catch { /* no usable private ownership yet; never restore a bare active flag as proof */ }
  const write = opts.write ?? ((text: string): void => {
    mkdirSync(opts.dir, { recursive: true, mode: 0o700 })
    const temp = path.join(opts.dir, `.switch-ownership-${process.pid}-${randomBytes(8).toString('hex')}.tmp`)
    try {
      const fd = openSync(temp, 'wx', 0o600)
      try { writeFileSync(fd, text); fsyncSync(fd) } finally { closeSync(fd) }
      renameSync(temp, file)
    } catch (error) { rmSync(temp, { force: true }); throw error }
  })
  const publish = (next: SwitchOwnership[]): void => {
    write(JSON.stringify({ version: 1, entries: next }) + '\n')
    entries = next
  }
  return {
    entries: () => entries.map(fields),
    bind(entry) {
      if (!valid(entry)) throw new Error('invalid switch ownership')
      if (entries.some(e => e.localAccountId === entry.localAccountId && e.accountId !== entry.accountId)) return false
      const next = entries.filter(e => e.accountId !== entry.accountId)
      publish([...next, fields(entry)])
      return true
    },
    forgetAccount(accountId) { publish(entries.filter(e => e.accountId !== accountId)) }
  }
}
