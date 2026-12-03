// Which monitored account does this computer's Claude Code / Codex login belong to? PURE (design §4): compares the LOCAL hash with
// the hashes the sites reported for each account. Only hashes go in; only flags, states and our own account ids come out.

import type { ActiveFlags, ActiveKind } from '../model/snapshot.js'
export type { ActiveFlags, ActiveKind, ActiveState } from '../model/snapshot.js'

export interface SiteIdentity {
  /** Hashes of every organization of the account (claude.ai). */
  claudeOrgHashes: string[]
  /** The hash of the organization whose usage answered 200 (the one the account bills to), if known. */
  claudeUsageOrgHash: string | null
  /** Hashes the chatgpt.com batch reported for the account. */
  codexHashes: string[]
  seenAt: string
}

export interface MatchAccount { id: string; sources: readonly string[] }

export interface MatchInput {
  local: { claudeCode: string | null; codex: string | null }
  accounts: readonly MatchAccount[]
  sites: ReadonlyMap<string, SiteIdentity>
  enabled: { claudeCode: boolean; codex: boolean }
}

export interface MatchResult {
  claudeCode: ActiveKind
  codex: ActiveKind
  perAccount: Record<string, ActiveFlags>
}

function matchOne(local: string | null, candidates: Array<{ id: string; hashes: string[]; usage: string | null; known: boolean }>): ActiveKind {
  if (local === null) return { state: 'unknown', accountId: null }
  const hits = candidates.filter((c) => c.hashes.includes(local))
  if (hits.length === 1) return { state: 'matched', accountId: hits[0].id }
  if (hits.length > 1) {
    const byUsage = hits.filter((c) => c.usage === local)
    return byUsage.length === 1 ? { state: 'matched', accountId: byUsage[0].id } : { state: 'ambiguous', accountId: null }
  }
  // No account has it: logged in to something not monitored here, but only when EVERY candidate account has been seen.
  return candidates.length > 0 && candidates.every((c) => c.known) ? { state: 'unmonitored', accountId: null } : { state: 'unknown', accountId: null, reason: 'unplaced' }
}

export function matchActive(input: MatchInput): MatchResult {
  const perAccount: Record<string, ActiveFlags> = {}
  for (const a of input.accounts) perAccount[a.id] = { claudeCode: false, codex: false }

  const claudeCandidates = input.accounts.filter((a) => a.sources.includes('claude')).map((a) => {
    const s = input.sites.get(a.id)
    return { id: a.id, hashes: s?.claudeOrgHashes ?? [], usage: s?.claudeUsageOrgHash ?? null, known: (s?.claudeOrgHashes.length ?? 0) > 0 }
  })
  const codexCandidates = input.accounts.filter((a) => a.sources.includes('codex')).map((a) => {
    const s = input.sites.get(a.id)
    return { id: a.id, hashes: s?.codexHashes ?? [], usage: null, known: (s?.codexHashes.length ?? 0) > 0 }
  })

  const claudeCode: ActiveKind = input.enabled.claudeCode ? matchOne(input.local.claudeCode, claudeCandidates) : { state: 'off', accountId: null }
  const codex: ActiveKind = input.enabled.codex ? matchOne(input.local.codex, codexCandidates) : { state: 'off', accountId: null }
  if (claudeCode.state === 'matched' && claudeCode.accountId) perAccount[claudeCode.accountId].claudeCode = true
  if (codex.state === 'matched' && codex.accountId) perAccount[codex.accountId].codex = true
  return { claudeCode, codex, perAccount }
}
