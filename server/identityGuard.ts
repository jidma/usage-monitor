// The monitor's last line of defence for anything that leaves it as text: identity-like content (uuid, email, URL, credential
// shape, prefixed or long id-like token) is never sent out. Used by the MCP tools (a reply that contains any is withheld whole)
// and by the account notes (a note that would trip it is refused when it is saved, so it can never blank a whole reply).

import { SECRET_SHAPE, UUID, looksLikeId } from './adapters/sanitize.js'

const LEAK = [
  /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i,
  /[^\s@"\\]+@[^\s@"\\]+\.[a-z]{2,}/i,
  /[a-z][a-z0-9+.-]*:\/\//i,
  /eyJ[\w-]{10,}/,
  /\bsk-[\w-]{8,}/,
  /\bbearer\s+\S/i
]

/**
 * Token by token, with the parsers' own identity rules (adapters/sanitize.ts, as the logger does): credential shapes and
 * prefixed ids (`user-...`, `acct_...`, `ghp_...`), uuids, and long id-like tokens. Short tokens are left alone, so
 * ordinary words, timestamps and plan names pass.
 */
function identityLike(text: string): boolean {
  for (const token of text.split(/[\s/?&=,;:"'()[\]{}|%]+/)) {
    if (!token) continue
    if (SECRET_SHAPE.test(token) || UUID.test(token)) return true
    if (token.length >= 12 && looksLikeId(token)) return true
  }
  return false
}

/** True when the text holds identity-like content (what `usage_*` replies are withheld for). */
export const hasIdentityLikeContent = (text: string): boolean => LEAK.some((re) => re.test(text)) || identityLike(text)
