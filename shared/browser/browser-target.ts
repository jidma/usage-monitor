// Copied from project-mcp-hub apps/hub/src/main/lib/browser-target.ts @ 2728fcc9868af706cdb28d78c5349e2c410f1b6e; changes: header line added; source-specific examples in comments made generic (W2.23 L1)
// Browser TARGET ADAPTER contract + registry — PURE (B2-001).
//
// Target specifics (URLs, the login entry, the success probe, named operations) are ADAPTER-DRIVEN,
// not hard-coded into the provider core (architecture §6). Fake targets in tests and real targets
// implement THIS SAME interface. An adapter's ops/probe/startLogin receive a
// leased Playwright Page (Hub-trusted code) and return only JSON-serializable values — the Page never
// crosses the provider boundary (mediation). `import type` keeps this pure-lib module free of any
// Playwright RUNTIME dependency (no bundle impact); the engine never invokes these — the -io edge does.

import type { Page } from 'playwright-core'

/** A JSON-serializable value — the only thing an op may return (a Page/cookie can't survive this). */
export type JsonValue =
  | null
  | boolean
  | number
  | string
  | JsonValue[]
  | { [key: string]: JsonValue }

/** The outcome of strictly validating a value as JSON: the sanitized clone, or a typed rejection reason. */
export type StrictJsonResult =
  | { ok: true; value: JsonValue }
  | { ok: false; reason: StrictJsonReason }

/** Why a value is NOT a strict `JsonValue` (machine-readable; surfaced as the broker's `invalid-json` detail). */
export type StrictJsonReason =
  | 'function'
  | 'undefined'
  | 'symbol'
  | 'bigint'
  | 'non-finite-number' // NaN / Infinity / -Infinity — JSON would silently coerce these to null
  | 'non-plain-object' // a Date/Map/Set/Buffer/class-instance/Page — NOT a plain object/array (rejected, not silently emptied)
  | 'symbol-key' // an own symbol-keyed property — JSON silently drops it, so we reject instead
  | 'cyclic'
  | 'too-deep' // nesting exceeds the depth bound (a typed rejection instead of a stack overflow)
  | 'too-large' // total node count exceeds the budget (bounds the validation walk's CPU — DoS guard)
  | 'non-json'

/** Default validation bounds (DoS guards). Generous enough for big real results; bound pathological input. */
const DEFAULT_MAX_DEPTH = 256
const DEFAULT_MAX_NODES = 2_000_000

/** Optional bounds override (injected by tests; production uses the defaults). */
export interface StrictJsonLimits {
  maxDepth?: number
  maxNodes?: number
}

/** Internal carrier so the recursive walk can reject with a typed reason without an out-param. */
class StrictJsonError extends Error {
  constructor(readonly reason: StrictJsonReason) {
    super(reason)
  }
}

/**
 * The RUNTIME half of the mediation boundary, made STRICT (B3-002). `JsonValue` is compile-time only — a
 * buggy/hostile adapter can return a non-JSON value at runtime (a function, a leaked Playwright `Page` with
 * cyclic internals, a BigInt) — so every op result crosses this gate before it can reach a caller. Unlike a
 * lenient `JSON.stringify` round-trip (which SILENTLY drops non-JSON object properties and coerces NaN→null,
 * masking a leak), this REJECTS any non-JSON content with a typed reason and never silently mutates the shape.
 * On success it returns a freshly-rebuilt deep copy — only validated content, and references severed so an
 * adapter can't mutate the result after returning. PURE.
 *
 * Reject set: function / undefined / symbol / bigint as a value or (array element|object property); a
 * non-finite number; a NON-PLAIN object (Date/Map/Set/Buffer/typed array/class instance/Page — rejected, not
 * silently emptied to `{}`, which also makes the raw-`Page` rejection explicit rather than relying only on
 * the cyclic backstop); and any cyclic reference. Bounded against DoS: nesting past `maxDepth` → `too-deep`
 * (a typed rejection, never a stack overflow), and a total node count past `maxNodes` → `too-large` (bounds
 * the single-threaded walk's CPU). Same-object reuse across SIBLING positions (a DAG) is allowed — only a
 * reference back to an ancestor is cyclic. Object keys follow JSON semantics (own enumerable string keys via
 * Object.entries). On success it returns a freshly-rebuilt deep copy. PURE.
 */
