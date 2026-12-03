// The installed Chrome's user agent, corrected for headless use (architecture §9). Resolved once at start and then
// every 24 h (Chrome auto-updates; a UA that disagrees with the real binary is a fingerprint signal), by a throw-away
// non-persistent headless launch that reads `navigator.userAgent` on a blank page and closes. The edge calls
// `invalidate()` and re-resolves once when a launch fails with a version-mismatch error.

import { browserChoice, launchTarget } from './launchConfig.js'
import type { BrowserChoice } from './launchConfig.js'

/** Playwright's headless UA contains "HeadlessChrome"; the real UA does not. */
export function fixUserAgent(userAgent: string): string {
  return userAgent.replace('HeadlessChrome', 'Chrome')
}

/** The ONLY expression the UA reader evaluates (blank page; no site is visited). */
export const UA_EXPRESSION = 'navigator.userAgent'

/** "Mozilla/5.0 ... Chrome/141.0.7390.54 Safari/537.36" -> "141.0" (major.minor only). */
export function chromeVersionOf(userAgent: string): string | null {
  const m = /(?:Headless)?Chrome\/(\d+)\.(\d+)/.exec(userAgent)
  return m ? `${m[1]}.${m[2]}` : null
}

export interface UaInfo {
  userAgent: string
  chromeVersion: string | null
}

/** Reads the UA. It gets a signal that is aborted when the read times out: the reader must then stop and free its browser. */
export type UaReader = (signal?: AbortSignal) => Promise<string>

export interface ChromeUa {
  /** The cached UA, resolving it first if absent or older than the TTL. Concurrent callers share one resolution. */
  get(): Promise<UaInfo>
  /** Forget the cache (the next get() resolves again). */
  invalidate(): void
  /** The cached value without resolving (null if none). */
  peek(): UaInfo | null
}

export const UA_TTL_MS = 24 * 3600 * 1000

/** How long one read may take. A read that hangs (a loaded machine right after a restart) must not hold up every launch. */
export const UA_READ_TIMEOUT_MS = 30_000

/** After a read failed or timed out and a stand-in UA was handed out, the next read is tried after this long (not on every launch). */
export const UA_RETRY_MS = 60_000

/** Chrome reports only its major version ("Chrome/155.0.0.0"), so a stand-in for the installed major is a normal-looking UA. */
export const DEFAULT_FALLBACK_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/155.0.0.0 Safari/537.36'

/** The stand-in UA (used only when the real one cannot be read) with the platform of this machine. */
export function fallbackUaFor(platform: NodeJS.Platform = process.platform): string {
  const system = platform === 'win32' ? 'Windows NT 10.0; Win64; x64' : platform === 'darwin' ? null : 'X11; Linux x86_64'
  return system === null ? DEFAULT_FALLBACK_UA : DEFAULT_FALLBACK_UA.replace('Macintosh; Intel Mac OS X 10_15_7', system)
}

export class UaReadTimeoutError extends Error {
  constructor(readonly timeoutMs: number) {
    super(`the Chrome UA read exceeded ${timeoutMs}ms`)
    this.name = 'UaReadTimeoutError'
  }
}

export interface ChromeUaDeps {
  read: UaReader
  now?: () => number
  ttlMs?: number
  /** Time limit of one read (default 30 s). */
  timeoutMs?: number
  /**
   * When a read times out or fails: the last UA that was read is kept, else this one is used (nothing is thrown). Without it a
   * failed read with no earlier UA rejects, as before.
   */
  fallback?: string
  /** Wait before reading again after a stand-in was used (default 60 s). */
  retryMs?: number
  /** Told when a stand-in is used (for a log line): 'timeout' or 'error', and which stand-in. Never throws into the caller. */
  onFallback?: (reason: 'timeout' | 'error', used: 'last-known' | 'default') => void
}

export function createChromeUa(deps: ChromeUaDeps): ChromeUa {
  const now = deps.now ?? (() => performance.now())
  const ttl = deps.ttlMs ?? UA_TTL_MS
  const timeoutMs = deps.timeoutMs ?? UA_READ_TIMEOUT_MS
  const retryMs = deps.retryMs ?? UA_RETRY_MS
  // `provisional` = a stand-in (the last known UA or the default), tried again after retryMs instead of ttl.
  let cached: (UaInfo & { at: number; provisional: boolean }) | null = null
  let lastRead: UaInfo | null = null // the last UA a real read returned; invalidate() does not clear it
  let pending: Promise<UaInfo> | null = null
  const infoOf = (userAgent: string): UaInfo => ({ userAgent, chromeVersion: chromeVersionOf(userAgent) })

  async function readBounded(): Promise<string> {
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    const timedOut = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort()
        reject(new UaReadTimeoutError(timeoutMs))
      }, timeoutMs)
    })
    const work = deps.read(controller.signal)
    work.catch(() => undefined) // a read that fails after the timeout must not be an unhandled rejection
    try {
      return await Promise.race([work, timedOut])
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  async function resolveUa(): Promise<UaInfo> {
    try {
      const info = infoOf(fixUserAgent(String(await readBounded())))
      lastRead = info
      cached = { ...info, at: now(), provisional: false }
      return info
    } catch (e) {
      const stand = lastRead ?? (deps.fallback !== undefined ? infoOf(fixUserAgent(deps.fallback)) : null)
      if (stand === null) throw e
      cached = { ...stand, at: now(), provisional: true }
      try {
        deps.onFallback?.(e instanceof UaReadTimeoutError ? 'timeout' : 'error', lastRead ? 'last-known' : 'default')
      } catch {
        /* a listener must not break the launch */
      }
      return stand
    }
  }

  return {
    get() {
      if (cached && now() - cached.at < (cached.provisional ? retryMs : ttl)) return Promise.resolve({ userAgent: cached.userAgent, chromeVersion: cached.chromeVersion })
      if (!pending) {
        pending = resolveUa().finally(() => {
          pending = null
        })
      }
      return pending
    },
    invalidate() {
      cached = null
    },
    peek: () => (cached ? { userAgent: cached.userAgent, chromeVersion: cached.chromeVersion } : null)
  }
}

/** The real reader: a throw-away headless browser (default: the installed Google Chrome) on a blank page. Lazy import (see browser-launch.ts). */
export const createUaReader = (choice: BrowserChoice = browserChoice()): UaReader => async (signal) => {
  const { chromium } = await import('playwright-core')
  const browser = await chromium.launch({ ...launchTarget(choice), headless: true, timeout: UA_READ_TIMEOUT_MS, handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false })
  const stop = (): void => void browser.close().catch(() => undefined)
  // The read was given up on while Chrome was still starting: nobody waits for it any more, so close it at once.
  if (signal?.aborted) {
    stop()
    throw new UaReadTimeoutError(UA_READ_TIMEOUT_MS)
  }
  signal?.addEventListener('abort', stop, { once: true })
  try {
    const page = await browser.newPage()
    return String(await page.evaluate(UA_EXPRESSION))
  } finally {
    signal?.removeEventListener('abort', stop)
    await browser.close().catch(() => undefined)
  }
}

export const realUaReader: UaReader = createUaReader()
