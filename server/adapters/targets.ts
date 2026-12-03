// The two browser targets (architecture §3 adapters/types.ts + §8). A target owns its landing navigation and its ONE
// in-page batch; it never types or clicks (logins are done by the user in the login window, see login-window.ts).
//
//   probe(page)       : land, run the batch in 'probe' mode; FALSE only on definite evidence of no session (a 401/403
//                       JSON, an opaque redirect, HTML instead of JSON, no access token). An ambiguous answer
//                       (challenge, 429, 5xx, network) is TRUE, so the following usage op runs and classifies it
//                       properly instead of marking a signed-in account as signed out.
//   ops.verify(page)  : the STRICT post-login check (3.1 review P2 #1): TRUE only on a definite positive (the batch's
//                       probe answered ok with a session: claude = organization list 200 with at least one org, codex =
//                       an access token). A challenge, 429, 5xx, network error, landing page or an odd answer is FALSE,
//                       so a login that did not finish can never show as signed in. The browser edge's `verifyLogin`
//                       uses this op in preference to `probe`.
//   ops.usage(page)   : land, run the batch; returns the batch result (JSON, allowlisted keys only). A
//                       not-authenticated answer THROWS TargetNotAuthenticatedError, so the provider flips the target
//                       to `expired` (a Log in affordance) and stops admitting ops.

import { browserFailureCode, browserFailureName, DEFAULT_RETRY_AFTER_MS, retryAfterMilliseconds } from '@usage-monitor/shared/browser/browser-failure.js'
import type { Page } from 'playwright-core'
import { TargetNotAuthenticatedError } from '@usage-monitor/shared/browser/browser-target.js'
import type { JsonValue, TargetAdapter } from '@usage-monitor/shared/browser/browser-target.js'
import { detectChallenge } from './challenge.js'
import { classifyBatchError } from './batchCommon.js'
import type { BatchError } from './batchCommon.js'
import { CLAUDE_ORIGIN, claudeBatchExpression } from './claudeBatch.js'
import { observeLandingResponse } from './landingResponse.js'

/** Only Claude is read in a browser; Codex usage comes from the official CLI (codexAppServer.ts). */
export type SourceId = 'claude'

export const LANDING_PATH = '/favicon.ico'
export const NAV_TIMEOUT_MS = 15_000

export const SITE: Record<SourceId, { origin: string; label: string; loginUrl: string }> = {
  claude: { origin: CLAUDE_ORIGIN, label: 'Claude', loginUrl: 'https://claude.ai/login' }
}

const landingError = (fields: Partial<BatchError>): BatchError => ({ stage: 'landing', status: null, errorType: 'none', html: false, challenge: false, refused: false, network: false, ...fields })

/**
 * Navigate to the cheap same-origin landing URL with waitUntil:'commit' and classify what answered. Returns null when
 * the page is usable, else a BatchError (fixed fields only). Never throws.
 */
export async function land(page: Page, origin: string, timeoutMs = NAV_TIMEOUT_MS): Promise<BatchError | null> {
  const observation = observeLandingResponse(page, `${origin}${LANDING_PATH}`)
  const failed = (fields: Partial<BatchError>): BatchError => landingError({ ...fields, ...observation.fields() })
  try {
    const response = await page.goto(`${origin}${LANDING_PATH}`, { waitUntil: 'commit', timeout: timeoutMs })
    const status = response?.status() ?? null
    const headers = response?.headers() ?? {}
    const title = status === 403 || status === 503 ? await page.title().catch(() => null) : null
    if (status === 429) {
      const retryAfterMs = retryAfterMilliseconds(headers['retry-after'])
      return failed({ status, ...(retryAfterMs === undefined ? {} : { retryAfterMs }) })
    }
    if (detectChallenge({ status, cfMitigated: headers['cf-mitigated'], contentType: headers['content-type'], title })) return failed({ status, challenge: true })
    let landedOrigin: string | null = null
    try {
      landedOrigin = new URL(page.url()).origin
    } catch {
      landedOrigin = null
    }
    if (landedOrigin !== origin) return failed({ status, refused: true })
    if (status !== null && status >= 500) return failed({ status })
    return null
  } catch (error) {
    const networkCode = browserFailureCode(error), navigationCode = browserFailureName(error)
    return failed({ network: true, networkCode, ...(navigationCode !== networkCode && navigationCode !== 'UNKNOWN' ? { navigationCode } : {}) })
  } finally {
    observation.stop()
  }
}

