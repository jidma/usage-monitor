// The real AccountFetcher (architecture §8; review "For 3.1" items 3, 5, 6): one account, cold, headless only.
//
//   fetch(account, sources): for each due source, run the target's `usage` op through the account's provider (the
//     provider launches headless lazily), parse the documents, and return per source either the parser output or a
//     §7.3 error category. It NEVER throws. For claude it also returns the organization INDEX that answered (never
//     the uuid). Afterwards the context is closed (`suspend`), unless a login is in flight for that account.
//   abort(account): called by the scheduler when the account overran its 60 s deadline. It NEVER touches a login
//     window: if a login is in flight it does nothing. Otherwise it stops the late fetch at once (closes the context,
//     which ends the hung page work) and marks the run aborted so no further source is started.
//
// Logging: fixed fields only (accountId, source, category, errorName, status, orgIndex, orgCount, durationMs).

import { browserFailureCode, DEFAULT_RETRY_AFTER_MS } from '@usage-monitor/shared/browser/browser-failure.js'
import type { BrowserProvider, RunOpResult } from '../browser/browser-provider.js'
import type { JsonValue } from '@usage-monitor/shared/browser/browser-target.js'
import type { IdentityKeys } from '../accounts/identityKeys.js'
import { isIdentityHash } from '../accounts/identityKeys.js'
import type { ReportedIdentity } from '../accounts/activeTracker.js'
import type { Logger } from '@usage-monitor/shared/browser/logger.js'
import type { AccountFetcher, SourceOutcome } from '../scheduler/scheduler.js'
import type { ErrorCategory, SourceKind } from '../model/snapshot.js'
import { safeFetchDiagnostic } from '../model/fetchDiagnostic.js'
import { classifyBatchError } from './batchCommon.js'
import type { BatchError } from './batchCommon.js'
import { parseClaude } from './claudeParse.js'
import type { CodexUsage } from './codexUsage.js'

export interface AccountFetcherDeps {
  /** The account's provider (one per account; its registry holds that account's targets). */
  providerFor(accountId: string): BrowserProvider | undefined
  now?: () => Date
  logger?: Logger
  /** The marker's subkeys: handed to each site's batch so it can hash ids in the page (absent: no identity is returned). */
  identityKeys?: IdentityKeys
  /** Codex sources are read from the official CLI (W2.83), never from a browser. Absent: Codex sources stay quietly stale. */
  codex?: Pick<CodexUsage, 'fetch'>
}

/** The provider surface the fetcher needs, plus the login latch. */
export type FetcherProvider = Pick<BrowserProvider, 'status' | 'refresh' | 'runOperation' | 'suspend' | 'shutdown' | 'loginActive'>

type Obj = Record<string, unknown>
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v)
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : null)

/** The marker hashes a batch reported, re-validated: only 32-hex strings survive, everything else is dropped. */
function identityOf(raw: unknown): { identity?: ReportedIdentity } {
  if (!isObj(raw)) return {}
  const list = (v: unknown): string[] => (Array.isArray(v) ? v.filter(isIdentityHash).slice(0, 50) : [])
  const identity: ReportedIdentity = {
    claudeOrgHashes: list(raw.claudeOrgHashes),
    claudeUsageOrgHash: isIdentityHash(raw.claudeUsageOrgHash) ? raw.claudeUsageOrgHash : null,
    codexHashes: list(raw.codexHashes)
  }
  return identity.claudeOrgHashes?.length || identity.codexHashes?.length ? { identity } : {}
}

/** Turn a provider result for one source into a SourceOutcome. PURE. */
export function toOutcome(source: SourceKind, result: RunOpResult, now: Date): SourceOutcome {
  if (!result.ok) {
    if (result.reason === 'not-authenticated') return { ok: false, category: 'not-authenticated' }
    if (result.reason === 'error' && typeof result.detail === 'string' && result.detail.endsWith('timed out')) return { ok: false, category: 'timeout' }
    return { ok: false, category: 'other' }
  }
  const r = result.value
  if (!isObj(r) || r.kind !== source) return { ok: false, category: 'parse' }
  if (r.ok !== true) {
    if (r.noUsableOrg === true) return { ok: false, category: 'no-usable-org' }
    const error = isObj(r.error) ? r.error : null
    const category = classifyBatchError(error as unknown as BatchError | null)
    const retry = error?.retryAfterMs
    const retryAfterMs = category === 'rate-limited' && typeof retry === 'number' && Number.isSafeInteger(retry) && retry >= 0 && Number.isFinite(new Date(now.getTime() + retry).getTime()) ? retry : undefined
    const networkCode = error?.network ? browserFailureCode(error.networkCode) : undefined
    const diagnostic = safeFetchDiagnostic(error)
    return { ok: false, category, ...(retryAfterMs === undefined ? {} : { retryAfterMs }), ...(networkCode ? { networkCode } : {}), ...(Object.keys(diagnostic).length ? { diagnostic } : {}) }
  }
  if (source !== 'claude') return { ok: false, category: 'parse' }
  const docs = isObj(r.docs) ? r.docs : {}
  const optionalError = r.creditsError
  const rateError = isObj(optionalError) && optionalError.status === 429 ? optionalError : null
  const retry = rateError?.retryAfterMs
  const retryAfterMs = rateError ? (typeof retry === 'number' && Number.isSafeInteger(retry) && retry >= 0 && Number.isFinite(new Date(now.getTime() + retry).getTime()) ? retry : DEFAULT_RETRY_AFTER_MS) : undefined
  const cooldown = retryAfterMs === undefined ? {} : { retryAfterMs }
  const orgCount = num(r.orgCount)
  const parsed = parseClaude(docs.usage, docs.credits === null ? undefined : docs.credits, { now, orgCount })
  if (!parsed.ok) return { ok: false, category: 'parse', ...cooldown }
  return { ok: true, parsed: parsed.value, orgIndex: num(r.orgIndex), ...cooldown, ...identityOf(r.identity) }
}

