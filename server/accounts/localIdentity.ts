// What this computer's own logins are: site-comparison hashes plus the approved private Codex ownership identifier.
//
//   Claude Code : ~/.claude.json  -> oauthAccount.organizationUuid   (profile data, not a credential)
//   Codex       : ~/.codex/auth.json -> tokens.account_id            (a plain id stored next to the tokens)
//
// Rules, each tested: files are only ever opened READ-ONLY (no write, rename, lock, chmod, utimes); the extractors return
// hashes (or null) for site comparison; the Codex buffer is zero-filled right after parsing and no token key is
// named or read; the validated Codex account identifier may also be returned privately to the approved plain ownership mapping.
// Nothing is logged but counts and fixed words; the Keychain is never touched; a disabled side (the kill
// switch `settings.activeOnThisMac.codex: false`) is never opened at all. The poller stats both files every 10 s and
// re-reads only on a change (debounced 2 s) or when asked at a cycle start; `fs.watch` is not used (atomic replaces break it
// on macOS). A failed parse (a half-written file) keeps the previous hash and retries; after 60 s of failures the side is
// `null` (unknown).

import { readFile, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { Logger } from '@usage-monitor/shared/browser/logger.js'
import type { Clock } from '../scheduler/scheduler.js'
import type { IdentityKeys } from './identityKeys.js'

export interface ActiveSettings {
  claudeCode: boolean
  codex: boolean
  claudeConfigFiles: string[]
  codexAuthFile: string
}

export const DEFAULT_ACTIVE_SETTINGS: ActiveSettings = {
  claudeCode: false,
  codex: false,
  claudeConfigFiles: ['~/.claude.json'],
  codexAuthFile: '~/.codex/auth.json'
}

/**
 * Who uses the Codex login the monitor watches (W2.163). The Mac's own `~/.codex/auth.json` = Codex on this computer (null: nothing to say).
 * Any other `codexAuthFile` is other tools's Codex sign-in (the link other tools's agents sign in through), so the page may say "in use by other tools".
 * A Codex Switch still changes the Mac's own CLI login, not this file.
 */
export function codexInUseBy(codexAuthFile: string, home?: string): string | null {
  return expandHome(codexAuthFile, home) === expandHome(DEFAULT_ACTIVE_SETTINGS.codexAuthFile, home) ? null : 'other tools'
}

export interface LocalHashes {
  claudeCode: string | null
  codex: string | null
}

/** The file operations used here (read-only on purpose: there is no write function to call). */
export interface IdentityFs {
  readFile(file: string): Promise<Buffer>
  stat(file: string): Promise<{ mtimeMs: number; size: number; ino: number }>
}

export const realIdentityFs: IdentityFs = {
  readFile: (file) => readFile(file),
  stat: async (file) => {
    const s = await stat(file)
    return { mtimeMs: s.mtimeMs, size: s.size, ino: s.ino }
  }
}

export const expandHome = (p: string, home = os.homedir()): string => (p === '~' ? home : p.startsWith('~/') ? path.join(home, p.slice(2)) : p)

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const CODEX_ACCOUNT_ID = /^[A-Za-z0-9_-]{8,64}$/

/** A real ~/.claude.json is about 100 KB; anything over this is not read at all (reported as no login, i.e. unknown). */
export const MAX_CLAUDE_CONFIG_BYTES = 5 * 1024 * 1024

export type ReadResult = { ok: true; hash: string | null; localAccountId?: string | null } | { ok: false }

/** Claude Code's organization, hashed. `ok:false` = unreadable or not parseable now (keep the previous value). */
export async function readClaudeCodeOrg(files: readonly string[], keys: IdentityKeys, fs: IdentityFs): Promise<ReadResult> {
  let anyReadable = false
  for (const file of files) {
    let buf: Buffer
    try {
      const size = await fs.stat(file).then((x) => x.size, () => 0) // a failed stat is not fatal: the read decides
      if (size > MAX_CLAUDE_CONFIG_BYTES) {
        anyReadable = true
        continue
      }
      buf = await fs.readFile(file)
    } catch {
      continue
    }
    try {
      if (buf.length > MAX_CLAUDE_CONFIG_BYTES) {
        anyReadable = true
        continue
      }
      const parsed = JSON.parse(buf.toString('utf8')) as { oauthAccount?: { organizationUuid?: unknown } } | null
      anyReadable = true
      const org = parsed?.oauthAccount?.organizationUuid
      if (typeof org === 'string' && UUID.test(org)) return { ok: true, hash: keys.hash('claude', org) }
    } catch {
      /* half-written: not readable now */
    } finally {
      buf.fill(0)
    }
  }
  return anyReadable ? { ok: true, hash: null } : { ok: false }
}

const QUOTE = 0x22
const isSpace = (c: number): boolean => c === 0x20 || c === 0x0a || c === 0x0d || c === 0x09

/** Index of the first byte at or after `from` that is not whitespace (or the length). */
function skipSpace(buf: Buffer, from: number): number {
  let i = from
  while (i < buf.length && isSpace(buf[i])) i++
  return i
}

/**
 * The string value of `tokens.account_id`, found by scanning the BYTES: the document is never parsed, so the token fields next
 * to it never become strings. null = not there (an API-key login has no tokens), undefined = the file is not complete JSON now.
 */
function scanCodexAccountId(buf: Buffer): string | null | undefined {
  let end = buf.length
  while (end > 0 && isSpace(buf[end - 1])) end--
  const start = skipSpace(buf, 0)
  if (end === 0 || buf[start] !== 0x7b || buf[end - 1] !== 0x7d) return undefined // not "{ ... }": empty or half-written
  const tokens = buf.indexOf('"tokens"')
  if (tokens < 0) return null
  let i = skipSpace(buf, tokens + 8)
  if (buf[i] !== 0x3a) return null
  i = skipSpace(buf, i + 1)
  if (buf[i] !== 0x7b) return null // "tokens": null
  const key = buf.indexOf('"account_id"', i)
  if (key < 0) return null
  i = skipSpace(buf, key + 12)
  if (buf[i] !== 0x3a) return null
  i = skipSpace(buf, i + 1)
  if (buf[i] !== QUOTE) return null // not a string
  const from = i + 1
  let to = from
  while (to < buf.length && buf[to] !== QUOTE && to - from <= 64) to++
  if (buf[to] !== QUOTE) return null
  return buf.toString('latin1', from, to)
}

/** Codex's account id, hashed at once; the buffer is zero-filled; nothing else of the file is read or turned into a string. */
export async function readCodexAccount(file: string, keys: IdentityKeys, fs: IdentityFs, includeLocalId = false): Promise<ReadResult> {
  let buf: Buffer
  try {
    buf = await fs.readFile(file)
  } catch {
    return { ok: false }
  }
  try {
    const id = scanCodexAccountId(buf)
    if (id === undefined) return { ok: false }
    const accountId = id !== null && CODEX_ACCOUNT_ID.test(id) ? id : null
    return { ok: true, hash: accountId === null ? null : keys.hash('codex', accountId), ...(includeLocalId ? { localAccountId: accountId } : {}) }
  } finally {
    buf.fill(0)
  }
}

/** Does this Codex login folder hold a login file? Existence only (W2.83: an account's own `CODEX_HOME`); the content is never read here. */
export async function hasCodexLogin(dir: string): Promise<boolean> {
  try { return (await stat(path.join(dir, 'auth.json'))).isFile() } catch { return false }
}

export interface LocalIdentityPoller {
  start(): void
  stop(): void
  /** Re-read now (a cycle start). Resolves when the read has finished. */
  refreshNow(fresh?: boolean): Promise<void>
  current(): { hashes: LocalHashes; checkedAt: string | null; localCodexAccountId: string | null; codexFresh: boolean }
}

export const STAT_INTERVAL_MS = 10_000
export const DEBOUNCE_MS = 2_000
export const FAILURE_GRACE_MS = 60_000

export function createLocalIdentityPoller(opts: {
  settings: ActiveSettings
  keys: IdentityKeys
  clock: Clock
  fs?: IdentityFs
  home?: string
  logger?: Logger
  /** Called after every read that changed a hash. */
  onChange?: () => void
}): LocalIdentityPoller {
  const fs = opts.fs ?? realIdentityFs
  const { settings, keys, clock, logger } = opts
  const claudeFiles = settings.claudeConfigFiles.map((f) => expandHome(f, opts.home))
  const codexFile = expandHome(settings.codexAuthFile, opts.home)
  let hashes: LocalHashes = { claudeCode: null, codex: null }
  let localCodexAccountId: string | null = null
  let codexFresh = false
  let checkedAt: string | null = null
  const lastGood: { claudeCode: number | null; codex: number | null } = { claudeCode: null, codex: null }
  const failingSince: { claudeCode: number | null; codex: number | null } = { claudeCode: null, codex: null }
  let signature: string | null = null
  let timer: unknown = null
  let debounce: unknown = null
  let reading: Promise<void> | null = null

  async function fingerprint(): Promise<string> {
    const parts: string[] = []
    const files = [...(settings.claudeCode ? claudeFiles : []), ...(settings.codex ? [codexFile] : [])]
    for (const f of files) {
      try {
        const s = await fs.stat(f)
        parts.push(`${s.mtimeMs}:${s.size}:${s.ino}`)
      } catch {
        parts.push('missing')
      }
    }
    return parts.join('|')
  }

  async function readAll(): Promise<void> {
    const nowMs = clock.now().getTime()
    const next: LocalHashes = { ...hashes }
    const apply = (key: 'claudeCode' | 'codex', r: ReadResult) => {
      if (r.ok) {
        next[key] = r.hash
        lastGood[key] = nowMs
        failingSince[key] = null
      } else {
        failingSince[key] ??= nowMs
        if (nowMs - failingSince[key]! >= FAILURE_GRACE_MS) next[key] = null // unknown after 60 s of failures
      }
    }
    if (settings.claudeCode) apply('claudeCode', await readClaudeCodeOrg(claudeFiles, keys, fs))
    if (settings.codex) {
      const result = await readCodexAccount(codexFile, keys, fs, true)
      codexFresh = result.ok
      localCodexAccountId = result.ok ? result.localAccountId ?? null : null
      apply('codex', result)
    }
    const changed = next.claudeCode !== hashes.claudeCode || next.codex !== hashes.codex
    hashes = next
    checkedAt = clock.now().toISOString()
    if (changed) {
      logger?.info('local login changed', { claudeCode: next.claudeCode !== null, codex: next.codex !== null })
      opts.onChange?.()
    }
  }

  function read(): Promise<void> {
    reading ??= readAll().catch(() => undefined).finally(() => { reading = null })
    return reading
  }

  async function tick(): Promise<void> {
    const sig = await fingerprint()
    if (sig === signature) return
    signature = sig
    if (debounce !== null) clock.clearTimeout(debounce)
    debounce = clock.setTimeout(() => { debounce = null; void read() }, DEBOUNCE_MS)
  }

  function schedule(): void {
    timer = clock.setTimeout(() => { void tick().finally(() => { if (timer !== null) schedule() }) }, STAT_INTERVAL_MS)
  }

  return {
    start() {
      if (timer !== null) return
      void (async () => { signature = await fingerprint(); await read() })()
      schedule()
    },
    stop() {
      if (timer !== null) clock.clearTimeout(timer)
      if (debounce !== null) clock.clearTimeout(debounce)
      timer = null
      debounce = null
    },
    async refreshNow(forceFresh = false) {
      if (forceFresh && reading) await reading
      signature = await fingerprint()
      await read()
    },
    current: () => ({ hashes, checkedAt, localCodexAccountId, codexFresh })
  }
}
