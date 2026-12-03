// "Switch" (W2.20): run the CLI's OWN sign-in on this computer, so the owner can sign Claude Code or Codex in to another account from a
// button on the Account usage page. It is what the VS Code extensions' "Switch account" does, minus the editor:
//
//   Claude:  `claude auth login --claudeai`   prints "If the browser didn't open, visit: <URL>" and "Paste code here if prompted >",
//            then reads `<code>#<state>` lines from stdin (the code the claude.ai page shows after the approval). It also opens the
//            browser itself; we start it with BROWSER pointing at a no-op, and the existing browser driver opens the account’s
//            Chrome. The panel also offers a sanitized link to copy into another browser.
//   Codex:   `codex login`                    prints "If your browser did not open, navigate to this URL to authenticate: <URL>" and
//            finishes by itself when the browser returns to its local callback (the same Mac).
//            `codex login --device-auth`       prints a link and a one-time device code to type on that page (for a browser on
//            another machine); nothing is typed back into the CLI.
//
// The CLI writes the login itself (its own keychain item / auth file). This module NEVER reads, writes or names any login or token
// file, runs no keychain command and never touches the monitor's Chrome profiles: it starts one child process, reads what it
// prints, and offers the link, the device code and the state. Rules:
//   - ONE switch at a time; 10 minutes at most; Cancel (and the monitor's shutdown) ends the child's whole process group;
//   - a clean environment (HOME, USER, PATH and a few locale variables, nothing else), no TTY (the stdin is a pipe);
//   - the link must be https on a known host of the two vendors, otherwise the switch fails ("unexpected link"): the panel never
//     offers an arbitrary address;
//   - what the CLI prints is never logged and never shown raw: the panel gets the link, the device code and fixed phrases; the
//     one free text it may get (a failure line) goes through `redact` first;
//   - "usage-only" sign-in (W2.83, Codex): the same command with CODEX_HOME set to the ACCOUNT'S OWN folder, so the Mac's own `~/.codex`
//     login (and the "In use" account) is never touched; afterwards the monitor checks which Codex account the folder holds;
//   - a failed localhost callback can be completed on this computer only at this running login’s captured port/path/state;
//   - a pasted code is checked (characters, length, `<code>#<state>` for Claude) and written to the stdin; it is never logged.

