// Small PURE helpers shared by the parsers (architecture §7.3 "General"). Every value that leaves a parser passes
// through one of these: a wrong type becomes null, never a throw; display strings are capped and charset-checked.

import { SECRET_SHAPE, UUID, looksLikeId } from '@usage-monitor/shared/idShapes.js'

// The identity shapes live in @mcp-hub/shared (the shared logger uses them); re-exported for this package's callers.
export { SECRET_SHAPE, UUID, looksLikeId }

export type Obj = Record<string, unknown>

export function isObj(v: unknown): v is Obj {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

/** A property of an object, own properties only (so `__proto__`/`constructor` never read through). */
export function prop(o: unknown, key: string): unknown {
  return isObj(o) && Object.hasOwn(o, key) ? o[key] : undefined
}

export const MAX_LABEL = 40
export const MAX_ENUM = 24
/** A claude limit-reset grant label is a short sentence (a live one was 61 characters; 3.1 review P3 #5). */
export const MAX_GRANT_LABEL = 80
const DISPLAY = /^[\w .,:()'/+-]*$/
/**
 * A string kept for display: <= max characters, only `[\w .,:()'/+-]`, not empty, and not shaped like an identity:
 * a uuid, an id (`looksLikeId`, applied to single tokens: prose with spaces is not a token), or a credential. Stricter
 * than the spec, which only caps charset and length. Anything else becomes null. (Names cannot be caught mechanically.)
 */
export function text(v: unknown, max: number = MAX_LABEL): string | null {
  if (typeof v !== 'string') return null
  const s = v.trim()
  if (s.length === 0 || s.length > max || !DISPLAY.test(s) || UUID.test(s)) return null
  if (SECRET_SHAPE.test(s) || (!/\s/.test(s) && looksLikeId(s))) return null
  return s
}

/** A finite number, else null. Never rescaled. */
export function num(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null
}

/** A non-negative whole number, else null. */
export function count(v: unknown): number | null {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : null
}

export function bool(v: unknown): boolean | null {
  return typeof v === 'boolean' ? v : null
}

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/

/** An ISO-8601 timestamp string, normalized to UTC ISO; anything else is null. */
export function iso(v: unknown): string | null {
  if (typeof v !== 'string' || !ISO.test(v)) return null
  const t = Date.parse(v)
  return Number.isFinite(t) ? new Date(t).toISOString() : null
}

/** Epoch SECONDS (the codex `reset_at`) to ISO; null when not a plausible positive number. */
export function epochSecondsToIso(v: unknown): string | null {
  if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0 || v > 4_102_444_800) return null
  return new Date(v * 1000).toISOString()
}

/** A list of display enums (e.g. `clears`), each passing `text`, bounded. */
export function enumList(v: unknown, max: number = MAX_ENUM, limit = 8): string[] {
  if (!Array.isArray(v)) return []
  const out: string[] = []
  for (const x of v.slice(0, limit)) {
    const s = text(x, max)
    if (s !== null) out.push(s)
  }
  return out
}
