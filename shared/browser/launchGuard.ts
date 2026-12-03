// Every Chromium we start must have its OWN, explicit user-data-dir. Without one Chrome hands the launch to the person's own running
// Chrome ("Opening in existing browser session"), or opens their default profile. This guard refuses such a launch before anything
// starts. It is called by the one launcher (browser-launch.ts) and by any other code that starts a Chrome process. PURE (no I/O).

import os from 'node:os'
import path from 'node:path'

export class LaunchGuardError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'LaunchGuardError'
  }
}

/** The directories a normal Chrome of this machine keeps its profiles in (never ours to open). */
export function defaultChromeDirs(home = os.homedir(), platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): string[] {
  if (platform === 'darwin') return ['Chrome', 'Chrome Beta', 'Chrome Canary', 'Chromium'].map((n) => path.join(home, 'Library', 'Application Support', n === 'Chromium' ? 'Chromium' : `Google/${n}`))
  if (platform === 'win32') {
    const local = env.LOCALAPPDATA ?? path.join(home, 'AppData', 'Local')
    return [path.win32.join(local, 'Google', 'Chrome'), path.win32.join(local, 'Chromium'), path.win32.join(local, 'Microsoft', 'Edge')]
  }
  return ['google-chrome', 'google-chrome-beta', 'chromium', 'microsoft-edge'].map((n) => path.join(env.XDG_CONFIG_HOME ?? path.join(home, '.config'), n))
}

const isAbsolute = (p: string): boolean => path.isAbsolute(p) || path.win32.isAbsolute(p)

function inside(child: string, parent: string): boolean {
  const norm = (p: string): string => p.replace(/[\\/]+$/, '').replace(/\\/g, '/').toLowerCase()
  const c = norm(child)
  const d = norm(parent)
  return c === d || c.startsWith(`${d}/`)
}

/**
 * Throws LaunchGuardError unless the launch has an explicit, absolute profile directory that is not (or inside) the normal Chrome's own,
 * does not drop Playwright's --user-data-dir (ignoreDefaultArgs: true or naming it) and does not pass another --user-data-dir. The one way to drop every default (ignoreAllDefaultArgs) is allowed only when args carry the profile's own --user-data-dir.
 */
export function assertOwnProfileDir(opts: { profileDir?: unknown; ignoreDefaultArgs?: unknown; ignoreAllDefaultArgs?: unknown; args?: readonly string[] }, dirs: string[] = defaultChromeDirs()): void {
  const dir = opts.profileDir
  if (typeof dir !== 'string' || dir.trim() === '') throw new LaunchGuardError('refusing to start Chrome: no profile directory was given')
  if (!isAbsolute(dir)) throw new LaunchGuardError('refusing to start Chrome: the profile directory must be an absolute path')
  if (dirs.some((d) => inside(dir, d) || inside(d, dir))) throw new LaunchGuardError('refusing to start Chrome: that is the normal Chrome\'s own profile directory')
  const ignore = opts.ignoreDefaultArgs
  if (ignore === true || (Array.isArray(ignore) && ignore.some((a) => typeof a === 'string' && /^--user-data-dir/.test(a)))) {
    throw new LaunchGuardError('refusing to start Chrome: ignoreDefaultArgs would drop --user-data-dir (Chrome would open the normal profile)')
  }
  const userDataArgs = (opts.args ?? []).filter((a) => /^--user-data-dir/.test(a))
  if (opts.ignoreAllDefaultArgs === true) {
    // Every Playwright default is dropped, so --user-data-dir only exists if the caller passes it: exactly one, equal to profileDir.
    if (userDataArgs.length !== 1 || userDataArgs[0] !== `--user-data-dir=${dir}`) {
      throw new LaunchGuardError('refusing to start Chrome: with every default dropped, args must carry exactly one --user-data-dir equal to the profile directory')
    }
    return
  }
  if (userDataArgs.length > 0) throw new LaunchGuardError('refusing to start Chrome: --user-data-dir must come from profileDir only')
}