type Batch = Record<string, unknown> & { ok?: boolean; error?: BatchError; probe?: boolean }

function asBatch(v: unknown): Batch | null {
  return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Batch) : null
}

export interface TargetOptions {
  navTimeoutMs?: number
  now?: () => number
}

function makeTarget(source: SourceId, expression: (mode: 'probe' | 'usage', args: JsonValue) => string, opts: TargetOptions): TargetAdapter {
  const site = SITE[source]
  const now = opts.now ?? Date.now
  // A lenient auth probe must not immediately repeat an endpoint that just returned 429.
  // One target belongs to one account; only fixed error fields and a deadline are retained.
  let rateLimit: { until: number; error: BatchError } | null = null
  function cooldown(): BatchError | null {
    const at = now()
    return rateLimit && at < rateLimit.until ? { ...rateLimit.error, retryAfterMs: rateLimit.until - at } : null
  }
  function remember(error: BatchError | undefined): void {
    if (error?.status !== 429) return
    const delay = error.retryAfterMs ?? DEFAULT_RETRY_AFTER_MS
    const until = now() + delay
    if (Number.isFinite(until) && (!rateLimit || until > rateLimit.until)) rateLimit = { until, error }
  }
  return {
    id: source,
    label: site.label,
    loginUrl: site.loginUrl,
    // Never drives a login page: the provider shows the visible window instead (showLoginWindow).
    startLogin: async () => 'needs-user',
    probe: async (page: Page) => {
      if (cooldown()) return true
      const landed = await land(page, site.origin, opts.navTimeoutMs)
      if (landed) { remember(landed); return true } // ambiguous: usage classifies it without repeating a rate-limited request
      const r = asBatch(await page.evaluate(expression('probe', null)))
      remember(r?.error)
      if (!r) return true
      if (r.ok === true) {
        if (r.probe === true) return true
        // codex probe: no access token. A 503/429/challenge/network error on the session call is ambiguous (true); only a
        // definite "no session" (401/403, redirect, 200 without a token, HTML) is false. claude: no error = no org = false.
        return r.error ? classifyBatchError(r.error) !== 'not-authenticated' : false
      }
      return classifyBatchError(r.error) !== 'not-authenticated'
    },
    ops: {
      verify: async (page: Page): Promise<JsonValue> => {
        if (await land(page, site.origin, opts.navTimeoutMs)) return false
        const r = asBatch(await page.evaluate(expression('probe', null)))
        return r !== null && r.ok === true && r.probe === true
      },
      usage: async (page: Page, args: JsonValue): Promise<JsonValue> => {
        const pending = cooldown()
        if (pending) return { kind: source, ok: false, error: pending } as unknown as JsonValue
        const landed = await land(page, site.origin, opts.navTimeoutMs)
        if (landed) { remember(landed); return { kind: source, ok: false, error: landed } as unknown as JsonValue }
        const result = await page.evaluate(expression('usage', args))
        const r = asBatch(result)
        remember(r?.error)
        remember(r?.creditsError as BatchError | undefined)
        remember(r?.resetsError as BatchError | undefined)
        if (r && r.ok === false && !r.noUsableOrg && classifyBatchError(r.error) === 'not-authenticated') {
          throw new TargetNotAuthenticatedError(`${source}: not signed in`)
        }
        return result as JsonValue
      }
    }
  }
}

const hexKey = (v: JsonValue | undefined): string | null => (typeof v === 'string' && /^[0-9a-f]{64}$/.test(v) ? v : null)
const argsObj = (v: JsonValue): Record<string, JsonValue> => (v !== null && typeof v === 'object' && !Array.isArray(v) ? v : {})

export function claudeTarget(opts: TargetOptions = {}): TargetAdapter {
  return makeTarget('claude', (mode, args) => {
    const a = argsObj(args)
    const index = typeof a.rememberedOrgIndex === 'number' ? a.rememberedOrgIndex : null
    const count = typeof a.rememberedOrgCount === 'number' ? a.rememberedOrgCount : null
    return claudeBatchExpression({ origin: CLAUDE_ORIGIN, mode, rememberedOrgIndex: index, rememberedOrgCount: count, identityKey: hexKey(a.identityKey) })
  }, opts)
}

export function targetFor(_source: SourceId, opts: TargetOptions = {}): TargetAdapter {
  return claudeTarget(opts)
}
