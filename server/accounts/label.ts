// An account label (the name the owner sees on a card): 1-40 characters of Unicode letters (accents included), combining marks,
// digits, spaces and basic punctuation `. , : ( ) ' / + & _ -`. Refused: control and invisible characters (zero-width,
// direction overrides), emoji and other symbols, markup, anything shaped like a link, a uuid, a credential or an id
// (`user-...`, `acct_...`), and an empty or over-long name. Shared by accounts.json loading and the add/edit routes.

import { SECRET_SHAPE, UUID, looksLikeId } from '../adapters/sanitize.js'

export const MAX_LABEL_LENGTH = 40
const CHARSET = /^[\p{L}\p{M}\p{N} .,:()'/+&_-]+$/u
// Letters or marks that render as nothing or are decoration: Hangul fillers, Khmer inherent vowels, the combining grapheme
// joiner, variation selectors (also the Mongolian and supplementary ones) and every ENCLOSING mark (\p{Me}: keycap U+20E3,
// circles, squares...), which is how "1\uFE0F\u20E3" gets past a "no emoji" rule.
const INVISIBLE_OR_DECORATIVE = /[\u115F\u1160\u17B4\u17B5\u3164\uFFA0\u034F\uFE00-\uFE0F\u180B-\u180F\u{E0100}-\u{E01EF}\p{Me}]/u
/** Combining marks allowed after one base letter (enough for any real name; "Zalgo" stacks dozens). */
export const MAX_MARKS_PER_LETTER = 2

/** The cleaned label (trimmed, NFC-normalised, single spaces kept as typed), or null when it is not acceptable. */
export function accountLabel(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const label = raw.normalize('NFC').trim()
  if (label.length === 0 || [...label].length > MAX_LABEL_LENGTH) return null
  if (!CHARSET.test(label) || INVISIBLE_OR_DECORATIVE.test(label)) return null
  if (!marksAreSane(label)) return null
  if (label.includes('://') || /\bwww\./i.test(label) || UUID.test(label)) return null
  for (const token of label.split(/[\s/:,()&+]+/)) {
    if (!token) continue
    if (SECRET_SHAPE.test(token)) return null
    if (token.length >= 12 && looksLikeId(token)) return null
  }
  return label
}

/** A mark needs a base before it, and at most MAX_MARKS_PER_LETTER of them follow a base. */
function marksAreSane(label: string): boolean {
  let run = 0
  let first = true
  for (const ch of label) {
    if (/\p{M}/u.test(ch)) {
      if (first || ++run > MAX_MARKS_PER_LETTER) return false
    } else {
      run = 0
    }
    first = false
  }
  return true
}

// Common Cyrillic and Greek letters that look like Latin ones (lower case, applied after NFKC and lower-casing).
const LOOKALIKES: Record<string, string> = {
  'а': 'a', 'в': 'b', 'е': 'e', 'з': '3', 'к': 'k', 'м': 'm', 'н': 'h', 'о': 'o', 'р': 'p', 'с': 'c', 'т': 't', 'у': 'y', 'х': 'x', 'ѕ': 's', 'і': 'i', 'ј': 'j', 'ԁ': 'd', 'ӏ': 'l', 'ԛ': 'q', 'ԝ': 'w', 'ѵ': 'v',
  'α': 'a', 'β': 'b', 'γ': 'y', 'ε': 'e', 'ι': 'i', 'κ': 'k', 'μ': 'm', 'ν': 'v', 'ο': 'o', 'ρ': 'p', 'τ': 't', 'υ': 'u', 'χ': 'x', 'ω': 'w'
}

/**
 * The key two labels are compared by for duplicates: NFKC (folds fullwidth and mathematical-alphabet forms), case folded, and
 * common Cyrillic/Greek lookalikes mapped to Latin, so "Мах 1" (Cyrillic), "𝐌𝐚𝐱 1" and "Ｍａｘ 1" are all the same as "Max 1".
 * Ordinary accents are kept: "Café" and "Cafe" are different names.
 */
export function labelKey(label: string): string {
  return [...label.normalize('NFKC').toLowerCase()].map((c) => LOOKALIKES[c] ?? c).join('')
}
