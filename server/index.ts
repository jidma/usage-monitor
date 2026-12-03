#!/usr/bin/env node
// usage-monitor composition root (architecture §2, §3): a standalone host server on 127.0.0.1:3081.
//
//   config.ts      paths, accounts.json, settings, the bearer token (a missing token refuses to start)
//   http/auth.ts   bearer + Origin refusal, installed through the shared kit's `middleware` option (guards /mcp too)
//   http/adminRoutes.ts  /healthz and /v1/*; ONE global login slot
//   scheduler      chained cold cycles over the accounts; a per-account provider + fetcher (3.1) does the browser work
//   /mcp           the MCP endpoint: tools.ts (usage_snapshot, usage_refresh, usage_login_status, usage_history), read-only
//
// SIGTERM / SIGINT: stop the scheduler (no new cycle, no new account) AND close every browser context, headless or the
// login window, within 1.5 s (browser/shutdownSignals.ts), then exit.
//
// Environment: PORT (default 3081), USAGE_MONITOR_HOME, USAGE_MONITOR_AUTH, USAGE_MONITOR_SCHEDULER=off (create the
// scheduler but never start its timer: nothing is fetched until /v1/refresh), MCP_BIND_HOST must stay loopback.

import { createPageMiddleware } from './standalone/page.js'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import { startHttpMcpServer, resolveBindHost } from '@usage-monitor/shared/httpMcpServer.js'
import type { RunningHttpMcpServer } from '@usage-monitor/shared/httpMcpServer.js'
import { createToolServer } from '@usage-monitor/shared/toolServer.js'
import { createAccountManager } from './accounts/accountManager.js'
import { createSwitchBrowser, createActiveCheck } from './switch/browserDriver.js'
import { cleanEnv, createSwitchManager, resolveBinary } from './switch/cliLogin.js'
import { createActiveTracker } from './accounts/activeTracker.js'
import { createSwitchOwnershipStore } from './accounts/switchOwnership.js'
import { createIdentityKeys } from './accounts/identityKeys.js'
import { DEFAULT_ACTIVE_SETTINGS, codexInUseBy } from './accounts/localIdentity.js'
import { createAccountFetcher } from './adapters/accountFetcher.js'
import { createCodexAppServer } from './adapters/codexAppServer.js'
import { createCodexUsage } from './adapters/codexUsage.js'
import { createAccountRuntime } from './adapters/accountRuntime.js'
import type { AccountRuntime } from './adapters/accountRuntime.js'
import { createInstalledChromeVersion } from '@usage-monitor/shared/browser/installedChrome.js'
import { fallbackUaFor, createChromeUa, createUaReader } from '@usage-monitor/shared/browser/chromeUa.js'
import type { ChromeUa } from '@usage-monitor/shared/browser/chromeUa.js'
import { createLogger } from '@usage-monitor/shared/browser/logger.js'
import type { Logger } from '@usage-monitor/shared/browser/logger.js'
import { installedChrome } from './browser/plainChrome.js'
import { ConfigError, loadConfig } from './config.js'
import type { MonitorConfig } from './config.js'
import { registerAdminRoutes } from './http/adminRoutes.js'
import type { LoginRuntime } from './http/adminRoutes.js'
import { backupNow, defaultBackupRoot } from '@usage-monitor/shared/browser/profileBackup.js'
import { scheduleLoginBackup } from './browser/loginBackup.js'
import { profileOpen } from './browser/profileOpen.js'
import { createAuthMiddleware } from './http/auth.js'
import { createLoginSlot } from './http/loginSlot.js'
import { assertAuthEnforced } from './http/selfCheck.js'
import type { SourceKind } from './model/snapshot.js'
import { createScheduler, systemClock } from './scheduler/scheduler.js'
import {createReplyStore, startReplyMaintenance} from './replyFiles.js'
import { createUsageTools } from './tools.js'
import type { AccountFetcher, Scheduler, SourceOutcome } from './scheduler/scheduler.js'
import { createHistory } from './store/history.js'
import { createSnapshotStore } from './store/snapshotStore.js'

export const VERSION = '0.1.0'
const ALLOWED_HOSTS = ['localhost', '127.0.0.1', 'host.docker.internal']
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1'])