import { spawnVendor, stopVendor } from '../standalone/vendorProcess.js'
import { spawn as nodeSpawn } from 'node:child_process'
import type { ChildProcessWithoutNullStreams, SpawnOptionsWithoutStdio } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { accessSync, constants, mkdirSync, readdirSync, realpathSync, statSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { Logger } from '@usage-monitor/shared/browser/logger.js'
import { SECRET_SHAPE, UUID, looksLikeId } from '../adapters/sanitize.js'
import { localCallback, callbackPath, completeLocalCallback } from './localCallback.js'
import { SwitchBrowserError } from './browserError.js'

export type SwitchService = 'claude' | 'codex'
export type SwitchState =
  | 'starting'
  /** Opening plain Chrome or checking the completed CLI sign-in. */
  | 'switching'
  /** The user signs in manually in this account’s plain Chrome window. */
  | 'needs-you'
  /** The fallback when the browser step could not run. The link and Claude code field are available in either flow. */
  | 'waiting-for-browser'
  | 'waiting-for-code'
  | 'done'
  | 'error'
  | 'cancelled'

export interface SwitchView {
  switchId: string
  service: SwitchService
  accountId: string
  state: SwitchState
  /** The sanitized sign-in link, available while the CLI runs, including when Chrome opens automatically. */
  url: string | null
  /** Codex `--device-auth` only: the one-time code to type on that page. */
  deviceCode: string | null
  /** The CLI asks for a pasted code (Claude); available with plain Chrome too. */
  acceptsCode: boolean
  /** The captured redirect uses this running CLI’s loopback listener. */
  acceptsCallback: boolean
  /** Compatibility field; plain Chrome is always visible, so false. */
  canShowWindow: boolean
  /** Codex sign-in into the account's own login folder (for its usage figures); this computer's Codex login is not changed. */
  usageOnly: boolean
  /** A short sentence for the panel (a fixed phrase, or a redacted failure line). */
  message: string
  startedAt: string
  /** When the flow gives up (10 minutes after the start). */
  expiresAt: string
  finishedAt: string | null
}

/** A refusal with a fixed message and the HTTP status the admin route answers. */
export class SwitchError extends Error {
  constructor(readonly status: 400 | 404 | 409, message: string) {
    super(message)
    this.name = 'SwitchError'
  }
}

export const SWITCH_MESSAGES = {
  busy: 'a sign-in is already running, finish or cancel it first',
  unknown: 'unknown sign-in',
  noBinary: 'the Claude Code or Codex command was not found on this computer',
  spawn: 'the sign-in command could not be started',
  service: 'service must be claude or codex',
  noCode: 'this sign-in does not take a pasted code',
  code: 'the code looks incomplete: paste everything the page shows',
  badCode: 'the code has characters that do not belong in it',
  callback: 'paste the localhost address from this sign-in',
  noCallback: 'this sign-in is not waiting for a localhost address',
  callbackFailed: 'the callback could not be completed, try again',
  notWaiting: 'the sign-in is not waiting for a code',
  noWindowRefusal: 'there is no window to show right now',
  device: 'device code sign-in is only available for Codex',
  link: 'the sign-in command printed an unexpected link, so it was stopped',
  timeout: 'the sign-in was not completed within 10 minutes',
  cancelled: 'the sign-in was cancelled',
  done: 'Signed in. The "In use" mark follows within about 15 seconds.',
  failed: 'the sign-in did not complete',
  usageOnly: 'usageOnly is only for a Codex sign-in',
  usageHome: 'the account’s login folder could not be created',
  starting: 'Starting the sign-in…',
  switching: 'Opening this account’s Chrome window…',
  needsYou: 'Finish signing in in the browser.',
  checking: 'Checking which account this computer uses now…',
  usageChecking: 'Checking the signed-in account…',
  usageDone: 'Signed in. This card shows Codex usage within a minute. This computer’s own Codex login was not changed.',
  usageDuplicate: 'That Codex account already belongs to another card here. Sign in with this account’s own ChatGPT login.',
  usageMismatch: 'This card is already linked to a different Codex account. Sign in with the account that was linked, or ask the owner to relink it.',
  usageUnverified: 'Signed in, but the monitor could not read the account. Try again.',
  mismatch: 'Signed in, but this computer now uses a different account than the one you chose. Switch again.',
  codeRejected: 'The sign-in did not accept the code. Try again.',
  windowClosed: 'The window was closed before the sign-in finished. Try again.',
  browserFailed: 'The browser step did not work. Try again.',
  // Only when Chrome itself could not be started for this account. Copy is available in the normal flow too.
  waitingBrowser: 'Chrome could not be started for this account, so the window could not open. Copy the link and open it in the Chrome profile where you are signed in as this account.',
  waitingCode: 'Chrome could not be started for this account, so the window could not open. Copy the link, open it in the Chrome profile where you are signed in as this account, approve, then paste the code the page shows.',
  deviceBrowser: 'Open the link in a browser where you are signed in and enter the code shown here.',
  browserBusy: 'This account\u2019s browser is busy (a login window or another switch). Try again in a moment.'
} as const

export const SWITCH_TIMEOUT_MS = 10 * 60_000
const KILL_GRACE_MS = 3000
const MAX_OUTPUT_CHARS = 64 * 1024
const MAX_CODE_LENGTH = 512

// ── what the CLI prints ─────────────────────────────────────────────────────────────────────────────────────────

/** The two vendors' hosts a sign-in link may point to (https only), with their subdomains. */
const LINK_HOSTS = ['claude.ai', 'claude.com', 'anthropic.com', 'openai.com', 'chatgpt.com']

const ANSI = /\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b[@-Z\\-_]/g

/** The plain text of what the CLI printed: terminal escapes removed (the link comes as an OSC 8 hyperlink), CR as line end. */
export const plain = (text: string): string => text.replace(ANSI, '').replace(/\r\n?/g, '\n')

const URL_RE = /https?:\/\/[^\s"'<>\u0000-\u001f]+/g

export function isAllowedLink(raw: string): boolean {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return false
  }
  if (url.protocol !== 'https:' || url.username !== '' || url.password !== '' || url.port !== '') return false
  const host = url.hostname.toLowerCase()
  return LINK_HOSTS.some((h) => host === h || host.endsWith(`.${h}`))
}

/** The link shown and copied in the Switch dialog: the COMPLETE authorize URL exactly as the CLI printed it (W2.162). Its query (client_id,
 * redirect_uri, code_challenge, state, scope) is public OAuth request data meant to travel through a browser; stripping it made the link
 * useless. Safety is the host allow-list (https, no credentials or port, vendor hosts only), the authorize/device path allow-list and no
 * fragment. The link and its query are never logged anywhere. */
export function copyableLink(raw: string | null): string | null {
  if (!raw || !isAllowedLink(raw)) return null
  const url = new URL(raw)
  if (!['/oauth/authorize', '/cai/oauth/authorize', '/codex/device'].includes(url.pathname)) return null
  if (/[\u0000-\u001f\s]/.test(raw)) return null
  const hash = raw.indexOf('#')
  return hash === -1 ? raw : raw.slice(0, hash)
}

/** A failure line made safe to show: links, long tokens and ids replaced, capped at 160 characters. */
export function redact(line: string): string {
  const words = plain(line).replace(URL_RE, '[link]').replace(/\b(?:[a-z_]*(?:token|secret|password|api_key|code_verifier)|authorization)\s*[:=]\s*[^\s,;]+/gi, '[…]').split(/(\s+)/).map((w) => (w.length >= 12 && (SECRET_SHAPE.test(w) || UUID.test(w) || looksLikeId(w) || w.length >= 32) ? '[…]' : w))
  const out = words.join('').replace(/\s+/g, ' ').trim()
  return out.length > 160 ? `${out.slice(0, 157)}…` : out
}

export interface ParseResult { url: string | null; badLink: boolean; deviceCode: string | null; wantsCode: boolean }

/**
 * Reads the output of one flow as it arrives. `feed(text)` takes the next chunk (any split); `result` is what has been found so far.
 * The Claude prompt has no line end, so the unfinished last line is looked at too.
 */
export function createOutputParser(service: SwitchService) {
  let buffer = ''
  const result: ParseResult = { url: null, badLink: false, deviceCode: null, wantsCode: false }
  let afterCodeLine = false
  let lastFailure = ''
  const scan = (line: string, final: boolean): void => {
    // The unfinished last line (a prompt without a line end) may still be growing: only the prompt is read from it, never a link or a code.
    if (service === 'claude' && /Paste code here/i.test(line)) result.wantsCode = true
    if (final) return
    if (result.url === null && !result.badLink) {
      for (const m of line.matchAll(URL_RE)) {
        const candidate = m[0].replace(/[.,;)\]]+$/, '')
        let host = ''
        try { host = new URL(candidate).hostname.toLowerCase() } catch { continue }
        if (host === 'localhost' || host === '127.0.0.1' || host === '[::1]') continue // the CLI's own local callback server, not the sign-in
        if (isAllowedLink(candidate)) result.url = candidate
        else result.badLink = true
        break
      }
    }
    if (service === 'codex' && result.deviceCode === null) {
      if (/one-time code/i.test(line)) {
        const inline = /([A-Z0-9]{3,}(?:-[A-Z0-9]{3,})+)\s*$/.exec(line.replace(/\(expires[^)]*\)/i, '').trim())
        if (inline) result.deviceCode = inline[1]
        else afterCodeLine = true
      } else if (afterCodeLine && line.trim() !== '') {
        const only = /^\s*([A-Z0-9]{3,}(?:-[A-Z0-9]{3,})+)\s*$/.exec(line)
        if (only) result.deviceCode = only[1]
        afterCodeLine = false
      }
    }
    if (/fail|error|denied|invalid|expired|cancel/i.test(line)) lastFailure = line.trim() || lastFailure
  }
  return {
    feed(chunk: string): void {
      buffer = plain(buffer + chunk).slice(-MAX_OUTPUT_CHARS)
      const lines = buffer.split('\n')
      buffer = lines.pop() ?? ''
      for (const line of lines) scan(line, false)
      if (buffer !== '') scan(buffer, true) // the unfinished last line (the prompt) is scanned too, and again when it grows
    },
    result,
    /** The last line that looked like a failure, redacted. */
    failure: (): string => (lastFailure === '' ? '' : redact(lastFailure))
  }
}

