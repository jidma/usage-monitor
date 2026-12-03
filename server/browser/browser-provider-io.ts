// Headless Playwright data access and a separate, process-only plain Chrome manual window.
import { execFile } from 'node:child_process'
import { readlink } from 'node:fs/promises'
import path from 'node:path'
import type { BrowserContext, Page } from 'playwright-core'
import { launchPersistentChromium } from '@usage-monitor/shared/browser/browser-launch.js'
import type { ChromiumLaunchOptions } from '@usage-monitor/shared/browser/browser-launch.js'
import { minimalLaunchOptions, OWN_SIGNALS } from '@usage-monitor/shared/browser/launchConfig.js'
import { type JsonValue, type LoginOutcome, type TargetAdapter } from '@usage-monitor/shared/browser/browser-target.js'
import { type BrowserEdge } from './browser-provider.js'
import { OperationTimeoutError } from '@usage-monitor/shared/browser/browser-lease.js'
import { startDeadline } from '@usage-monitor/shared/browser/clock.js'
import type { ChromeUa } from '@usage-monitor/shared/browser/chromeUa.js'
import { runLoginWindow } from './login-window.js'
import { AbortedError, TimeLimitError, settleWithin, withTimeLimit } from './timeLimit.js'
import { installedChrome, launchPlainChrome } from './plainChrome.js'
import type { PlainWindow } from './plainChrome.js'
import { SwitchBrowserError } from '../switch/browserError.js'
import type { LoginSignals } from './login-window.js'
import { type Logger } from '@usage-monitor/shared/browser/logger.js'

/** Default per-op deadline: one site batch (navigation + evaluate), architecture §8. */
export const DEFAULT_OPERATION_TIMEOUT_MS = 20_000

/** A Chrome start (headless or visible) may take this long, a loaded Mac included; then it is given up and a late arrival is closed. */
export const DEFAULT_LAUNCH_TIMEOUT_MS = 60_000

/** Closing the context, or a leased page, or opening one: a graceful close takes well under a second; this is only the stuck case. */
export const DEFAULT_CLOSE_TIMEOUT_MS = 10_000

/** Minimal Chrome, preserving the existing mock-keychain cookie encryption and headless cache cap. PURE. */
export function headlessLaunchOptions(profileDir: string, userAgent: string): ChromiumLaunchOptions {
  return { profileDir, headless: true, executablePath: installedChrome(), ...minimalLaunchOptions({ profileDir, mode: 'headless', sync: false, extensions: false, noSandbox: true, extraArgs: ['--disk-cache-size=10485760'] }), userAgent, ...OWN_SIGNALS }
}

/** A launch error that a fresh UA / re-resolution may fix (Chrome updated under us). Message is inspected, never logged. */
export function looksLikeVersionMismatch(e: unknown): boolean {
  return e instanceof Error && /version|mismatch|protocol error|unsupported/i.test(e.message)
}

/**
 * Is the profile free? Chrome's SingletonLock is a symlink to "<host>-<pid>"; it can outlive its Chrome (a stale lock,
 * which Chrome itself ignores), so the profile counts as busy only while that pid is alive. PURE apart from the
 * injected readers.
 */
export async function profileLockFree(
  profileDir: string,
  deps: { readLink?: (p: string) => Promise<string>; alive?: (pid: number) => boolean } = {}
): Promise<boolean> {
  const readLink = deps.readLink ?? ((p: string) => readlink(p))
  const alive = deps.alive ?? ((pid: number) => {
    try {
      process.kill(pid, 0)
      return true
    } catch (e) {
      return (e as NodeJS.ErrnoException).code === 'EPERM'
    }
  })
  let target: string
  try {
    target = await readLink(path.join(profileDir, 'SingletonLock'))
  } catch {
    return true // no lock
  }
  const pid = Number(/-(\d+)$/.exec(target)?.[1])
  return !(Number.isInteger(pid) && pid > 0 && alive(pid))
}

/** Is any process still running with this profile as its --user-data-dir? (A Chrome that is still exiting.) */
export async function chromeRunningOn(profileDir: string, run: (pattern: string) => Promise<boolean> = pgrep): Promise<boolean> {
  const escaped = profileDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return run(`--user-data-dir=${escaped}( |$)`)
}

