// Wiring for ONE account (used by the composition root in 3.2 and by the live run): a cold edge on the account's
// profile, a provider whose registry holds the account's targets, and nothing else.

import path from 'node:path'
import { backupBeforeLaunch, defaultBackupRoot } from '@usage-monitor/shared/browser/profileBackup.js'
import { createBrowserEdge } from '../browser/browser-provider-io.js'
import type { UsageBrowserEdge } from '../browser/browser-provider-io.js'
import { createBrowserProvider } from '../browser/browser-provider.js'
import type { BrowserProvider } from '../browser/browser-provider.js'
import { createTargetRegistry } from '@usage-monitor/shared/browser/browser-target.js'
import type { TargetRegistry } from '@usage-monitor/shared/browser/browser-target.js'
import type { ChromeUa } from '@usage-monitor/shared/browser/chromeUa.js'
import type { Logger } from '@usage-monitor/shared/browser/logger.js'
import type { SourceKind } from '../model/snapshot.js'
import { targetFor } from './targets.js'

const ACCOUNT_ID = /^[a-z0-9-]{1,32}$/

export interface AccountRuntime {
  accountId: string
  provider: BrowserProvider
  edge: UsageBrowserEdge
  /**
   * Live change of the account's sources (Codex switched on or off). The provider reads its target registry at the time of
   * each operation and each login plan, so this takes effect at once. Never call it while a login window is open for the
   * account (the account manager refuses that).
   */
  setSources?(sources: readonly SourceKind[]): void
}

/** A registry whose targets can be replaced; the provider only ever calls get/has/ids. */
export function createMutableRegistry(sources: readonly SourceKind[]): { registry: TargetRegistry; set(sources: readonly SourceKind[]): void } {
  // Only Claude has a browser target: Codex usage is read from the official CLI (adapters/codexAppServer.ts).
  const targets = (list: readonly SourceKind[]) => list.filter((s): s is 'claude' => s === 'claude').map((s) => targetFor(s))
  let current = createTargetRegistry(targets(sources))
  const registry: TargetRegistry = { get: (id) => current.get(id), has: (id) => current.has(id), ids: () => current.ids() }
  return { registry, set: (next) => { current = createTargetRegistry(targets(next)) } }
}

export function createAccountRuntime(opts: {
  accountId: string
  sources: readonly SourceKind[]
  /** `<home>/profiles` */
  profilesDir: string
  ua: ChromeUa
  logger?: Logger
  operationTimeoutMs?: number
  /** The installed Chrome's version, for the login-file backup before a launch with a new version (W2.139). */
  installedVersion?: () => string | null
}): AccountRuntime {
  if (!ACCOUNT_ID.test(opts.accountId)) throw new Error('invalid account id')
  const logger = opts.logger?.child(opts.accountId, { accountId: opts.accountId })
  const profileDir = path.join(opts.profilesDir, opts.accountId)
  const backupRoot = defaultBackupRoot(profileDir)
  const edge = createBrowserEdge({
    profileDir, ua: opts.ua, logger, operationTimeoutMs: opts.operationTimeoutMs,
    ...(backupRoot === null ? {} : { beforeLaunch: () => backupBeforeLaunch({ profileDir, backupRoot, installedVersion: opts.installedVersion ?? (() => null), log: (line) => logger?.warn(line) }) })
  })
  const mutable = createMutableRegistry(opts.sources)
  const provider = createBrowserProvider({
    edge,
    registry: mutable.registry,
    clock: () => new Date().toISOString(),
    logger
  })
  return { accountId: opts.accountId, provider, edge, setSources: (sources) => mutable.set(sources) }
}