// ── starting the CLI ────────────────────────────────────────────────────────────────────────────────────────────

/** The environment the CLI gets: where it lives and who runs it, nothing else (no tokens, no proxy, no editor variables). */
export function cleanEnv(binary: string, home: string = os.homedir(), user: string = safeUser(), codexHome?: string): Record<string, string> {
  if (process.platform === 'win32') {
    const picked: Record<string, string> = {}
    for (const key of ['SystemRoot', 'WINDIR', 'ComSpec', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'TEMP', 'TMP', 'PATHEXT', 'ProgramFiles', 'ProgramFiles(x86)']) {
      const v = process.env[key]; if (v) picked[key] = v
    }
    return { ...picked, HOME: home, USERPROFILE: home, PATH: `${path.dirname(process.execPath)};${path.dirname(binary)};${process.env.PATH ?? ''}`, TERM: 'dumb', NO_COLOR: '1', ...(codexHome ? { CODEX_HOME: codexHome } : {}) }
  }
  const dirs = ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin', path.dirname(binary)]
  return {
    HOME: home, USER: user, LOGNAME: user, SHELL: '/bin/zsh', TMPDIR: process.env.TMPDIR ?? '/tmp', LANG: 'en_US.UTF-8',
    PATH: [...new Set(dirs)].join(':'), TERM: 'dumb', NO_COLOR: '1',
    // the CLI may try to open the browser on this computer; the link is for the owner to open in the right browser, so that does nothing
    BROWSER: '/usr/bin/true',
    // usage-only sign-in: the CLI writes its login into this folder instead of ~/.codex
    ...(codexHome ? { CODEX_HOME: codexHome } : {})
  }
}