function pgrep(pattern: string): Promise<boolean> {
  return new Promise((resolve) => {
    // 5 s: a pgrep that cannot answer (a machine under heavy load) counts as "nothing running" instead of holding every launch
    execFile('pgrep', ['-f', pattern], { timeout: 5000 }, (error) => resolve(!error))
  })
}

export interface BrowserEdgeOptions {
  /** The persistent profile dir (workspace/usage-monitor/profiles/<id>, 0700, sensitive at rest). */
  profileDir: string
  ua: ChromeUa
  /** Per-op deadline for runTargetOp / verifyLogin (default 20 s). On timeout the leased page is torn down. */
  operationTimeoutMs?: number
  /** Injectable for tests; default launchPersistentChromium. */
  launchContext?: (opts: ChromiumLaunchOptions) => Promise<BrowserContext>
  /** Injectable for tests: is the profile free (no SingletonLock)? Default: the lock symlink is absent. */
  profileFree?: () => Promise<boolean>
  /** Injectable pause for the lock wait (tests). */
  sleep?: (ms: number) => Promise<void>
  /** How long a Chrome start may take (default 60 s). */
  launchTimeoutMs?: number
  /** How long closing the context, or leasing / closing a page, may take (default 10 s). */
  closeTimeoutMs?: number
  logger?: Logger
  launchPlain?: typeof launchPlainChrome
  /** Called right before every Chrome start of this profile (headless fetch and plain Log in / Switch window): the login-file backup (W2.139). Must never throw. */
  beforeLaunch?: () => Promise<void>
}

export interface UsageBrowserEdge extends BrowserEdge {
  /** Done pressed in the panel: end the open login window as 'reached'. False if no window is open. */
  finishLogin(): boolean
  /** Cancel pressed in the panel: end the open login window as 'failed'. False if no window is open. */
  cancelLogin(): boolean
  /** Is a context open (any mode)? */
  isOpen(): boolean
}

/**
 * The strict background auth check for one target on a leased page: its strict `verify` op when it has one (true only on a definite
 * positive; anything else is false), else its `probe`. Exported so the test edge uses the very same rule.
 */
export async function verifyWith(adapter: TargetAdapter, page: Page): Promise<boolean> {
  const verify = adapter.ops?.verify
  if (verify) return (await verify(page, null)) === true
  return (await adapter.probe(page)) === true
}

