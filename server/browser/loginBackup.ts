// After a successful Log in or Switch: one backup of the account's login files (W2.146). Fire and forget: it never blocks or delays
// the login, and a problem is one fixed log line. It waits until (1) no login/Switch session holds the profile any more (the lease
// is released, the login Chrome has exited), (2) the card reads signed in for that source (the next fetch says so), and (3) no Chrome
// runs on the profile; then it calls backupNow once. If that does not happen within maxMs it gives up (the daily copy still follows).

export interface LoginBackupDeps {
  /** The login/Switch session still holds the profile. */
  busy: () => boolean
  /** The account's source reads signed in right now. */
  signedIn: () => boolean
  /** A Chrome runs on the profile. A throw counts as "open". */
  isOpen: () => Promise<boolean>
  /** The one backup (backupNow with label 'login'); resolves the folder name or null. */
  backup: () => Promise<string | null>
  sleep?: (ms: number) => Promise<void>
  now?: () => number
  pollMs?: number
  maxMs?: number
  log?: (line: string) => void
}

export const LOGIN_BACKUP_POLL_MS = 5_000
export const LOGIN_BACKUP_MAX_MS = 8 * 60_000

export async function backupAfterLoginNow(d: LoginBackupDeps): Promise<string | null> {
  const sleep = d.sleep ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms)))
  const now = d.now ?? Date.now
  const deadline = now() + (d.maxMs ?? LOGIN_BACKUP_MAX_MS)
  try {
    for (;;) {
      if (!d.busy() && d.signedIn()) {
        const open = await d.isOpen().catch(() => true)
        if (!open) return await d.backup()
      }
      if (now() >= deadline) { d.log?.('login backup skipped: not ready in time'); return null }
      await sleep(d.pollMs ?? LOGIN_BACKUP_POLL_MS)
    }
  } catch {
    try { d.log?.('login backup failed') } catch { /* a logger must not matter */ }
    return null
  }
}

/** Starts it in the background and returns at once. */
export function scheduleLoginBackup(d: LoginBackupDeps): void {
  void backupAfterLoginNow(d).catch(() => undefined)
}
