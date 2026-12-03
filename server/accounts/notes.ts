// Account notes (W2.19): an optional free-text "usage notes" field per account, kept in accounts.json and echoed to the agents
// that call usage_snapshot / usage_login_status as ADVICE from the owner. Nothing in the monitor reads, parses or enforces them.
//
// Plain text only, at most 2000 characters. What is stored is the CLEANED text: normalised to NFC, line ends made "\n",
// control characters, direction overrides (bidi), zero-width and other invisible format characters (including the "tag"
// characters that can hide text) removed; newlines and ordinary spaces kept; trimmed. A note that is empty after cleaning is
// no note. A note that holds a link, an email address, an id or a credential is refused (the tool-output backstop would
// otherwise withhold every reply that carries it). Shared by accounts.json loading and the add/edit routes.

import { hasIdentityLikeContent } from '../identityGuard.js'

export const MAX_NOTES_LENGTH = 2000

/** Format (Cf), control (Cc, except newline), private-use, unassigned-surrogate and separator-line characters. */
const STRIP = /[\p{Cc}\p{Cf}\p{Co}\p{Cs}\u2028\u2029]/gu

export type NotesProblem = 'type' | 'long' | 'identity'

/** The cleaned text; may be empty. Never throws. */
export function sanitiseNotes(raw: string): string {
  const unified = raw.normalize('NFC').replace(/\r\n?|\u0085|\u2028|\u2029/g, '\n').replace(/\t/g, ' ')
  const cleaned = unified.replace(/[^\n]+|\n/g, (part) => (part === '\n' ? part : part.replace(STRIP, '')))
  return cleaned.replace(/[ \u00a0]+\n/g, '\n').replace(/\n{4,}/g, '\n\n\n').trim()
}

/** The note as one line of tool output: line breaks shown as " ¶ ". */
export const notesOneLine = (notes: string): string => notes.replace(/\n+/g, ' ¶ ')

/**
 * The note to keep for a value from a file or a request: `undefined`/`null`/empty/blank = no note (ok, notes undefined).
 * Otherwise a string of at most 2000 characters (counted after cleaning) without identity-like content.
 */
export function cleanNotes(raw: unknown): { ok: true; notes: string | undefined } | { ok: false; problem: NotesProblem } {
  if (raw === undefined || raw === null) return { ok: true, notes: undefined }
  if (typeof raw !== 'string') return { ok: false, problem: 'type' }
  // A hostile megabyte is refused before the work of cleaning it (the routes cap the body long before this).
  if (raw.length > MAX_NOTES_LENGTH * 4) return { ok: false, problem: 'long' }
  const notes = sanitiseNotes(raw)
  if (notes.length === 0) return { ok: true, notes: undefined }
  if ([...notes].length > MAX_NOTES_LENGTH) return { ok: false, problem: 'long' }
  // Checked in every form the notes take in an output: as typed, inside JSON, and as one line.
  if (hasIdentityLikeContent(notes) || hasIdentityLikeContent(JSON.stringify(notes)) || hasIdentityLikeContent(notesOneLine(notes))) return { ok: false, problem: 'identity' }
  return { ok: true, notes }
}