export function createBrowserEdge(opts: BrowserEdgeOptions): UsageBrowserEdge {
  const launchContext = opts.launchContext ?? launchPersistentChromium
  let context: BrowserContext | null = null
  let plainWindow: PlainWindow | null = null
  let pendingPlain: Promise<PlainWindow> | null = null
  let plainAbort: AbortController | null = null
  const closingWindows = new Set<PlainWindow>()
  // Bumped on every (re)launch; a leased page captures its generation and won't be closed across a relaunch.
  let generation = 0
  // The default about:blank page(s) a persistent context opens with. Closing the LAST page of a persistent context can
  // tear the whole context down (project B3-008 P3), so withPage drops them only AFTER it has leased a real page.
  let pendingInitialPages: Page[] = []
  let loginSignals: LoginSignals | null = null
  // Bumped by every close(). A launch that was still starting when a close() arrived (SIGTERM mid-launch) finds the
  // number changed, closes the context it just got and fails, instead of leaving a Chrome nobody will close.
  let closeCount = 0

  const launchTimeoutMs = Math.max(1, opts.launchTimeoutMs ?? DEFAULT_LAUNCH_TIMEOUT_MS)
  const closeTimeoutMs = Math.max(1, opts.closeTimeoutMs ?? DEFAULT_CLOSE_TIMEOUT_MS)

  async function close(): Promise<void> {
    closeCount++
    const c = context
    plainAbort?.abort()
    const pending = pendingPlain
    const plain = plainWindow
    plainWindow = null
    context = null
    const closePlain = async (window: PlainWindow): Promise<void> => {
      closingWindows.add(window)
      try { await window.close(); await window.closed } finally { closingWindows.delete(window) }
    }
    if (plain) await closePlain(plain)
    if (pending) {
      const late = await pending.catch(() => null)
      if (late) await closePlain(late)
    }
    pendingInitialPages = []
    // graceful; idempotent (a second call finds no context). A close that does not answer is given up on: the next launch waits for
    // the profile to be free anyway, and nothing waits on a stuck Chrome for ever.
    if (c && !(await settleWithin(c.close(), closeTimeoutMs))) opts.logger?.warn('browser close timed out', { category: 'timeout' })
  }

  /** `launchContext` with a time limit. A context that arrives after the limit (or after an abort) is closed, not leaked. */
  async function launchBounded(launchOptions: ChromiumLaunchOptions, signal?: AbortSignal): Promise<BrowserContext> {
    try {
      return await withTimeLimit(launchContext(launchOptions), launchTimeoutMs, signal, (late) => void late.close().catch(() => undefined))
    } catch (e) {
      if (e instanceof TimeLimitError) opts.logger?.warn('browser launch timed out', { category: 'timeout' })
      throw e
    }
  }

  const profileFree = opts.profileFree ?? (async () => (await profileLockFree(opts.profileDir)) && !(await chromeRunningOn(opts.profileDir)))
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))

  /** Wait until the previous Chrome on this profile has fully exited (its SingletonLock is gone), at most 5 s. */
  async function waitForProfile(): Promise<void> {
    for (let i = 0; i < 50; i++) {
      if (await profileFree()) return
      await sleep(100)
    }
    opts.logger?.warn('profile lock still held after 5 s; launching anyway', { category: 'other' })
  }

  async function launch(mode: 'headless', signal?: AbortSignal): Promise<void> {
    if (mode !== 'headless') throw new Error('visible Playwright is not supported')
    if (signal?.aborted) throw new AbortedError() // an aborted switch never starts a Chrome
    if (context) await close() // one context per profile — close before relaunching
    const closedBefore = closeCount // taken AFTER our own close above: only a LATER close() cancels this launch
    await waitForProfile()
    const cancelled = async (ctx: BrowserContext): Promise<void> => {
      if (closeCount === closedBefore && !signal?.aborted) return
      await settleWithin(ctx.close(), closeTimeoutMs)
      throw signal?.aborted ? new AbortedError() : new Error('browser closed during launch')
    }
    if (signal?.aborted) throw new AbortedError() // aborted while the previous Chrome was still closing / exiting
    await opts.beforeLaunch?.().catch(() => undefined) // never blocks a launch
    const build = async () => headlessLaunchOptions(opts.profileDir, (await opts.ua.get()).userAgent)
    try {
      const launched = await launchBounded(await build(), signal)
      await cancelled(launched)
      context = launched
    } catch (e) {
      if (closeCount !== closedBefore || signal?.aborted) throw e
      if (mode !== 'headless' || !looksLikeVersionMismatch(e)) {
        opts.logger?.warn('browser launch failed', { mode, errorName: e instanceof Error ? e.name : 'unknown' })
        throw e
      }
      opts.logger?.warn('browser launch failed, re-resolving the Chrome UA once', { mode, errorName: e instanceof Error ? e.name : 'unknown' })
      opts.ua.invalidate()
      const relaunched = await launchBounded(await build(), signal)
      await cancelled(relaunched)
      context = relaunched
    }
    pendingInitialPages = context.pages()
    generation++
    opts.logger?.info('browser context launched', { mode })
  }

  // Lease a page in the single context, run `fn`, ALWAYS close the page (mediation: the Page never escapes).
  async function withPage<T>(fn: (page: Page) => Promise<T>): Promise<T> {
    if (!context) throw new Error('browser context is not open')
    const gen = generation
    const page = await withTimeLimit(context.newPage(), closeTimeoutMs, undefined, (late) => void late.close().catch(() => undefined))
    for (const blank of pendingInitialPages.splice(0)) await settleWithin(blank.close(), closeTimeoutMs)
    try {
      return await fn(page)
    } finally {
      if (generation === gen) await settleWithin(page.close(), closeTimeoutMs)
    }
  }

  /** Race `work` against the per-op deadline; on timeout the page is closed, which also ends the hung work. */
  async function bounded<T>(page: Page, work: Promise<T>, onTimeout: () => T | never): Promise<T> {
    const deadlineMs = Math.max(1, opts.operationTimeoutMs ?? DEFAULT_OPERATION_TIMEOUT_MS)
    const deadline = startDeadline(deadlineMs)
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeoutP = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), deadline.remainingMs())
    })
    work.catch(() => {}) // a late rejection (page closed under a hung op) must not go unhandled
    try {
      const r = await Promise.race([work, timeoutP])
      if (r === 'timeout') {
        await settleWithin(page.close(), closeTimeoutMs)
        return onTimeout()
      }
      return r as T
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  async function runProbe(adapter: TargetAdapter): Promise<boolean> {
    return withPage((page) => bounded(page, adapter.probe(page), () => true)) // a probe that hangs is ambiguous
  }

  // Strict HEADLESS diagnostic verification. NEVER throws: any failure (including a lease failure before the callback)
  // resolves false, so the provider never drives login-success without a real verify.
  async function verifyLogin(adapter: TargetAdapter): Promise<boolean> {
    try {
      return await withPage((page) => bounded(page, verifyWith(adapter, page).catch(() => false), () => false))
    } catch (e) {
      opts.logger?.warn('browser verifyLogin failed to lease a page — reporting not verified', { errorName: e instanceof Error ? e.name : 'unknown' })
      return false
    }
  }

  async function runTargetOp(adapter: TargetAdapter, _key: string, opName: string, args: JsonValue): Promise<JsonValue> {
    const op = adapter.ops?.[opName]
    if (!op) throw new Error(`unknown op '${opName}' for target '${adapter.id}'`)
    const deadlineMs = Math.max(1, opts.operationTimeoutMs ?? DEFAULT_OPERATION_TIMEOUT_MS)
    return withPage((page) => bounded(page, op(page, args), () => {
      throw new OperationTimeoutError(deadlineMs)
    }))
  }

  async function showLoginWindow(adapters: readonly TargetAdapter[], deadlineMs: number): Promise<LoginOutcome> {
    if (adapters.length !== 1) throw new Error('choose one login service')
    try {
      return await runLoginWindow((signal) => openSessionWindow(adapters[0].loginUrl, signal), deadlineMs, (s) => { loginSignals = s })
    } finally {
      try { await close() } finally { await waitForSessionExit() }
    }
  }

  /** Switch never attaches to Chrome: the only observation is the owned process exiting. */
  async function openSessionWindow(url: string, signal?: AbortSignal): Promise<PlainWindow> {
    if (signal?.aborted) throw new AbortedError()
    await close()
    const before = closeCount
    await waitForProfile()
    if (!(await profileFree())) throw new SwitchBrowserError('busy', 'profile is still busy')
    if (signal?.aborted || before !== closeCount) throw new AbortedError()
    const controller = new AbortController()
    plainAbort = controller
    const abort = (): void => controller.abort()
    signal?.addEventListener('abort', abort, { once: true })
    if (signal?.aborted) controller.abort()
    await opts.beforeLaunch?.().catch(() => undefined) // never blocks a launch
    const opening = (opts.launchPlain ?? launchPlainChrome)(opts.profileDir, url, controller.signal)
    pendingPlain = opening
    let window: PlainWindow
    try { window = await opening } catch (e) {
      if (e instanceof AbortedError) throw e
      throw new SwitchBrowserError('unavailable', 'Chrome could not start')
    } finally {
      if (pendingPlain === opening) pendingPlain = null
      signal?.removeEventListener('abort', abort)
    }
    plainWindow = window // retain ownership even if cancellation won the spawn race
    if (signal?.aborted || before !== closeCount) {
      await close()
      throw new AbortedError()
    }
    void window.closed.finally(() => { if (plainWindow === window) plainWindow = null }).catch(() => undefined)
    return window
  }

  async function waitForSessionExit(): Promise<void> {
    await pendingPlain?.catch(() => undefined)
    await Promise.all([...closingWindows].map((window) => window.closed))
    await plainWindow?.closed
  }

  return {
    launch,
    close,
    openSessionWindow,
    waitForSessionExit,
    runProbe,
    verifyLogin,
    runTargetOp,
    showLoginWindow,
    finishLogin: () => {
      if (!loginSignals) return false
      loginSignals.finish()
      return true
    },
    cancelLogin: () => {
      if (!loginSignals) return false
      loginSignals.cancel()
      return true
    },
    isOpen: () => context !== null || plainWindow !== null
  }
}