function safeUser(): string {
  try {
    return os.userInfo().username
  } catch {
    return 'user'
  }
}

export interface BinaryDeps {
  env?: Record<string, string | undefined>
  exists?: (file: string) => boolean
  home?: string
  list?: (dir: string) => string[]
}

/** Override, absolute PATH entries, newest nvm version, then fixed installations. null = no executable file. */
export function resolveBinary(service: SwitchService, deps: BinaryDeps = {}): string | null {
  const env = deps.env ?? process.env
  const exists = deps.exists ?? ((f: string) => {
    try { accessSync(f, constants.X_OK); return statSync(f).isFile() } catch { return false }
  })
  const home = deps.home ?? os.homedir()
  const override = env[service === 'claude' ? 'USAGE_MONITOR_CLAUDE_BIN' : 'USAGE_MONITOR_CODEX_BIN']
  if (override) return path.isAbsolute(override) && exists(override) ? override : null
  if (process.platform === 'win32') {
    const suffixes = ['.exe', '.cmd', '.bat', '']
    const dirs = (env.PATH ?? '').split(';').filter(d => path.isAbsolute(d))
    return dirs.flatMap(d => suffixes.map(ext => path.join(d, service + ext))).find(exists) ?? null
  }
  const list = (dir: string): string[] => { try { return (deps.list ?? readdirSync)(dir) } catch { return [] } }
  const nvm = path.join(home, '.nvm/versions/node')
  const versions = list(nvm).filter((v) => /^v\d+\.\d+\.\d+$/.test(v)).sort((a, b) => {
    const av = a.slice(1).split('.').map(Number), bv = b.slice(1).split('.').map(Number)
    return bv[0] - av[0] || bv[1] - av[1] || bv[2] - av[2]
  })
  const fixed = service === 'claude'
    ? ['/opt/homebrew/bin/claude', '/usr/local/bin/claude', path.join(home, '.local/bin/claude'), path.join(home, '.claude/local/claude')]
    : [
        path.join(home, '.bun/bin/codex'), '/opt/homebrew/bin/codex', '/usr/local/bin/codex', '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex',
        ...list(path.join(home, '.vscode/extensions')).filter((n) => /^openai\.chatgpt-/.test(n)).sort().reverse().map((n) => path.join(home, '.vscode/extensions', n, 'bin/macos-aarch64/codex'))
      ]
  const candidates = [
    ...(env.PATH ?? '').split(path.delimiter).filter((dir) => path.isAbsolute(dir)).map((dir) => path.join(dir, service)),
    ...versions.map((v) => path.join(nvm, v, 'bin', service)),
    ...fixed
  ]
  return candidates.find((c) => exists(c)) ?? null
}

export const argsFor = (service: SwitchService, deviceAuth: boolean): string[] =>
  service === 'claude' ? ['auth', 'login', '--claudeai'] : deviceAuth ? ['login', '--device-auth'] : ['login']

