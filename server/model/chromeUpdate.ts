// "Chrome updated and the Claude cards were signed out" (W2.134). Pure helpers: the scheduler keeps the Chrome major version it
// last fetched with, and when the first Claude fetch after a version change signs two or more cards out, ONE notice is shown.
// It only uses probe results the monitor already has: no extra fetch, no launch, no login.

/** Our own account ids only (never a site id). */
const ID = /^[a-z0-9-]{1,32}$/

/** What is persisted next to the snapshots (state/latest.json). */
export interface ChromeTrack {
  /** The Chrome major version the last Claude fetch ran with, e.g. "158". */
  major: string
  change: {
    from: string
    to: string
    at: string
    /** Claude cards that have not been fetched yet since the change. */
    pending: string[]
    /** Claude cards whose first fetch after the change reported "not signed in" (they were signed in before). */
    signedOut: string[]
  } | null
}

/** The notice in the snapshot (`monitor.chromeUpdate`); null / absent = none. */
export interface ChromeUpdateNotice {
  from: string
  to: string
  at: string
  /** Our account ids that are still signed out. */
  accounts: string[]
  message: string
}

/** Fewer signed-out cards than this are normal expiry, not a Chrome update. */
export const MIN_SIGNED_OUT = 2

/** "158.0" / "158.0.7390.54" / "158" -> "158"; anything else -> null. */
export function chromeMajor(version: string | null | undefined): string | null {
  const m = typeof version === 'string' ? /^(\d{1,4})(?:\.|$)/.exec(version) : null
  return m ? m[1] : null
}

export const chromeNoticeMessage = (to: string): string => `Chrome updated to ${to} and the Claude cards were signed out. Log in again on each card.`

/** The version seen at a fetch: starts tracking silently, opens a change when the major differs. */
export function observeVersion(track: ChromeTrack | null, major: string, pendingIds: readonly string[], nowIso: string): ChromeTrack {
  if (track === null) return { major, change: null }
  if (track.major === major) return track
  return { major, change: { from: track.major, to: major, at: nowIso, pending: [...pendingIds], signedOut: [] } }
}

/** One Claude card was fetched (`signedOutNow`: it was signed in before and the fetch said "not signed in"). */
export function observeFetch(track: ChromeTrack, accountId: string, signedOutNow: boolean): ChromeTrack {
  const c = track.change
  if (c === null || !c.pending.includes(accountId)) return track
  return { ...track, change: { ...c, pending: c.pending.filter((x) => x !== accountId), signedOut: signedOutNow && !c.signedOut.includes(accountId) ? [...c.signedOut, accountId] : c.signedOut } }
}

/** The notice to show now: two or more cards were signed out by the change and at least one still is. */
export function chromeNotice(track: ChromeTrack | null, stillSignedOut: (accountId: string) => boolean): ChromeUpdateNotice | null {
  const c = track?.change
  if (!c || c.signedOut.length < MIN_SIGNED_OUT) return null
  const accounts = c.signedOut.filter(stillSignedOut)
  return accounts.length === 0 ? null : { from: c.from, to: c.to, at: c.at, accounts, message: chromeNoticeMessage(c.to) }
}

/** Re-validates a saved record field by field (a hand-edited file can carry nothing but version numbers, a date and our ids). */
export function readChromeTrack(raw: unknown): ChromeTrack | null {
  const rec = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
  if (!rec(raw)) return null
  const major = chromeMajor(typeof raw.major === 'string' ? raw.major : null)
  if (major === null || major !== raw.major) return null
  const c = raw.change
  if (!rec(c)) return { major, change: null }
  const from = chromeMajor(typeof c.from === 'string' ? c.from : null)
  const to = chromeMajor(typeof c.to === 'string' ? c.to : null)
  const ids = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && ID.test(x)) : [])
  if (from === null || to === null || typeof c.at !== 'string' || !Number.isFinite(Date.parse(c.at))) return { major, change: null }
  return { major, change: { from, to, at: new Date(c.at).toISOString(), pending: ids(c.pending), signedOut: ids(c.signedOut) } }
}