export interface MonitorDeps {
  /** Test seam: isolate transcript files from real agents' replies. */
  replyStore?: import('./replyFiles.js').ReplyStore
  logger?: Logger
  ua?: ChromeUa
  /** Test seam: build an account's runtime (default: the real cold Playwright runtime). */
  runtimeFactory?: (account: { id: string; sources: SourceKind[] }) => AccountRuntime
  /** Test seam: the fail-closed check that an unauthenticated request is refused (default: assertAuthEnforced). */
  assertAuth?: (port: number) => Promise<void>
  /** Test seams for the marker's local files (default: the real filesystem and home directory). */
  identityFs?: import('./accounts/localIdentity.js').IdentityFs
  identityHome?: string
  /** Test seam: the "Switch" sign-in runner (default: the real one, which starts the claude / codex command). */
  switches?: import('./switch/cliLogin.js').SwitchManager
  /** Test seam: the installed Chrome's version (default: the macOS app's Info.plist). */
  installedChromeVersion?: () => string | null
  /** Test seam: the `codex app-server` reader (default: the real one, which starts the codex command). */
  codexServer?: import('./adapters/codexAppServer.js').CodexAppServer
}

export interface RunningMonitor {
  httpServer: RunningHttpMcpServer['httpServer']
  scheduler: Scheduler
  /** Stop the scheduler and close every browser context (headless or login window). Idempotent. */
  shutdownBrowsers(): Promise<void>
  /** shutdownBrowsers + stop listening. */
  close(): Promise<void>
}