export interface RealAccountFetcher extends AccountFetcher {
  abort(accountId: string): Promise<void>
  /** For tests and the report: the organization count each account last showed. */
  orgCount(accountId: string): number | null
}

export function createAccountFetcher(deps: AccountFetcherDeps & { providerFor(accountId: string): FetcherProvider | undefined }): RealAccountFetcher {
  const now = deps.now ?? (() => new Date())
  const log = deps.logger
  const runs = new Map<string, number>() // current run token per account
  const aborted = new Set<string>() // `${accountId}#${token}`
  const orgCounts = new Map<string, number>()

  async function fetch(accountId: string, sources: readonly SourceKind[], hints: { rememberedOrgIndex: number | null }) {
    const out: Partial<Record<SourceKind, SourceOutcome>> = {}
    // Codex: the official CLI, no browser. Never throws, never waits for a login window.
    if (sources.includes('codex')) {
      out.codex = await (deps.codex?.fetch(accountId) ?? Promise.resolve({ ok: false, category: 'other', quiet: 'unavailable' } as SourceOutcome)).catch((): SourceOutcome => ({ ok: false, category: 'other', quiet: 'unavailable' }))
    }
    const browserSources = sources.filter((s) => s !== 'codex')
    if (browserSources.length === 0) return out
    const provider = deps.providerFor(accountId)
    if (!provider) {
      for (const s of browserSources) out[s] = { ok: false, category: 'other' }
      return out
    }
    const token = (runs.get(accountId) ?? 0) + 1
    runs.set(accountId, token)
    const isAborted = () => aborted.has(`${accountId}#${token}`)
    try {
      for (const source of browserSources) {
        if (isAborted()) {
          out[source] = { ok: false, category: 'timeout' }
          continue
        }
        if (provider.loginActive()) {
          out[source] = { ok: false, category: 'other' }
          continue
        }
        const started = Date.now()
        try {
          let state = provider.status(source).state
          // The scheduler admits signed-out sources only for an explicit manual refresh.
          // Re-probe their cached provider state too, so an external manual sign-in can recover.
          if (state === 'unknown' || state === 'login-required' || state === 'expired') state = (await provider.refresh(source)).state
          if (state !== 'authenticated') {
            out[source] = { ok: false, category: state === 'login-in-progress' ? 'other' : 'not-authenticated' }
            continue
          }
          const args: JsonValue = { rememberedOrgIndex: hints.rememberedOrgIndex, rememberedOrgCount: orgCounts.get(accountId) ?? null, identityKey: deps.identityKeys?.subkeyHex('claude') ?? null }
          const result = await provider.runOperation(source, 'usage', 'usage', args)
          if (isAborted()) {
            out[source] = { ok: false, category: 'timeout' }
            continue
          }
          if (result.ok && isObj(result.value) && typeof result.value.orgCount === 'number') orgCounts.set(accountId, result.value.orgCount)
          const outcome = toOutcome(source, result, now())
          out[source] = outcome
          log?.info('source batch', {
            accountId, source, durationMs: Date.now() - started,
            ...(outcome.ok ? {} : { category: outcome.category, ...(outcome.networkCode ? { networkCode: outcome.networkCode } : {}), ...outcome.diagnostic }),
            ...(source === 'claude' && result.ok && isObj(result.value) ? { orgIndex: num(result.value.orgIndex), orgCount: num(result.value.orgCount) } : {})
          })
        } catch (e) {
          out[source] = { ok: false, category: 'other' }
          log?.warn('source batch threw', { accountId, source, errorName: e instanceof Error ? e.name : 'unknown' })
        }
      }
    } finally {
      // Cold: close the context after the account, but NEVER while a login window is open, and not after an abort
      // (abort already closed it). suspend() is a barrier transition: it drains in-flight ops first.
      if (!provider.loginActive() && !isAborted()) await provider.suspend().catch(() => undefined)
      aborted.delete(`${accountId}#${token}`)
    }
    return out
  }

  async function abort(accountId: string): Promise<void> {
    const provider = deps.providerFor(accountId)
    if (!provider) return
    if (provider.loginActive()) {
      log?.info('abort skipped: login window open', { accountId })
      return
    }
    const token = runs.get(accountId)
    if (token !== undefined) aborted.add(`${accountId}#${token}`)
    // Not a barrier transition: close NOW, so a hung op ends instead of being drained. Never during a login (checked).
    await provider.shutdown().catch(() => undefined)
    log?.warn('account fetch aborted', { accountId, category: 'timeout' satisfies ErrorCategory })
  }

  return { fetch, abort, orgCount: (accountId) => orgCounts.get(accountId) ?? null }
}
