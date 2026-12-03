// Which Codex login belongs to which account, and the outcome the scheduler records for a Codex source (W2.83).
//
//   1. This computer's default login (`~/.codex`, whoever it is signed in as right now) is read once (shared for 60 s). Its figures go to
//      the account the monitor has recorded as that login's owner (the private account_id mapping of an owned Switch), and to nobody else.
//   2. An account may have its own login folder: `<home>/codex-homes/<account>/` (CODEX_HOME for `codex login` and for the read). It is
//      used when the default login is not this account's. The first successful read there records the owner (refused when that Codex
//      account already belongs to another card); a later read must answer with the same account, otherwise nothing is attributed.
//   3. No login for the account: a quiet, stale result. No error, no retry storm, no "login required".
//
// Auth files are never copied between folders and never read here (the CLI reads its own); only the account id the CLI reports is used.

import path from 'node:path'
import type { Logger } from '@usage-monitor/shared/browser/logger.js'
import type { IdentityKeys } from '../accounts/identityKeys.js'
import { hasCodexLogin } from '../accounts/localIdentity.js'
import type { SwitchOwnershipStore } from '../accounts/switchOwnership.js'
import type { SourceOutcome } from '../scheduler/scheduler.js'
import type { CodexAppServer, CodexReadResult } from './codexAppServer.js'

export const DEFAULT_SHARE_MS = 60_000

export interface CodexUsageDeps {
  server: Pick<CodexAppServer, 'read'>
  /** The codex executable, or null when none is installed. */
  binary(): string | null
  env(binary: string): Record<string, string>
  /** `<home>/codex-homes`: one folder per account id. */
  homesDir: string
  ownership: Pick<SwitchOwnershipStore, 'entries' | 'bind'>
  identityKeys?: Pick<IdentityKeys, 'hash'>
  /** Does this login folder hold a login file? (existence only; the content is never read here) */
  hasLogin?(dir: string): boolean | Promise<boolean>
  now?: () => number
  logger?: Logger
  shareMs?: number
}

export interface CodexUsage {
  fetch(accountId: string): Promise<SourceOutcome>
  /** The folder this account's own Codex login lives in. */
  homeOf(accountId: string): string
  /** After a usage-only sign-in into the account's own folder: which Codex account is it, and may this card own it? Records the owner. */
  verifyOwnLogin(accountId: string): Promise<'ok' | 'duplicate' | 'mismatch' | 'unknown'>
  /** Forget the shared default-login read (after a login changed something). */
  forget(): void
}

const ID = /^[a-z0-9-]{1,32}$/

export function createCodexUsage(deps: CodexUsageDeps): CodexUsage {
  const now = deps.now ?? Date.now
  const shareMs = deps.shareMs ?? DEFAULT_SHARE_MS
  const hasLogin = deps.hasLogin ?? hasCodexLogin
  let shared: { at: number; promise: Promise<CodexReadResult> } | null = null
  const told = new Map<string, string>() // accountId -> last reason logged, so a standing condition is logged once

  const homeOf = (accountId: string): string => path.join(deps.homesDir, accountId)
  const quiet = (accountId: string, why: 'no-login' | 'unavailable' | 'mismatch' | 'no-binary'): SourceOutcome => {
    if (told.get(accountId) !== why) {
      told.set(accountId, why)
      if (why !== 'no-login') deps.logger?.warn('codex usage not available', { accountId, reason: why })
      else deps.logger?.info('codex usage: no login for this account yet', { accountId })
    }
    return { ok: false, category: 'other', quiet: why === 'no-login' ? 'no-login' : 'unavailable' }
  }
  const ok = (accountId: string, id: string, r: Extract<CodexReadResult, { ok: true }>): SourceOutcome => {
    told.delete(accountId)
    // The "in use on this computer" marker compares this hash with the hash of the login file's account; same function, same id.
    const identity = deps.identityKeys ? { identity: { codexHashes: [deps.identityKeys.hash('codex', id)] } } : {}
    return { ok: true, parsed: r.parsed, ...identity }
  }
  const ownerOf = (id: string): string | undefined => deps.ownership.entries().find((e) => e.localAccountId === id)?.accountId

  async function defaultRead(binary: string): Promise<CodexReadResult> {
    const t = now()
    if (shared && t - shared.at < shareMs) return shared.promise
    const promise = deps.server.read({ binary, home: null, env: deps.env(binary) })
    shared = { at: t, promise }
    return promise
  }

  async function fetch(accountId: string): Promise<SourceOutcome> {
    if (!ID.test(accountId)) return quiet(accountId, 'unavailable')
    const binary = deps.binary()
    if (binary === null) return quiet(accountId, 'no-binary')
    // Standalone monitoring always reads this card's own isolated login folder.
    const dir = homeOf(accountId)
    if (!(await hasLogin(dir))) return quiet(accountId, 'no-login')
    const r = await deps.server.read({ binary, home: dir, env: deps.env(binary) })
    if (!r.ok) return quiet(accountId, r.reason === 'no-login' ? 'no-login' : 'unavailable')
    const bound = deps.ownership.entries().find((e) => e.accountId === accountId)
    if (bound === undefined) {
      let bindOk = false
      try { bindOk = deps.ownership.bind({ accountId, localAccountId: r.accountId }) } catch { bindOk = false }
      if (!bindOk) return quiet(accountId, 'mismatch')
    } else if (bound.localAccountId !== r.accountId) {
      return quiet(accountId, 'mismatch')
    }
    return ok(accountId, r.accountId, r)
  }

  async function verifyOwnLogin(accountId: string): Promise<'ok' | 'duplicate' | 'mismatch' | 'unknown'> {
    if (!ID.test(accountId)) return 'unknown'
    const binary = deps.binary()
    if (binary === null) return 'unknown'
    const r = await deps.server.read({ binary, home: homeOf(accountId), env: deps.env(binary) })
    if (!r.ok) return 'unknown'
    const bound = deps.ownership.entries().find((e) => e.accountId === accountId)
    if (bound !== undefined) return bound.localAccountId === r.accountId ? 'ok' : 'mismatch'
    let done = false
    try { done = deps.ownership.bind({ accountId, localAccountId: r.accountId }) } catch { return 'unknown' }
    return done ? 'ok' : 'duplicate'
  }

  return { fetch, homeOf, verifyOwnLogin, forget: () => { shared = null } }
}