/** What a pasted code may look like: the characters of an OAuth code and its state, with the `#` between them. */
const CODE_RE = /^[A-Za-z0-9._~+/=#%-]+$/

export function checkCode(service: SwitchService, raw: unknown): string {
  if (service !== 'claude') throw new SwitchError(409, SWITCH_MESSAGES.noCode)
  const code = typeof raw === 'string' ? raw.trim() : ''
  if (code.length === 0 || code.length > MAX_CODE_LENGTH || !CODE_RE.test(code)) throw new SwitchError(400, SWITCH_MESSAGES.badCode)
  const hash = code.indexOf('#')
  if (hash <= 0 || hash === code.length - 1) throw new SwitchError(400, SWITCH_MESSAGES.code)
  return code
}

// ── the manager ─────────────────────────────────────────────────────────────────────────────────────────────────

type SpawnFn = (command: string, args: readonly string[], options: SpawnOptionsWithoutStdio) => ChildProcessWithoutNullStreams

/** The browser step of a switch (W2.20 v2): approve the sign-in in the account's own profile. Implemented over the provider's lease. */
export interface SwitchBrowser {
  run(input: {
    service: SwitchService
    accountId: string
    url: string
    deadlineAt: number
    /** Hand the code to the CLI (its stdin). Never logged. */
    submitCode(code: string): void
    report(state: 'switching' | 'needs-you'): void
    isCancelled(): boolean
    /** Aborted when the switch ends for any reason (cancel, timeout, error, done): the browser step must stop and close its Chrome. */
    signal: AbortSignal
    windowRequested(): boolean
  }): Promise<'code-sent' | 'callback' | 'window-closed'>
}

/** Which account the Mac's CLI login belongs to now (the monitor's own "in use" marker), after a switch. */
export type ActiveCheck = 'match' | 'other' | 'unknown'

export interface SwitchDeps {
  /** Without it the flow is v1's: the link is shown for the owner to open (also the fallback when the browser step cannot run). */
  browser?: SwitchBrowser
  /** the owner is needed (the visible window came to the front): a banner and a spoken line. Best effort, never throws, fixed text only. */
  onNeedsYou?: () => Promise<void>
  /** After a successful sign-in: is the account the Mac now uses the one that was asked for? */
  verifyActive?: (service: SwitchService, accountId: string) => Promise<ActiveCheck>
  /** Learn only after DONE on an opened, owned profile flow; the guard expires when another Switch starts. */
  onDone?: (service: SwitchService, accountId: string, stillCurrent: () => boolean) => Promise<void>
  /** Usage-only Codex sign-in (W2.83): the account's own CODEX_HOME folder. Absent: that kind of sign-in is refused. */
  codexHomeFor?: (accountId: string) => string
  /** After a usage-only sign-in exited cleanly: read the account the folder holds and record it ('duplicate' = it belongs to another card). */
  verifyUsageLogin?: (accountId: string) => Promise<'ok' | 'duplicate' | 'mismatch' | 'unknown'>
  /** Creates the login folder (owner only). */
  makeDir?: (dir: string) => void
  /** After the code or the callback, how long the CLI may take to finish before the switch is reported as not completed. */
  graceMs?: number
  spawn?: SpawnFn
  resolve?: (service: SwitchService) => string | null
  now?: () => Date
  /** Timers are injectable so a test can run the 10 minutes without waiting. */
  setTimeout?: (fn: () => void, ms: number) => unknown
  clearTimeout?: (handle: unknown) => void
  logger?: Logger
  home?: string
  timeoutMs?: number
}

export interface SwitchManager {
  start(input: { service: unknown; accountId: string; deviceAuth?: unknown; usageOnly?: unknown }): SwitchView
  get(switchId: string): SwitchView
  /** "Show window": ask for the account's profile as a visible window while the monitor is working headless. */
  showWindow(switchId: string): SwitchView
  submitCode(switchId: string, code: unknown): SwitchView
  submitCallback(switchId: string, address: unknown): Promise<SwitchView>
  cancel(switchId: string): SwitchView
  /** The running switch, if any. */
  active(): SwitchView | null
  /** The monitor is stopping: end the child. */
  shutdown(): Promise<void>
}

interface Run {
  cliExited: boolean
  cliSucceeded: boolean
  callbackAbort: AbortController
  callbackPending: boolean
  callbackSent: boolean
  view: SwitchView
  child: ChildProcessWithoutNullStreams | null
  parser: ReturnType<typeof createOutputParser>
  timer: unknown
  killTimer: unknown
  ended: boolean
  /** Aborted by finish(): the browser step stops with the switch (W2.23.17). */
  abort: AbortController
  endedBy: 'exit' | 'cancel' | 'timeout' | 'link' | null
  /** The browser step could not run (or none is configured): the link is shown for the owner. */
  fallback: boolean
  driverStarted: boolean
  ownedWindow: boolean
  verified: boolean
  windowRequested: boolean
  /** The sign-in link as printed: kept here, and shown in the view only in the fallback. */
  link: string | null
  graceTimer: unknown
  checking: boolean
  deviceAuth: boolean
  usageOnly: boolean
  alerted: boolean
}

export function createSwitchManager(deps: SwitchDeps = {}): SwitchManager {
  // Under a test runner the REAL claude / codex command must never start (`codex login` opens the default browser itself and ignores
  // BROWSER): only a command inside the OS temp folder (a fake script) may be spawned.
  const spawn: SpawnFn = deps.spawn ?? ((c, a, o) => {
    if (process.env.VITEST && !path.resolve(c).startsWith(`${os.tmpdir()}${path.sep}`) && !path.resolve(c).startsWith(`${realpathSync(os.tmpdir())}${path.sep}`)) throw new Error('refusing to start a real sign-in command under a test runner')
    return spawnVendor(c, a, o)
  })
  const resolve = deps.resolve ?? ((s: SwitchService) => resolveBinary(s))
  const now = deps.now ?? (() => new Date())
  const later = deps.setTimeout ?? ((fn, ms) => { const h = setTimeout(fn, ms); h.unref?.(); return h })
  const clearRaw = deps.clearTimeout ?? ((h) => clearTimeout(h as NodeJS.Timeout))
  const clear = (h: unknown): void => { if (h !== null && h !== undefined) clearRaw(h) }
  const timeoutMs = deps.timeoutMs ?? SWITCH_TIMEOUT_MS
  let current: Run | null = null
  let last: Run | null = null // the finished one, kept for polling until the next start
  const completions = new Set<Promise<void>>()
  const byId = (id: string): Run => {
    for (const r of [current, last]) if (r && r.view.switchId === id) return r
    throw new SwitchError(404, SWITCH_MESSAGES.unknown)
  }
  const snapshot = (r: Run): SwitchView => ({ ...r.view })

  const graceMs = deps.graceMs ?? 30_000

  function refreshView(r: Run): void {
    if (r.ended || r.cliExited) return
    const p = r.parser.result
    r.link = p.url
    r.view.deviceCode = p.deviceCode
    r.view.acceptsCallback = localCallback(p.url) !== null && !r.callbackSent
    const wantsCode = r.view.service === 'claude' && p.wantsCode && localCallback(p.url) === null
    const manual = r.fallback || !deps.browser
    if (manual) {
      r.view.url = copyableLink(p.url)
      r.view.acceptsCode = wantsCode
      r.view.canShowWindow = false
      if (p.url !== null) {
        r.view.state = wantsCode ? 'waiting-for-code' : 'waiting-for-browser'
        r.view.message = r.deviceAuth ? SWITCH_MESSAGES.deviceBrowser : wantsCode ? SWITCH_MESSAGES.waitingCode : SWITCH_MESSAGES.waitingBrowser
      }
      return
    }
    // Open plain Chrome once the validated link is available; the code field follows the CLI prompt.
    r.view.url = copyableLink(p.url)
    r.view.acceptsCode = wantsCode
    if (p.url !== null && !r.driverStarted) startDriver(r)
  }

  function startDriver(r: Run): void {
    if (!deps.browser || r.driverStarted || r.ended || r.link === null) return
    r.driverStarted = true
    r.view.state = 'switching'
    r.view.message = SWITCH_MESSAGES.switching
    r.view.canShowWindow = false
    const deadlineAt = Date.parse(r.view.expiresAt)
    deps.browser.run({
      service: r.view.service, accountId: r.view.accountId, url: r.link, deadlineAt,
      submitCode: (code) => { if (!r.ended && r.child) r.child.stdin.write(`${code}\n`) },
      report: (state) => {
        if (r.ended || r.fallback || r.checking) return
        if (state === 'needs-you' && !r.alerted) {
          r.ownedWindow = true
          r.alerted = true
          void deps.onNeedsYou?.().catch(() => undefined)
        }
        r.view.state = state
        r.view.message = state === 'needs-you' ? SWITCH_MESSAGES.needsYou : SWITCH_MESSAGES.switching
        r.view.canShowWindow = false
      },
      isCancelled: () => r.ended,
      signal: r.abort.signal,
      windowRequested: () => r.windowRequested
    }).then((outcome) => {
      if (r.ended) return
      // The consent is given (a code was sent, the callback was reached) or the window was closed: the CLI should now finish by itself.
      r.view.canShowWindow = false
      if (!r.checking) {
        r.view.state = 'switching'
        r.view.message = SWITCH_MESSAGES.switching
      }
      clear(r.graceTimer)
      r.graceTimer = later(() => {
        if (r.ended) return
        stop(r, 'grace', outcome === 'window-closed' ? SWITCH_MESSAGES.windowClosed : outcome === 'code-sent' ? SWITCH_MESSAGES.codeRejected : SWITCH_MESSAGES.failed)
      }, outcome === 'window-closed' ? Math.min(graceMs, 15_000) : graceMs)
    }, (e: unknown) => {
      if (r.ended) return
      const kind = e instanceof SwitchBrowserError ? e.kind : 'unavailable'
      if (kind === 'cancelled') return
      // What ended the browser step, in fixed words (the message of a SwitchBrowserError is always a literal of this package): never a link or a code.
      deps.logger?.info('switch browser step ended', { service: r.view.service, accountId: r.view.accountId, kind, reason: e instanceof SwitchBrowserError ? e.message : 'unexpected error' })
      if (kind === 'busy') {
        stop(r, 'browser', SWITCH_MESSAGES.browserBusy)
        return
      }
      if (kind === 'unavailable') {
        // Chrome could not be started at all (not even the visible window) and nothing was clicked: the link, to Copy.
        deps.logger?.warn('switch browser step unavailable, showing the link', { service: r.view.service, accountId: r.view.accountId })
        r.fallback = true
        refreshView(r)
        return
      }
      stop(r, 'browser', kind === 'timeout' ? SWITCH_MESSAGES.timeout : SWITCH_MESSAGES.browserFailed)
    })
  }

  function killGroup(r: Run, signal: NodeJS.Signals): void {
    if (process.platform === 'win32' && r.child) { stopVendor(r.child, signal); return }
    const pid = r.child?.pid
    try {
      if (pid) process.kill(-pid, signal)
      else r.child?.kill(signal)
    } catch {
      try { r.child?.kill(signal) } catch { /* already gone */ }
    }
  }

  function finish(r: Run, state: 'done' | 'error' | 'cancelled', message: string): void {
    if (r.ended) return
    r.ended = true
    r.callbackAbort.abort()
    r.abort.abort() // the browser step stops now: it closes its Chrome and opens no window afterwards
    clear(r.timer)
    clear(r.graceTimer)
    r.view.canShowWindow = false
    r.view.state = state
    r.view.url = null // expired/consumed links are no longer useful
    r.view.message = message
    r.view.acceptsCode = false
    r.view.acceptsCallback = false
    r.view.finishedAt = now().toISOString()
    if (current === r) { last = r; current = null }
    deps.logger?.info('switch ended', { service: r.view.service, accountId: r.view.accountId, state })
    if (state === 'done' && r.ownedWindow && r.verified && !r.fallback && !r.deviceAuth && !r.usageOnly && deps.onDone) {
      const stillCurrent = (): boolean => last === r && current === null
      let completion: Promise<void>
      try { completion = deps.onDone(r.view.service, r.view.accountId, stillCurrent) }
      catch { completion = Promise.reject(new Error('switch completion failed')) }
      const tracked = completion.catch(() => deps.logger?.warn('switch ownership not saved')).then(() => undefined)
      completions.add(tracked)
      void tracked.finally(() => completions.delete(tracked))
    }
  }

  function stop(r: Run, by: 'cancel' | 'timeout' | 'link' | 'grace' | 'browser', message?: string): void {
    if (r.ended) return
    r.endedBy = by === 'grace' || by === 'browser' ? 'timeout' : by
    killGroup(r, 'SIGTERM')
    r.killTimer = later(() => killGroup(r, 'SIGKILL'), KILL_GRACE_MS)
    finish(r, by === 'cancel' ? 'cancelled' : 'error', message ?? (by === 'cancel' ? SWITCH_MESSAGES.cancelled : by === 'timeout' ? SWITCH_MESSAGES.timeout : SWITCH_MESSAGES.link))
  }

  function start(input: { service: unknown; accountId: string; deviceAuth?: unknown; usageOnly?: unknown }): SwitchView {
    const service = input.service
    if (input.usageOnly !== true) throw new SwitchError(409, 'CLI Switch is unavailable in this standalone build. Use Log in to monitor an account.')
    if (service !== 'claude' && service !== 'codex') throw new SwitchError(400, SWITCH_MESSAGES.service)
    const deviceAuth = input.deviceAuth === true
    if (input.deviceAuth !== undefined && typeof input.deviceAuth !== 'boolean') throw new SwitchError(400, SWITCH_MESSAGES.device)
    if (deviceAuth && service !== 'codex') throw new SwitchError(400, SWITCH_MESSAGES.device)
    if (input.usageOnly !== undefined && typeof input.usageOnly !== 'boolean') throw new SwitchError(400, SWITCH_MESSAGES.usageOnly)
    const usageOnly = input.usageOnly === true
    if (usageOnly && (service !== 'codex' || !deps.codexHomeFor)) throw new SwitchError(400, SWITCH_MESSAGES.usageOnly)
    if (current && !current.ended) throw new SwitchError(409, SWITCH_MESSAGES.busy)
    const binary = resolve(service)
    if (binary === null) throw new SwitchError(409, SWITCH_MESSAGES.noBinary)
    const started = now()
    const run: Run = {
      view: {
        switchId: randomBytes(16).toString('hex'), service, accountId: input.accountId, state: 'starting', url: null, deviceCode: null, acceptsCode: false, acceptsCallback: false, canShowWindow: false, usageOnly,
        message: SWITCH_MESSAGES.starting, startedAt: started.toISOString(), expiresAt: new Date(started.getTime() + timeoutMs).toISOString(), finishedAt: null
      },
      cliExited: false, cliSucceeded: false, callbackAbort: new AbortController(), callbackPending: false, callbackSent: false, child: null, parser: createOutputParser(service), timer: null, killTimer: null, ended: false, abort: new AbortController(), endedBy: null,
      fallback: false, driverStarted: false, ownedWindow: false, verified: false, windowRequested: false, link: null, graceTimer: null, checking: false, deviceAuth, usageOnly, alerted: false
    }
    let child: ChildProcessWithoutNullStreams
    let codexHome: string | undefined
    if (usageOnly) {
      codexHome = deps.codexHomeFor!(input.accountId)
      try { (deps.makeDir ?? ((d: string) => { mkdirSync(d, { recursive: true, mode: 0o700 }) }))(codexHome) } catch { throw new SwitchError(409, SWITCH_MESSAGES.usageHome) }
    }
    try {
      child = spawn(binary, argsFor(service, deviceAuth), { env: cleanEnv(binary, deps.home, undefined, codexHome), cwd: deps.home ?? os.homedir(), detached: true })
    } catch {
      throw new SwitchError(409, SWITCH_MESSAGES.spawn)
    }
    run.child = child
    current = run
    last = null
    const onData = (chunk: Buffer | string): void => {
      if (run.ended) return
      run.parser.feed(typeof chunk === 'string' ? chunk : chunk.toString('utf8'))
      if (run.parser.result.badLink) { stop(run, 'link'); return }
      refreshView(run)
    }
    child.stdout.on('data', onData)
    child.stderr.on('data', onData)
    child.stdin.on('error', () => undefined)
    child.on('error', () => finish(run, 'error', SWITCH_MESSAGES.spawn))
    const retireInput = (code: number | null): void => {
      run.cliExited = true
      run.cliSucceeded = code === 0
      run.view.acceptsCallback = false
      run.view.acceptsCode = false
      run.callbackAbort.abort() // the callback listener no longer belongs to a running CLI
    }
    child.on('exit', retireInput)
    child.on('close', (code) => {
      retireInput(code)
      clear(run.killTimer)
      if (run.ended) return
      if (code === 0 && run.usageOnly) {
        // The CLI wrote its login into the account's own folder. Which Codex account is it? (never this computer's login: no active check)
        run.checking = true
        clear(run.graceTimer)
        run.view.state = 'switching'
        run.view.message = SWITCH_MESSAGES.usageChecking
        run.view.canShowWindow = false
        const verify = deps.verifyUsageLogin ?? (async () => 'unknown' as const)
        verify(run.view.accountId).catch((): 'unknown' => 'unknown').then((check) => {
          if (run.ended) return
          if (check === 'ok') finish(run, 'done', SWITCH_MESSAGES.usageDone)
          else finish(run, 'error', check === 'duplicate' ? SWITCH_MESSAGES.usageDuplicate : check === 'mismatch' ? SWITCH_MESSAGES.usageMismatch : SWITCH_MESSAGES.usageUnverified)
        })
        return
      }
      if (code === 0) {
        if (!deps.verifyActive || run.fallback || !run.driverStarted) { finish(run, 'done', SWITCH_MESSAGES.done); return }
        // v2: the CLI signed in; check the account the Mac uses now is the one that was asked for
        run.checking = true
        clear(run.graceTimer)
        run.view.state = 'switching'
        run.view.message = SWITCH_MESSAGES.checking
        run.view.canShowWindow = false
        deps.verifyActive(run.view.service, run.view.accountId).catch((): ActiveCheck => 'unknown').then((check) => {
          if (run.ended) return
          run.verified = true
          if (check === 'other') finish(run, 'error', SWITCH_MESSAGES.mismatch)
          else finish(run, 'done', SWITCH_MESSAGES.done)
        })
        return
      }
      else {
        const why = run.parser.failure()
        finish(run, 'error', why === '' ? SWITCH_MESSAGES.failed : `${SWITCH_MESSAGES.failed}: ${why}`)
      }
    })
    run.timer = later(() => stop(run, 'timeout'), timeoutMs)
    deps.logger?.info('switch started', { service, accountId: input.accountId, deviceAuth })
    return snapshot(run)
  }

  return {
    start,
    get: (id) => snapshot(byId(id)),
    submitCode(id, raw) {
      const run = byId(id)
      const code = checkCode(run.view.service, raw)
      if (run.ended || run.cliExited || run.checking || !run.view.acceptsCode || !run.child) throw new SwitchError(409, SWITCH_MESSAGES.notWaiting)
      run.child.stdin.write(`${code}\n`)
      return snapshot(run)
    },
    async submitCallback(id, raw) {
      const run = byId(id)
      const target = localCallback(run.link)
      if (run.ended || run.cliExited || run.checking || !run.child || (run.child.exitCode !== null && run.child.exitCode !== undefined) || !run.view.acceptsCallback || !target || run.callbackPending) throw new SwitchError(409, SWITCH_MESSAGES.noCallback)
      const requestPath = callbackPath(target, raw)
      if (!requestPath) throw new SwitchError(400, SWITCH_MESSAGES.callback)
      run.callbackPending = true
      try {
        await completeLocalCallback(target, requestPath, run.callbackAbort.signal)
        run.callbackSent = true
        run.view.acceptsCallback = false
      } catch {
        // The CLI may exit successfully and abort this request before its final response arrives.
        if (run.view.state !== 'done' && !(run.cliSucceeded && !run.ended)) throw new SwitchError(409, SWITCH_MESSAGES.callbackFailed)
      } finally { run.callbackPending = false }
      return snapshot(run)
    },
    showWindow(id) {
      const run = byId(id)
      if (run.ended || !run.view.canShowWindow) throw new SwitchError(409, SWITCH_MESSAGES.noWindowRefusal)
      run.windowRequested = true
      return snapshot(run)
    },
    cancel(id) {
      const run = byId(id)
      stop(run, 'cancel')
      return snapshot(run)
    },
    active: () => (current && !current.ended ? snapshot(current) : null),
    async shutdown() {
      if (current && !current.ended) stop(current, 'cancel')
      await Promise.all([...completions])
    }
  }
}
