// The ONE global login slot (architecture §6): at most one login window in the whole monitor, whichever account.
// `acquire` is synchronous (two same-tick requests cannot both get it); the returned release is idempotent, so the
// owner can call it from a `finally` however the login ended (success, failure, timeout, a thrown error).

export interface LoginInfo {
  accountId: string
  startedAt: string
}

export interface LoginSlot {
  /** The release function if the slot was free, or null if a login is already open. */
  acquire(accountId: string): (() => void) | null
  /** The login that holds the slot, or null. */
  current(): LoginInfo | null
}

export function createLoginSlot(now: () => Date = () => new Date()): LoginSlot {
  let holder: (LoginInfo & { token: symbol }) | null = null
  return {
    acquire(accountId) {
      if (holder) return null
      const token = Symbol('login')
      holder = { accountId, startedAt: now().toISOString(), token }
      return () => {
        if (holder?.token === token) holder = null
      }
    },
    current: () => (holder ? { accountId: holder.accountId, startedAt: holder.startedAt } : null)
  }
}
