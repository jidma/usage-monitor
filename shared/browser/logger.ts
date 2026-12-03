// Structured JSON-lines logger (architecture §4 and §11). NEW file, written for this package; the `Logger` interface
// (debug/info/warn/error/child, one JSON object per line) deliberately matches project's logger.ts so the copied engine
// code runs unchanged against it.
//
// Safety rules (architecture §11, review P2 #2): a field whose NAME looks sensitive (token, cookie, authorization,
// session, email, auth, *key, password, secret, credential, bearer, uuid, org id) is dropped; a string VALUE or a
// MESSAGE carrying a URL, an email, a bearer/JWT/sk- credential, a cookie string, a uuid or an id-like token (also as
// a path segment), or longer than 200 characters, is replaced by a fixed marker. So an error message can never
// smuggle a body, a URL with ids, a header or a token into the log. Error detail should still be
// logged as a fixed vocabulary (a category, an error NAME), not as free text.

import { wallClockIso } from './clock.js'
import { SECRET_SHAPE, UUID, looksLikeId } from '../idShapes.js'

export type LogLevel = 'debug' | 'info' | 'warn' | 'error'
export type LogFields = Record<string, unknown>

export interface LogRecord {
  ts: string
  level: LogLevel
  scope: string
  msg: string
  fields?: LogFields
}

export interface Logger {
  debug(msg: string, fields?: LogFields): void
  info(msg: string, fields?: LogFields): void
  warn(msg: string, fields?: LogFields): void
  error(msg: string, fields?: LogFields): void
  /** A logger with an extended dotted scope and default fields merged in. */
  child(scope: string, fields?: LogFields): Logger
}

export interface LoggerOptions {
  /** Minimum level to emit (default 'info'). */
  level?: LogLevel
  /** Where formatted records go (default: one JSON line on stdout/stderr by level). */
  sink?: (record: LogRecord) => void
  /** Timestamp source: injectable for tests (default ISO-8601 now). */
  now?: () => string
  /** Default fields merged into every record from this logger. */
  fields?: LogFields
}

const LEVEL_ORDER: Record<LogLevel, number> = { debug: 0, info: 1, warn: 2, error: 3 }
// Field NAMES that are dropped (the value is never looked at). Case-insensitive part, plus a case-sensitive part for
// `auth` so that names like `author` or `authenticated` are not swallowed by accident.
const SENSITIVE_NAME = /token|cookie|authorization|session|email|password|passwd|secret|credential|bearer|uuid|org_?id|key$/i
const AUTH_NAME = /^[Aa]uth(?:$|[_-]|[A-Z])|[_-][Aa]uth$|[a-z]Auth$|^AUTH/
// Short credential-ish names the patterns above miss (3.1 review P3 #6).
const SHORT_SECRET_NAME = /^(?:jwt|sid|pw|creds?|access)$/i

// VALUE patterns: any match anywhere in a string replaces the whole string. (The message is cleaned the same way.)
const URL_LIKE = /[a-z][a-z0-9+.-]*:\/\/|\bwww\.|[^\s@]+@[^\s@]+\.[^\s@]+/i
const VALUE_PATTERNS: readonly RegExp[] = [
  URL_LIKE,
  /\bbearer\s+\S/i, // Authorization header value
  /eyJ[\w-]{10,}/, // JWT
  /\bsk-[\w-]{8,}/, // API keys (sk-ant-..., sk-proj-...)
  /\b[\w.-]+=[^;\s]{8,};/, // cookie pair followed by more attributes
  /;\s*(?:path|domain|expires|max-age|httponly|secure|samesite)\b/i, // Set-Cookie attributes
  /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i, // a uuid anywhere (paths, free text)
  // JSON-ish text that names a credential, even when the token itself is too short to look like one (3.1 review P3 #6)
  /access_?token|refresh_?token|id_?token|["']token["']\s*:/i
]
const MAX_VALUE = 200
export const REDACTED = '[redacted]'

/** True when a log string must not be written as is. Reuses the identity rules from idShapes.ts. */
export function unsafeLogString(s: string): boolean {
  if (s.length > MAX_VALUE) return true
  if (VALUE_PATTERNS.some((re) => re.test(s))) return true
  // Token by token: credential shapes, and long id-like tokens (also as path segments: /api/x/<id>/items).
  for (const token of s.split(/[\s/?&=,;:"'()[\]{}]+/)) {
    if (!token) continue
    if (SECRET_SHAPE.test(token) || UUID.test(token)) return true
    if (token.length >= 12 && looksLikeId(token)) return true
  }
  return false
}

export function sensitiveFieldName(name: string): boolean {
  return SENSITIVE_NAME.test(name) || AUTH_NAME.test(name) || SHORT_SECRET_NAME.test(name)
}

function cleanValue(v: unknown, depth = 0): unknown {
  if (typeof v === 'string') return unsafeLogString(v) ? REDACTED : v
  if (v === null || typeof v === 'number' || typeof v === 'boolean' || v === undefined) return v
  if (v instanceof Error) return v.name
  if (Array.isArray(v)) return depth >= 2 ? REDACTED : v.slice(0, 20).map((x) => cleanValue(x, depth + 1))
  if (typeof v === 'object') return depth >= 2 ? REDACTED : cleanFields(v as LogFields, depth + 1)
  return REDACTED
}

/** Drop sensitive field names and neutralise unsafe values. Pure. */
export function cleanFields(fields: LogFields, depth = 0): LogFields {
  const out: LogFields = {}
  for (const [k, v] of Object.entries(fields)) {
    if (sensitiveFieldName(k)) continue
    out[k] = cleanValue(v, depth)
  }
  return out
}

/** The default sink: one JSON line per record, error/warn to stderr, the rest to stdout. */
export function consoleSink(record: LogRecord): void {
  const line = JSON.stringify(record)
  if (record.level === 'error' || record.level === 'warn') process.stderr.write(`${line}\n`)
  else process.stdout.write(`${line}\n`)
}

/** Fan a record out to several sinks (e.g. console + file). A throwing sink never blocks the others. */
export function multiSink(...sinks: ReadonlyArray<(record: LogRecord) => void>): (record: LogRecord) => void {
  return (record) => {
    for (const sink of sinks) {
      try {
        sink(record)
      } catch {
        /* a broken sink must never break logging (or the other sinks) */
      }
    }
  }
}

/** Create a structured logger scoped to a subsystem (e.g. 'scheduler', 'browser.work1'). */
export function createLogger(scope: string, options: LoggerOptions = {}): Logger {
  const min = LEVEL_ORDER[options.level ?? 'info']
  const sink = options.sink ?? consoleSink
  const now = options.now ?? wallClockIso
  const baseFields = options.fields

  function emit(level: LogLevel, msg: string, fields?: LogFields): void {
    if (LEVEL_ORDER[level] < min) return
    const merged = cleanFields({ ...baseFields, ...fields })
    const hasFields = Object.keys(merged).length > 0
    sink({ ts: now(), level, scope, msg: cleanValue(msg) as string, ...(hasFields ? { fields: merged } : {}) })
  }

  return {
    debug: (msg, fields) => emit('debug', msg, fields),
    info: (msg, fields) => emit('info', msg, fields),
    warn: (msg, fields) => emit('warn', msg, fields),
    error: (msg, fields) => emit('error', msg, fields),
    child: (childScope, childFields) => createLogger(`${scope}.${childScope}`, { ...options, fields: { ...baseFields, ...childFields } })
  }
}
