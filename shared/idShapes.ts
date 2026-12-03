// The shapes of identifiers and credentials that must never be shown or logged. PURE. browser/logger.ts uses them.
// Moved in W2.23 L1 from a server's own sanitizer (which re-exports them); only the examples in comments changed.

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * True when a string looks like an identifier rather than a label: a numeric id, a prefixed id such as user-AbC123...
 * or org_01H8... (a digit in the tail), or a long token mixing letters and digits.
 * A "plain two-word" name like monthly_totals stays readable, as do enum labels such as default_plan_max_20x
 * (three or more separators).
 */
export function looksLikeId(s: string): boolean {
  if (/^\d{4,}$/.test(s)) return true
  if (/^[A-Za-z]+[_-][A-Za-z0-9]{12,}$/.test(s) && /\d/.test(s.replace(/^[A-Za-z]+[_-]/, ''))) return true
  if (s.length >= 20 && /[A-Za-z]/.test(s) && /\d/.test(s) && !/[_-].*[_-].*[_-]/.test(s)) return true
  return false
}

/** Credential-looking or account-id-prefixed strings, with or without digits (sk-..., eyJ..., ghp_..., user-<long>). */
export const SECRET_SHAPE = /^(?:(?:sk|pk|rk)-|eyJ|gh[pous]_|xox[a-z]-|AKIA|bearer\b)|^(?:user|usr|org|acct|account|sess|cus)[_-][A-Za-z0-9]{10,}$/i