export async function startMonitor(config: MonitorConfig & { token: string }, deps: MonitorDeps = {}): Promise<RunningMonitor> {
  const logger = deps.logger ?? createLogger('usage-monitor')
  const replyStore = deps.replyStore ?? createReplyStore(path.join(config.home, 'replies'))
  // The shared kit lets MCP_BIND_HOST override the bind address (an emergency rollback for the other servers). This
  // server holds sessions for paid accounts: it refuses to start on anything but loopback.
  const bindHost = resolveBindHost('127.0.0.1')
  if (!LOOPBACK.has(bindHost)) throw new ConfigError('usage-monitor listens on loopback only; unset MCP_BIND_HOST')
  for (const w of config.warnings) logger.warn(w)

  // A UA read that hangs (a cold start on a loaded Mac) must not hold up every account's launch: after its time limit the last
  // UA, else the default, is used, and the read is tried again a minute later.
  const ua = deps.ua ?? createChromeUa({ read: signal => createUaReader({ channel: 'chrome', executablePath: installedChrome() })(signal), fallback: fallbackUaFor(), onFallback: (reason, used) => logger.warn('Chrome UA read failed, using a stand-in', { category: reason, mode: used }) })
  const installedVersion = deps.installedChromeVersion ?? createInstalledChromeVersion() // the installed Chrome's version, read from its Info.plist (nothing is launched)
  const runtimes = new Map<string, AccountRuntime>()
  const makeRuntime = (a: { id: string; sources: SourceKind[] }): AccountRuntime =>
    deps.runtimeFactory
      ? deps.runtimeFactory(a)
      : createAccountRuntime({ accountId: a.id, sources: a.sources, profilesDir: path.join(config.home, 'profiles'), ua, installedVersion, logger: logger.child('browser') })
  for (const a of config.accounts) runtimes.set(a.id, makeRuntime(a))

  const store = createSnapshotStore({ dir: path.join(config.home, 'state') })
  const loaded = await store.load()
  // State left behind for sources that are no longer configured (a Codex source switched off, an account removed while the
  // monitor was down) is dropped now, so it cannot reappear or be saved again.
  const pruned = store.prune((accountId, source) => config.accounts.some((a) => a.id === accountId && a.sources.includes(source)))
  logger.info('state loaded', { sources: loaded - pruned, pruned })
  const history = createHistory({ dir: path.join(config.home, 'history'), historyDays: config.settings.historyDays })
  const logins = createLoginSlot()

  // Site comparison uses process-only HMAC keys; completed Codex Switches have a separate private plain account_id mapping.
  const identityKeys = createIdentityKeys()
  const activeSettings = config.settings.activeOnThisMac ?? DEFAULT_ACTIVE_SETTINGS
  const restoredActive = store.getActive()
  const ownership = createSwitchOwnershipStore({ dir: path.join(config.home, 'state'), keep: id => config.accounts.some(a => a.id === id && a.sources.includes('codex')) })
  let accountManagerRef: { entries(): Array<{ id: string; sources: string[] }> } | null = null
  const active = createActiveTracker({
    settings: activeSettings, keys: identityKeys, clock: systemClock, logger: logger.child('active'),
    accounts: () => accountManagerRef?.entries() ?? config.accounts,
    restored: restoredActive,
    ownership,
    ...(deps.identityFs ? { fs: deps.identityFs } : {}), ...(deps.identityHome ? { home: deps.identityHome } : {})
  })

  // Codex usage comes from the official CLI (`codex app-server`, W2.83): this computer's default login for the account that owns it,
  // otherwise the account's own login folder under <home>/codex-homes. Never a browser, never a copied login file.
  const codexServer = deps.codexServer ?? createCodexAppServer()
  const codexUsage = createCodexUsage({
    server: codexServer, binary: () => resolveBinary('codex'), env: (binary) => cleanEnv(binary), homesDir: path.join(config.home, 'codex-homes'),
    ownership, identityKeys, logger: logger.child('codex')
  })
  const real = createAccountFetcher({ providerFor: (id) => runtimes.get(id)?.provider, logger: logger.child('fetch'), identityKeys, codex: codexUsage })
  // Once shutdown has begun the scheduler may still be inside a cycle: it must not launch another Chrome.
  let stopping = false
  const fetcher: AccountFetcher = {
    fetch: async (accountId, sources, hints) => {
      if (stopping) return Object.fromEntries(sources.map((s) => [s, { ok: false, category: 'other' } as SourceOutcome]))
      return real.fetch(accountId, sources, hints)
    },
    abort: (accountId) => real.abort(accountId)
  }

  const scheduler = createScheduler({
    accounts: config.accounts,
    codexInUseBy: codexInUseBy(activeSettings.codexAuthFile),
    settings: config.settings,
    fetcher,
    store,
    history,
    clock: systemClock,
    logger: logger.child('scheduler'),
    loginActive: (id) => runtimes.get(id)?.provider.loginActive() ?? false,
    loginInfo: () => logins.current(),
    version: VERSION,
    chromeVersion: () => ua.peek()?.chromeVersion ?? null,
    fetchChromeVersion: installedVersion,
    active
  })

  // After a successful Log in / Switch: one backup of the login files (W2.146), in the background, once the card reads signed in and the profile is closed.
  const backupLogin = (accountId: string, source: SourceKind | undefined): void => {
    if (process.platform === 'win32') return
    const profileDir = path.join(config.home, 'profiles', accountId)
    const backupRoot = defaultBackupRoot(profileDir)
    if (backupRoot === null) return
    const log = (line: string): void => logger.warn(line)
    scheduleLoginBackup({
      busy: () => logins.current()?.accountId === accountId || runtimes.get(accountId)?.provider.loginActive() === true,
      signedIn: () => scheduler.snapshot().accounts.find((a) => a.id === accountId)?.sources.some((s) => (source === undefined || s.source === source) && s.auth === 'authenticated') === true,
      isOpen: () => profileOpen(profileDir),
      backup: () => backupNow({ profileDir, backupRoot, label: 'login', log }),
      log
    })
  }

  // Live account changes (add, rename, Codex on/off): serialised, refused while a login window is open.
  const accountManager = createAccountManager({
    file: path.join(config.home, 'accounts.json'),
    profilesDir: path.join(config.home, 'profiles'),
    accounts: config.accounts,
    settings: config.settings,
    scheduler,
    runtimes,
    createRuntime: makeRuntime,
    loginOpen: () => logins.current() !== null || [...runtimes.values()].some((r) => r.provider.loginActive()),
    loginOpenFor: (id) => logins.current()?.accountId === id || runtimes.get(id)?.provider.loginActive() === true,
    logger: logger.child('accounts')
  })

  accountManagerRef = accountManager
  // "Switch": the CLI's own sign-in, run on this computer (one at a time; ended with the monitor).
  const switches = deps.switches ?? createSwitchManager({
    logger: logger.child('switch'),
    // v2: the browser step runs in the account's own profile through its provider lease; afterwards the Mac's login is checked
    browser: createSwitchBrowser({ providerFor: (id) => runtimes.get(id)?.provider, logger: logger.child('switch') }),
    verifyActive: createActiveCheck(active),
    onDone: async (service, accountId, stillCurrent) => { await active.recordSwitch(accountId, service, stillCurrent); backupLogin(accountId, service) },
    onNeedsYou: async () => {},
    // Codex "sign in for usage": the account's own login folder, this computer's ~/.codex untouched; the card is refreshed once it is known
    codexHomeFor: codexUsage.homeOf,
    verifyUsageLogin: async (accountId) => {
      const result = await codexUsage.verifyOwnLogin(accountId)
      if (result === 'ok') void scheduler.refresh(accountId, 'codex').catch(() => undefined)
      return result
    }
  })

  const server = await startHttpMcpServer({
    port: config.port,
    host: '127.0.0.1',
    allowedHosts: ALLOWED_HOSTS,
    middleware: [createPageMiddleware(config.token), createAuthMiddleware(config.token, logger.child('http'))],
    createServer: () => createToolServer({ name: 'usage-monitor', version: VERSION, tools: createUsageTools({ scheduler, history, writeReply: replyStore.write }) }),
    setupRoutes: (app) =>
      registerAdminRoutes(app, {
        accountIds: () => accountManager.list().map((a) => a.id),
        accounts: accountManager,
        switches,
        scheduler,
        logins,
        runtimeFor: (id): LoginRuntime | undefined => runtimes.get(id),
        afterLogin: backupLogin,
        logger: logger.child('admin')
      })
  })

  // Fail closed: never run (or start the scheduler) unless an unauthenticated request is really refused.
  try {
    await (deps.assertAuth ?? assertAuthEnforced)((server.httpServer.address() as AddressInfo).port)
  } catch (e) {
    await server.close().catch(() => undefined)
    throw e
  }

  const stopReplyMaintenance = await startReplyMaintenance(replyStore, () => logger.warn('reply transcript cleanup failed'))
  active.start()
  if (config.schedulerEnabled) scheduler.start()
  else logger.warn('scheduler disabled (USAGE_MONITOR_SCHEDULER=off): nothing is fetched until /v1/refresh')
  logger.info('listening', { host: '127.0.0.1', port: config.port, accounts: config.accounts.length })

  let shutdown: Promise<void> | null = null
  const shutdownBrowsers = (): Promise<void> => {
    shutdown ??= (async () => {
      stopping = true
      stopReplyMaintenance()
      active.stop()
      // Order (3.1 review, "For 3.2" #2): scheduler stop() FIRST, so no cycle can start another account, then
      // shutdown() of every provider (graceful, never a kill). stop() clears the timer synchronously but then waits for
      // a running cycle, which the provider shutdown ends; so both are awaited together, after both have been started.
      const stopped = scheduler.stop()
      await switches.shutdown() // a sign-in command still running is ended with the monitor
      await codexServer.shutdown().catch(() => undefined) // a Codex usage read still running is ended too
      // An open login window is CANCELLED before its context is closed (3.2 review P3 #1). Closing the context alone
      // reads as "the user closed the window", i.e. 'reached', and the provider would go on to verify headless and could
      // report the account signed in. A cancelled window ends 'failed': no verify, the sources stay login-required.
      // cancelLogin() only acts on the account whose window is open; it is a no-op (false) for every other account.
      for (const r of runtimes.values()) {
        try {
          r.edge.cancelLogin()
        } catch {
          /* shutting down: keep going */
        }
      }
      const closed = [...runtimes.values()].map((r) => r.provider.shutdown({ final: true }))
      await Promise.allSettled([stopped, ...closed])
    })()
    return shutdown
  }

  return {
    httpServer: server.httpServer,
    scheduler,
    shutdownBrowsers,
    close: async () => {
      await shutdownBrowsers()
      await server.close()
    }
  }
}