export function toStrictJson(value: unknown, limits: StrictJsonLimits = {}): StrictJsonResult {
  const maxDepth = limits.maxDepth ?? DEFAULT_MAX_DEPTH
  const maxNodes = limits.maxNodes ?? DEFAULT_MAX_NODES
  const ancestors = new Set<object>()
  let nodes = 0

  const walk = (v: unknown, depth: number): JsonValue => {
    if (++nodes > maxNodes) throw new StrictJsonError('too-large')
    if (v === null) return null
    switch (typeof v) {
      case 'boolean':
      case 'string':
        return v
      case 'number':
        if (!Number.isFinite(v)) throw new StrictJsonError('non-finite-number')
        return v
      case 'bigint':
        throw new StrictJsonError('bigint')
      case 'function':
        throw new StrictJsonError('function')
      case 'symbol':
        throw new StrictJsonError('symbol')
      case 'undefined':
        throw new StrictJsonError('undefined')
    }
    // Only `object` remains (typeof handled every other case above).
    if (depth >= maxDepth) throw new StrictJsonError('too-deep')
    const obj = v as object
    if (ancestors.has(obj)) throw new StrictJsonError('cyclic')
    ancestors.add(obj)
    try {
      if (Array.isArray(obj)) {
        // A function/undefined ELEMENT throws here — JSON would silently replace it with null.
        return obj.map((el) => walk(el, depth + 1))
      }
      // Only PLAIN objects (Object.prototype or null-prototype) cross — a Date/Map/Set/Buffer/class
      // instance (incl. a Playwright Page) is refused outright, never silently rebuilt as a lossy `{}`.
      const proto = Object.getPrototypeOf(obj)
      if (proto !== Object.prototype && proto !== null)
        throw new StrictJsonError('non-plain-object')
      // Own symbol-keyed props (enumerable or not) are silently dropped by JSON / Object.entries — reject
      // rather than let a value cross with a key that wouldn't survive the boundary.
      if (Object.getOwnPropertySymbols(obj).length > 0) throw new StrictJsonError('symbol-key')
      const out: { [key: string]: JsonValue } = {}
      // A function/undefined VALUE throws here — JSON would silently drop the whole key.
      for (const [k, val] of Object.entries(obj)) out[k] = walk(val, depth + 1)
      return out
    } finally {
      ancestors.delete(obj) // sibling reuse (a DAG) is fine; only an ancestor ref is cyclic
    }
  }

  try {
    return { ok: true, value: walk(value, 0) }
  } catch (error) {
    if (error instanceof StrictJsonError) return { ok: false, reason: error.reason }
    // A throwing getter / a `toJSON` that throws / any other surprise → treat as non-JSON, never leak.
    return { ok: false, reason: 'non-json' }
  }
}

/**
 * A typed signal an op may throw when, mid-run, it determines the target is NOT authenticated and cannot
 * self-recover (e.g. the leased page could only ever reach the login / IdP page, never an authenticated app
 * page). The provider maps this to the SAME `not-authenticated` RunOpResult the pre-op auth-gate returns, so
 * the tool points the user to a login instead of leaking a raw HTTP 401 / a sanitized generic 'error'.
 * Distinct from a plain Error (which the provider sanitizes to 'error') — this is a clean, expected outcome.
 */
export class TargetNotAuthenticatedError extends Error {
  constructor(detail = 'target is not authenticated') {
    super(detail)
    this.name = 'TargetNotAuthenticatedError'
  }
}

/** A target-specific operation run by the edge against a leased page; returns JSON only (mediated). */
export type TargetOp = (page: Page, args: JsonValue) => Promise<JsonValue>

/**
 * Everything the provider needs to drive ONE target — supplied by the adapter, never hard-coded.
 * Fake targets in tests and real targets both implement this.
 */
export interface TargetAdapter {
  /** Stable id — the key results and status rows use. Bare key (e.g. 'example', 'fake'). */
  id: string
  /** Human label, e.g. 'Example (logs)'. */
  label: string
  /**
   * Whether this target's login-needed gates OVERALL health. Default false = informational, so
   * one target needing login doesn't flip the whole badge (diagnostics.overallStatus skips blocking:false).
   */
  blocking?: boolean
  /** The URL to open for login / probing (the target's app entry). */
  loginUrl: string
  /** Drive the login on a freshly-navigated page (click "Log in with <IdP>", complete the SSO). The HEADLESS-FIRST
   * login (B3-013) runs this FIRST headless — a silent already-logged-in SSO completes invisibly. If the IdP needs
   * the user (credentials/consent form, not auto-redirecting) and `detectNeedsUser` is set, it resolves
   * 'needs-user' so the engine shows a headful window for just that step, then re-runs it headless. */
  startLogin: TargetLoginStep
  /** The success probe — resolves TRUE iff the target is authenticated (read-only). Each target owns this. */
  probe: (page: Page) => Promise<boolean>
  /** Named, mediated operations a tool may invoke through run-operation. JSON in / JSON out. */
  ops?: Readonly<Record<string, TargetOp>>
}

/** The outcome of one login-drive attempt (B3-013 headless-first):
 *  - `reached`    = the page left the IdP and is on an authenticated app page (the pinned host).
 *  - `needs-user` = stuck on the IdP needing credentials/consent — show a headful window (only when `detectNeedsUser`).
 *  - `failed`     = exhausted / timed out without reaching an app page (e.g. a lapsed session bouncing on /login). */
export type LoginOutcome = 'reached' | 'needs-user' | 'failed'

/** The login driver step (separate alias so it reads clearly in the interface). `detectNeedsUser` is set for the
 * HEADLESS first attempt (return 'needs-user' if the IdP stalls); unset for the HEADFUL attempt (the user is there). */
export type TargetLoginStep = (
  page: Page,
  opts?: { detectNeedsUser?: boolean }
) => Promise<LoginOutcome>

/** A small immutable registry of adapters by id. Pure. */
export interface TargetRegistry {
  get(id: string): TargetAdapter | null
  has(id: string): boolean
  ids(): string[]
}

/** Build a registry from a list of adapters (last-wins on duplicate ids). Pure. */
export function createTargetRegistry(adapters: readonly TargetAdapter[]): TargetRegistry {
  const byId = new Map<string, TargetAdapter>()
  for (const a of adapters) byId.set(a.id, a)
  return {
    get: (id) => byId.get(id) ?? null,
    has: (id) => byId.has(id),
    ids: () => [...byId.keys()]
  }
}
