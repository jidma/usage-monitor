// Puts the pieces of the "in use on this computer" marker together (design §3-§5): the local hashes (poller), the site hashes each
// account's last successful batch reported, and the pure matcher. Only booleans, state words and our own account ids leave via
// snapshot/tools; successful owned Switches may also persist a plain Codex account_id in a separate monitor-owned mapping.

import type { Logger } from '@usage-monitor/shared/browser/logger.js'
import type { ActiveFlags, MonitorActive, SourceKind } from '../model/snapshot.js'
import type { Clock } from '../scheduler/scheduler.js'
import { matchActive } from './activeMatch.js'
import type { MatchAccount, SiteIdentity } from './activeMatch.js'
import type { IdentityKeys } from './identityKeys.js'
import { createLocalIdentityPoller } from './localIdentity.js'
import type { ActiveSettings, IdentityFs } from './localIdentity.js'
import type { SwitchOwnershipStore } from './switchOwnership.js'

export interface ActiveView {
  perAccount: Record<string, ActiveFlags>
  monitor: MonitorActive
}

/** What a successful batch reports for the marker: hashes only (32 hex characters each). */
export interface ReportedIdentity {
  claudeOrgHashes?: string[]
  claudeUsageOrgHash?: string | null
  codexHashes?: string[]
}

export interface ActiveTracker {
  start(): void
  stop(): void
  refreshLocal(): Promise<void>
  recordSite(accountId: string, source: SourceKind, identity: ReportedIdentity): void
  /** Only a completed owned Switch may call this; never learns from cancelled/fallback flows or cached failed reads. */
  recordSwitch(accountId: string, source: SourceKind, stillCurrent: () => boolean): Promise<boolean>
  forgetAccount(accountId: string, source?: SourceKind): void
  view(): ActiveView
}

export function createActiveTracker(opts: {
  settings: ActiveSettings
  keys: IdentityKeys
  clock: Clock
  accounts: () => readonly MatchAccount[]
  /** The last saved view, shown until this process has seen the sites (a restart keeps the last marker). */
  restored?: ActiveView | null
  fs?: IdentityFs
  home?: string
  logger?: Logger
  ownership?: SwitchOwnershipStore
}): ActiveTracker {
  const sites = new Map<string, SiteIdentity>()
  const seen = { claudeCode: false, codex: false }
  const poller = createLocalIdentityPoller({ settings: opts.settings, keys: opts.keys, clock: opts.clock, fs: opts.fs, home: opts.home, logger: opts.logger })
  const enabled = { claudeCode: opts.settings.claudeCode, codex: opts.settings.codex }
  let revision = 0

  function view(): ActiveView {
    const { hashes, localCodexAccountId, codexFresh, checkedAt } = poller.current()
    const accounts = opts.accounts()
    const m = matchActive({ local: hashes, accounts, sites, enabled })
    let claudeCode = m.claudeCode
    let codex = m.codex
    const perAccount = m.perAccount
    const records = opts.ownership?.entries().filter(e => accounts.some(a => a.id === e.accountId && a.sources.includes('codex'))) ?? []
    const hits = enabled.codex && codexFresh && localCodexAccountId !== null ? records.filter(e => e.localAccountId === localCodexAccountId) : []
    if (hits.length > 0) {
      const ids = [...new Set(hits.map(e => e.accountId))]
      codex = ids.length > 1 || codex.state === 'ambiguous' || (codex.state === 'matched' && codex.accountId !== ids[0])
        ? { state: 'ambiguous', accountId: null }
        : { state: 'matched', accountId: ids[0] }
      for (const a of accounts) perAccount[a.id].codex = codex.state === 'matched' && codex.accountId === a.id
    }
    const r = opts.restored
    // Until this process has seen a site of that kind, keep what the last run saved (so a restart does not blank the marker).
    if (r) {
      if (enabled.claudeCode && !seen.claudeCode) {
        claudeCode = { ...r.monitor.claudeCode, restored: true }
        for (const a of accounts) perAccount[a.id].claudeCode = r.perAccount[a.id]?.claudeCode === true
      }
      if (enabled.codex && !seen.codex && !opts.ownership) {
        codex = { ...r.monitor.codex, restored: true }
        for (const a of accounts) perAccount[a.id].codex = r.perAccount[a.id]?.codex === true && a.sources.includes('codex')
      }
    }
    return { perAccount, monitor: { claudeCode, codex, checkedAt: checkedAt ?? r?.monitor.checkedAt ?? null } }
  }

  return {
    start: () => poller.start(),
    stop: () => poller.stop(),
    refreshLocal: () => poller.refreshNow(),
    async recordSwitch(accountId, source, stillCurrent) {
      if (source !== 'codex' || !enabled.codex || !stillCurrent()) return false
      const currentRevision = ++revision
      let timer: ReturnType<typeof setTimeout> | undefined
      const read = await Promise.race([
        poller.refreshNow(true).then(() => true, () => false),
        new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), 1000); timer.unref?.() })
      ])
      if (timer) clearTimeout(timer)
      if (!read) return false // late read may update the poller, but this completion can never commit afterward
      const local = poller.current()
      if (!stillCurrent() || currentRevision !== revision || !opts.ownership || !local.codexFresh || !local.localCodexAccountId || !opts.accounts().some(a => a.id === accountId && a.sources.includes(source))) return false
      const known = view().monitor.codex
      if (!known.restored && (known.state === 'ambiguous' || known.state === 'unmonitored' || (known.state === 'matched' && known.accountId !== accountId))) return false
      // No awaits between these guards, the private atomic write, and publishing the association.
      try {
        return opts.ownership.bind({ accountId, localAccountId: local.localCodexAccountId })
      } catch {
        opts.logger?.warn('switch ownership not saved')
        return false
      }
    },
    recordSite(accountId, source, identity) {
      const old = sites.get(accountId) ?? { claudeOrgHashes: [], claudeUsageOrgHash: null, codexHashes: [], seenAt: '' }
      const next: SiteIdentity = { ...old, seenAt: opts.clock.now().toISOString() }
      if (source === 'claude' && identity.claudeOrgHashes && identity.claudeOrgHashes.length > 0) {
        next.claudeOrgHashes = identity.claudeOrgHashes
        next.claudeUsageOrgHash = identity.claudeUsageOrgHash ?? null
        seen.claudeCode = true
      }
      if (source === 'codex' && identity.codexHashes && identity.codexHashes.length > 0) {
        next.codexHashes = identity.codexHashes
        seen.codex = true
      }
      sites.set(accountId, next) // a later failed cycle never calls this, so the last good identity stays
    },
    forgetAccount: (accountId, source) => {
      revision++
      if (!source) sites.delete(accountId)
      else {
        const old = sites.get(accountId)
        if (old) sites.set(accountId, source === 'codex' ? { ...old, codexHashes: [] } : { ...old, claudeOrgHashes: [], claudeUsageOrgHash: null })
      }
      if (!source || source === 'codex') {
        try { opts.ownership?.forgetAccount(accountId) } catch { opts.logger?.warn('switch ownership not saved') }
      }
    },
    view
  }
}
