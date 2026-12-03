// Adapted from project-mcp-hub apps/hub/src/main/lib/browser-launch.ts @ 2728fcc9868af706cdb28d78c5349e2c410f1b6e
// changes (architecture §4): ADDED `channel`, `ignoreDefaultArgs`, `userAgent` and `viewport` to
// ChromiumLaunchOptions and pass them through; DROPPED `browserProfileFor` and `removeBrowserProfile` (no profile
// wipe in v1, and profile paths come from this package's config, not from an Electron user-data dir); shortened the
// header comment to the facts that still apply here; added handleSIGINT/handleSIGTERM/handleSIGHUP pass-through
// (spike review F3: Playwright's own signal handlers otherwise exit the process before an orderly close).
//
// The ONE place that launches Chromium. Playwright only, no decisions.
//
// Two facts learned in project are kept because they are expensive to relearn:
//   • the lazy `import()` is cheap insurance, not style: it keeps the Playwright runtime out of every module that
//     merely imports the launch OPTIONS type, so unit tests of pure modules never load a browser driver.
//   • the runtime is `playwright-core` (no bundled browsers). With `channel: 'chrome'` the installed Google Chrome
//     is used and nothing is downloaded.

import type { BrowserContext } from 'playwright-core'
import { assertOwnProfileDir } from './launchGuard.js'

export interface ChromiumLaunchOptions {
  /** The persistent profile dir. Sensitive at rest — it holds session cookies. */
  profileDir: string
  /** Headful when false. A user-facing login must be headful; a background probe must not be. */
  headless: boolean
  /** Default = Playwright's own resolution, which honours `PLAYWRIGHT_BROWSERS_PATH`. */
  executablePath?: string
  /** 'chrome' = the installed Google Chrome; 'msedge' = the installed Microsoft Edge; 'chromium' = Playwright's full Chromium. Omitted = Playwright default. */
  channel?: 'chrome' | 'chromium' | 'msedge'
  /** Playwright default args to drop, e.g. ['--enable-automation']. */
  ignoreDefaultArgs?: readonly string[]
  /**
   * Drop EVERY Playwright default argument (also --user-data-dir, --remote-debugging-pipe, the headless flags): the caller then passes the
   * complete list in `args`, which must carry its own `--user-data-dir=<profileDir>` (the launch guard checks that).
   */
  ignoreAllDefaultArgs?: boolean
  /** Overrides the User-Agent (e.g. the real UA with "HeadlessChrome" replaced by "Chrome"). */
  userAgent?: string
  /** Viewport size; `null` disables the fixed viewport (headful windows then follow their window size). */
  viewport?: { width: number; height: number } | null
  /** Playwright installs its own SIGINT/SIGTERM/SIGHUP handlers that kill the browser and exit the process; pass false to handle signals yourself. */
  handleSIGINT?: boolean
  handleSIGTERM?: boolean
  handleSIGHUP?: boolean
  /** Where accepted downloads are kept (Playwright's own staging folder). Omitted = a temporary folder Playwright removes when the browser closes. */
  downloadsPath?: string
  /** Chromium's sandbox. Omitted = Playwright's default, which adds --no-sandbox (Chrome then shows its yellow "unsupported flag" bar). true = no --no-sandbox. */
  chromiumSandbox?: boolean
  /** Extra launch args (CI: --no-sandbox, --use-gl=swiftshader, …). */
  args?: readonly string[]
}

/** Launch a persistent Chromium context. The lazy import is the rule described in the header. */
export async function launchPersistentChromium(
  opts: ChromiumLaunchOptions
): Promise<BrowserContext> {
  assertOwnProfileDir(opts) // never a launch without its own profile dir: it could hand off to the person's own Chrome
  const { chromium } = await import('playwright-core')
  return chromium.launchPersistentContext(opts.profileDir, {
    headless: opts.headless,
    // Each optional field is omitted rather than passed as undefined, so Playwright's own resolution applies.
    ...(opts.executablePath !== undefined ? { executablePath: opts.executablePath } : {}),
    ...(opts.channel !== undefined ? { channel: opts.channel } : {}),
    ...(opts.ignoreDefaultArgs !== undefined ? { ignoreDefaultArgs: [...opts.ignoreDefaultArgs] } : {}),
    ...(opts.ignoreAllDefaultArgs === true ? { ignoreDefaultArgs: true } : {}),
    ...(opts.userAgent !== undefined ? { userAgent: opts.userAgent } : {}),
    ...(opts.viewport !== undefined ? { viewport: opts.viewport } : {}),
    ...(opts.downloadsPath !== undefined ? { downloadsPath: opts.downloadsPath } : {}),
    ...(opts.chromiumSandbox !== undefined ? { chromiumSandbox: opts.chromiumSandbox } : {}),
    ...(opts.handleSIGINT !== undefined ? { handleSIGINT: opts.handleSIGINT } : {}),
    ...(opts.handleSIGTERM !== undefined ? { handleSIGTERM: opts.handleSIGTERM } : {}),
    ...(opts.handleSIGHUP !== undefined ? { handleSIGHUP: opts.handleSIGHUP } : {}),
    args: [...(opts.args ?? [])]
  })
}
