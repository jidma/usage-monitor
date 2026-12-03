// One complete Chrome command line for every persistent browser caller. Playwright defaults are dropped as a whole;
// only explicit switches below are used. Callers own their sync/extensions and cache choices; the cookie store is NOT a caller choice
// (see cookieStoreArgs).
import type { ChromiumLaunchOptions } from './browser-launch.js'

export interface MinimalLaunchInput {
  profileDir: string
  mode: 'headless' | 'visible'
  /** Suppress visible startup and permit background programmatic tabs without granting user activation. */
  background?: boolean
  /** Allow Chrome sync for this profile: without it --disable-sync is passed. */
  sync: boolean
  /** Allow extensions for this profile: without it --disable-extensions is passed. */
  extensions: boolean
  /** Explicitly preserve a caller that launches without Chrome's sandbox. */
  noSandbox?: boolean
  /** Leave the flag that suppresses unsupported-switch banners out. */
  noTestType?: boolean
  platform?: NodeJS.Platform
  /** Caller-specific switches (e.g. a disk-cache cap). */
  extraArgs?: readonly string[]
}

/**
 * Where Chrome keeps the key that encrypts the profile's cookies (W2.139). It must NOT depend on the Chrome version.
 *  - macOS: nothing is passed, so Chrome uses the real login-Keychain item "Chrome Safe Storage". That key is the same for every
 *    Chrome version (it is what keeps ordinary users signed in across updates). The former `--use-mock-keychain` key was NOT: Chrome 158
 *    deleted every cookie that had been encrypted with it at its first launch (2026-11-23, W2.138). Never pass --use-mock-keychain again.
 *  - Linux: `--password-store=basic` (a fixed built-in key; no keyring service has to be running for a headless launch).
 *  - Windows: nothing (DPAPI).
 */
export function cookieStoreArgs(platform: NodeJS.Platform = process.platform): string[] {
  return platform === 'linux' ? ['--password-store=basic'] : []
}

export function minimalLaunchArgs(i: MinimalLaunchInput): string[] {
  const platform = i.platform ?? process.platform
  return [
    // the profile: Chrome's own directory for this account; the launch guard requires exactly this one
    `--user-data-dir=${i.profileDir}`,
    // the debugging channel Playwright drives Chrome through (a pipe: no port, nothing on the network)
    '--remote-debugging-pipe',
    // navigator.webdriver stays false (every CDP-attached Chrome reports true without it: W2.33)
    '--disable-blink-features=AutomationControlled',
    // hides the yellow "unsupported command-line flag" bar that flag would show (W2.33)
    ...(i.noTestType ? [] : ['--test-type']),
    // the cookie encryption key: the real one, stable across Chrome updates (W2.139)
    ...cookieStoreArgs(platform),
    // no first-run pages, no "make Chrome your default browser" prompt, no search-engine choice screen over a fresh profile's window
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-search-engine-choice-screen',
    // agent access / sync / extensions are the user's switches in the dashboard, off unless turned on
    ...(i.sync ? [] : ['--disable-sync']),
    ...(i.extensions ? [] : ['--disable-extensions']),
    // Background tab creation deliberately grants no user activation. Permit that controlled opening
    // without Chrome's popup blocker; otherwise the no-activation link cannot create its target.
    ...(i.background ? ['--disable-popup-blocking'] : []),
    // headless only
    ...(i.mode === 'headless' ? ['--headless', '--hide-scrollbars', '--mute-audio'] : []),
    // Docker's /dev/shm is tiny and crashes tabs there; macOS and Windows have no such limit
    ...(platform === 'linux' ? ['--disable-dev-shm-usage'] : []),
    ...(i.noSandbox ? ['--no-sandbox'] : []),
    ...(i.extraArgs ?? []),
    ...(i.background && i.mode === 'visible' ? ['--no-startup-window'] : ['about:blank'])
  ]
}

/** The shared launch policy: full argv plus the opt-in used by the profile guard and Playwright edge. */
export function minimalLaunchOptions(input: MinimalLaunchInput): Pick<ChromiumLaunchOptions, 'ignoreAllDefaultArgs' | 'args'> {
  return { ignoreAllDefaultArgs: true, args: minimalLaunchArgs(input) }
}

export const BROWSER_CHANNELS = ['chrome', 'chromium', 'msedge'] as const
export type BrowserChannel = (typeof BROWSER_CHANNELS)[number]

/** Which browser to start: an installed channel, or one executable (which wins: Playwright then needs no channel). */
export interface BrowserChoice {
  channel: BrowserChannel
  executablePath?: string
}

export class BrowserChoiceError extends Error {}

/** From the two settings a server reads (both optional): no channel = the installed Google Chrome. PURE. */
export function browserChoice(channelText?: string, executableText?: string): BrowserChoice {
  const channel = channelText?.trim().toLowerCase() || 'chrome'
  if (!(BROWSER_CHANNELS as readonly string[]).includes(channel)) {
    throw new BrowserChoiceError(`the browser channel must be one of ${BROWSER_CHANNELS.join(', ')}`)
  }
  const executablePath = executableText?.trim()
  return { channel: channel as BrowserChannel, ...(executablePath ? { executablePath } : {}) }
}

/** The launch option that names the browser: the executable if there is one, else the channel. Spread into ChromiumLaunchOptions. */
export function launchTarget(choice: BrowserChoice): Pick<ChromiumLaunchOptions, 'channel' | 'executablePath'> {
  return choice.executablePath !== undefined ? { executablePath: choice.executablePath } : { channel: choice.channel }
}

/** Playwright's own SIGINT/SIGTERM/SIGHUP handlers off: the server owns its signals (shutdownSignals.ts). */
export const OWN_SIGNALS = {
  handleSIGINT: false,
  handleSIGTERM: false,
  handleSIGHUP: false
} as const satisfies Pick<ChromiumLaunchOptions, 'handleSIGINT' | 'handleSIGTERM' | 'handleSIGHUP'>
