// Plain Chrome process edge for a user-operated sign-in. No Playwright, debugging transport or page access.
import { spawn as nodeSpawn, execFile }  from 'node:child_process'
import type { ChildProcess, SpawnOptions } from 'node:child_process'
import { accessSync, constants } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { cookieStoreArgs } from '@usage-monitor/shared/browser/launchConfig.js'
import { assertOwnProfileDir } from '@usage-monitor/shared/browser/launchGuard.js'
import { AbortedError } from './timeLimit.js'

export interface PlainWindow {
  /** Resolves only after the owned Chrome process exits. */
  closed: Promise<void>
  /** End only this owned Chrome, gently (see GRACEFUL_CLOSE_MS), and wait for its exit. Idempotent. */
  close(): Promise<void>
}

export function plainChromeArgs(profileDir: string, url: string): string[] {
  const args = [
    `--user-data-dir=${profileDir}`, ...cookieStoreArgs(),
    '--no-first-run', '--no-default-browser-check', '--disable-search-engine-choice-screen',
    '--disable-sync', '--disable-extensions', '--new-window', url
  ]
  assertOwnProfileDir({ profileDir, args, ignoreAllDefaultArgs: true })
  return args
}

export function installedChrome(platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): string {
  if (env.USAGE_MONITOR_CHROME_BIN) {
    accessSync(env.USAGE_MONITOR_CHROME_BIN, constants.X_OK)
    return env.USAGE_MONITOR_CHROME_BIN
  }
  const candidates = platform === 'darwin'
    ? ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', path.join(os.homedir(), 'Applications/Google Chrome.app/Contents/MacOS/Google Chrome')]
    : platform === 'win32'
      ? [env.PROGRAMFILES, env['PROGRAMFILES(X86)'], env.LOCALAPPDATA].filter((p): p is string => !!p).map((p) => path.win32.join(p, 'Google/Chrome/Application/chrome.exe'))
      : ['/opt/google/chrome/chrome', '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium']
  for (const candidate of candidates) {
    try { accessSync(candidate, constants.X_OK); return candidate } catch { /* next installed location */ }
  }
  throw new Error('installed Chrome was not found')
}

/**
 * How a plain Chrome is closed (W2.86), for every window the monitor opens (Switch and Log in), in this one place:
 *  1. SIGINT to Chrome's MAIN process only. Chrome then shuts down by itself: it closes its windows, asks its helpers to finish and
 *     writes the profile (the network service flushes the cookies the sign-in just renewed). Measured on Chrome 156 / macOS (a
 *     cookie set by a local page, the window closed 0.3-1.5 s later, the profile relaunched): SIGINT and SIGHUP to the main pid keep the
 *     cookie (8 of 8); SIGTERM to the main pid or to the whole group loses it (every time): SIGTERM is a fast exit that skips the
 *     cookie flush (the old path: renewed claude.ai cookies lost, the card reads "expired"). So the first signal is SIGINT.
 *  2. Wait up to GRACEFUL_CLOSE_MS for the main process to exit.
 *  3. Only then the fallback: SIGTERM to the whole process group, and SIGKILL to it after GROUP_KILL_MS.
 * The window is `closed` (and the account's lease may be released) only when the main process has really exited.
 */
export const GRACEFUL_SIGNAL: NodeJS.Signals = 'SIGINT'
export const GRACEFUL_CLOSE_MS = 15_000
export const GROUP_KILL_MS = 3_000

export type KillScope = 'main' | 'group'

export interface PlainChromeDeps {
  executable?: string
  spawn?: (command: string, args: readonly string[], options: SpawnOptions) => ChildProcess
  kill?: (child: ChildProcess, signal: NodeJS.Signals, scope: KillScope) => void
  /** How long the main process may take to exit by itself after SIGTERM (default GRACEFUL_CLOSE_MS). */
  killGraceMs?: number
  /** After the group SIGTERM, how long before the group SIGKILL (default GROUP_KILL_MS). */
  groupKillMs?: number
}

export async function launchPlainChrome(profileDir: string, url: string, signal?: AbortSignal, deps: PlainChromeDeps = {}): Promise<PlainWindow> {
  const args = plainChromeArgs(profileDir, url)
  if (signal?.aborted) throw new AbortedError()
  // URL is already vendor-validated by the Switch manager. argv, stderr and browser output are never logged.
  const child = (deps.spawn ?? nodeSpawn)(deps.executable ?? installedChrome(), args, { detached: true, stdio: 'ignore' })
  let exited = false
  let spawned = false
  let closing: Promise<void> | undefined
  let exit!: () => void
  const closed = new Promise<void>((resolve) => { exit = resolve })
  const onExit = (): void => {
    exited = true
    signal?.removeEventListener('abort', onAbort)
    exit()
  }
  child.once('exit', onExit)
  // An error after spawn (for example a failed signal) is NOT proof of process exit.
  child.on('error', () => { if (!spawned) onExit() })
  child.once('spawn', () => { spawned = true })
  const kill = (kind: NodeJS.Signals, scope: KillScope): void => {
    if (exited) return
    try {
      if (deps.kill) deps.kill(child, kind, scope)
      else if (process.platform === 'win32' && child.pid) {
        if (kind === GRACEFUL_SIGNAL) execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `(Get-Process -Id ${child.pid} -ErrorAction SilentlyContinue).CloseMainWindow() | Out-Null`], { windowsHide: true }, () => {})
        else execFile('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }, () => {})
      }
      else if (scope === 'group' && process.platform !== 'win32' && child.pid) process.kill(-child.pid, kind)
      else child.kill(kind) // the main process only
    } catch { /* exit may already be pending; do not signal unrelated processes */ }
  }
  const window: PlainWindow = {
    closed,
    close() {
      closing ??= (async () => {
        kill(GRACEFUL_SIGNAL, 'main')
        let killTimer: ReturnType<typeof setTimeout> | undefined
        const graceTimer = setTimeout(() => {
          kill('SIGTERM', 'group') // fallback: Chrome did not exit by itself
          killTimer = setTimeout(() => kill('SIGKILL', 'group'), deps.groupKillMs ?? GROUP_KILL_MS)
        }, deps.killGraceMs ?? GRACEFUL_CLOSE_MS)
        try { await closed } finally { clearTimeout(graceTimer); clearTimeout(killTimer) }
      })()
      return closing
    }
  }
  const onAbort = (): void => { void window.close() }
  signal?.addEventListener('abort', onAbort, { once: true })
  try {
    await new Promise<void>((resolve, reject) => {
      child.once('spawn', resolve)
      child.once('error', () => reject(new Error('Chrome could not start')))
    })
    if (signal?.aborted) { await window.close(); throw new AbortedError() }
    return window
  } catch (e) {
    signal?.removeEventListener('abort', onAbort)
    throw e
  }
}
