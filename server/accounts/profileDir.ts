// Deleting an account's saved sign-in (its browser profile directory) is the one destructive thing the monitor does, so it
// is fenced: the id must match the §11 regex, the directory must be a plain directory (not a symlink) whose REAL path is
// exactly `<real profiles root>/<id>`, and the root itself must be named `profiles`. Anything else is refused and nothing is
// deleted. fs.rm never follows a symlink inside the tree: a link is removed, not its target.

import { lstat, realpath, rm } from 'node:fs/promises'
import path from 'node:path'
import { isAccountId } from '../config.js'

export type ProfileCheck = { ok: true; dir: string | null } | { ok: false }

/** `dir: null` = the account has no profile directory yet (never launched): nothing to delete. */
export async function checkProfileDir(profilesDir: string, id: string): Promise<ProfileCheck> {
  if (!isAccountId(id) || path.basename(path.resolve(profilesDir)) !== 'profiles') return { ok: false }
  const target = path.join(profilesDir, id)
  let info
  try {
    info = await lstat(target) // lstat: a symlink is seen as a symlink
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ENOENT' ? { ok: true, dir: null } : { ok: false }
  }
  if (info.isSymbolicLink() || !info.isDirectory()) return { ok: false }
  try {
    const root = await realpath(profilesDir)
    const real = await realpath(target)
    if (real !== path.join(root, id)) return { ok: false }
    return { ok: true, dir: real }
  } catch {
    return { ok: false }
  }
}

/** Re-checks right before deleting. Returns whether a directory was deleted. Throws if the check fails or the delete does. */
export async function deleteProfileDir(profilesDir: string, id: string): Promise<boolean> {
  const check = await checkProfileDir(profilesDir, id)
  if (!check.ok) throw new Error('profile path is not safe to delete')
  if (check.dir === null) return false
  await rm(check.dir, { recursive: true, force: false, maxRetries: 3, retryDelay: 150 })
  return true
}
