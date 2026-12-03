// Shared pieces of the in-page batches (architecture §7.1, §7.3, §11). Everything that runs INSIDE the page is plain
// JavaScript kept in strings, so the very code the tests execute is what the page runs:
//   - ENDPOINT_GUARD_SRC (endpointGuard.ts): path normalization, same-origin, sensitivity;
//   - ALLOWLIST_SRC (endpointGuard.ts): the fixed v1 path allowlist per site;
//   - BATCH_HELPERS_SRC (here): one guarded GET, the error reduction and the top-level key allowlist.
// The batches return JSON only: allowlisted top-level keys of each document, and error INFO reduced to fixed fields
// ({stage, status, errorType, html, challenge, refused, network}). Never a uuid, a token, an email or a body: nested
// id/uuid/url/email/profile/owner/title/description keys are scrubbed in the page too (live run, piece 3.1).

import { browserFailureCode, retryAfterMilliseconds } from '@usage-monitor/shared/browser/browser-failure.js'
import { ALLOWLIST_SRC, ENDPOINT_GUARD_SRC } from './endpointGuard.js'
import type { ErrorCategory } from '../model/snapshot.js'
import type { LandingResponseDiagnostic } from '../model/fetchDiagnostic.js'

/** Top-level keys that may cross into Node, per document (architecture §11). */
export const DOC_KEYS = {
  claudeUsage: ['five_hour', 'seven_day', 'seven_day_opus', 'seven_day_sonnet', 'extra_usage', 'limits', 'spend', 'seven_day_breakdown', 'weekly_scoped_shares', 'cedar_ember'],
  claudeCredits: ['amount', 'currency', 'balance', 'balance_credits', 'tranches', 'next_expires_at', 'auto_reload_settings'],
  codexUsage: ['plan_type', 'rate_limit', 'code_review_rate_limit', 'additional_rate_limits', 'credits', 'spend_control', 'rate_limit_reached_type', 'rate_limit_reset_credits'],
  codexResets: ['credits', 'available_count', 'total_earned_count', 'history_enabled']
} as const

/** In-page helpers. `getJson` refuses (fetches nothing) unless the guard AND the allowlist accept the path. */
export const BATCH_HELPERS_SRC = String.raw`
${ENDPOINT_GUARD_SRC}
${ALLOWLIST_SRC}
var browserFailureCode = ${browserFailureCode.toString()};
var retryAfterMilliseconds = ${retryAfterMilliseconds.toString()};
function isObject(v) { return !!v && typeof v === 'object' && !Array.isArray(v); }
async function getJson(site, origin, path, headers) {
  var g = endpointGuard(path, origin, null);
  if (!g.ok || !allowedPath(site, g.target)) return { refused: true, status: null };
  var r, cspObserved = false, observing = false;
  function onPolicy(event) {
    try {
      if (event.disposition !== 'enforce' || event.effectiveDirective !== 'connect-src' || typeof event.blockedURI !== 'string' || event.blockedURI.length > 2048) return;
      // Compare inside the page only: the URI and directive are NEVER returned to Node.
      var blocked = new URL(event.blockedURI, origin), requested = new URL(g.target, origin);
      if (blocked.origin === requested.origin && blocked.pathname === requested.pathname && blocked.search === requested.search) cspObserved = true;
    } catch (ignored) {}
  }
  try {
    if (typeof globalThis.addEventListener === 'function' && typeof globalThis.removeEventListener === 'function') {
      globalThis.addEventListener('securitypolicyviolation', onPolicy); observing = true;
    }
  } catch (ignored) {}
  try { r = await fetch(g.target, { credentials: 'same-origin', redirect: 'manual', headers: headers }); }
  catch (e) {
    // Violation events are queued tasks. One turn on rejection, within the existing operation deadline; no new I/O.
    if (observing && typeof setTimeout === 'function') await new Promise(function (resolve) { setTimeout(resolve, 0); });
    return { network: true, networkCode: browserFailureCode(e), status: null, ...(cspObserved ? { cspObserved: true } : {}) };
  } finally {
    if (observing) { try { globalThis.removeEventListener('securitypolicyviolation', onPolicy); } catch (ignored) {} }
  }
  var ct = r.headers.get('content-type') || '';
  var out = { status: r.status, json: undefined, html: /text\/html/i.test(ct), challenge: false };
  if (r.status === 429) { var retry = retryAfterMilliseconds(r.headers.get('retry-after'), Date.now()); if (retry !== undefined) out.retryAfterMs = retry; }
  if ((r.headers.get('cf-mitigated') || '').toLowerCase() === 'challenge') out.challenge = true;
  // An HTML 403/503 on a JSON API is the Cloudflare interstitial; its body is never read.
  if (out.html && (r.status === 403 || r.status === 503)) out.challenge = true;
  if (/json/i.test(ct)) { try { out.json = await r.json(); } catch (e) { out.json = undefined; } }
  return out;
}
function errInfo(stage, res) {
  var et = 'none';
  if (res && isObject(res.json)) {
    if (isObject(res.json.error) && res.json.error.type === 'permission_error') et = 'permission_error';
    else if (Object.prototype.hasOwnProperty.call(res.json, 'detail')) et = 'detail';
  }
  return {
    ...(res && typeof res.retryAfterMs === 'number' ? { retryAfterMs: res.retryAfterMs } : {}),
    ...(res && typeof res.networkCode === 'string' ? { networkCode: res.networkCode } : {}),
    ...(res && res.cspObserved === true ? { cspObserved: true } : {}),
    stage: stage,
    status: res && typeof res.status === 'number' ? res.status : null,
    errorType: et,
    html: !!(res && res.html),
    challenge: !!(res && res.challenge),
    refused: !!(res && res.refused),
    network: !!(res && res.network)
  };
}
// Nested keys that never cross into Node: ids, uuids, urls, emails, profile/owner fields, free-text titles and
// descriptions. The parsers do not read them; dropping them here means no id-like value reaches Node at all.
var SCRUB_KEY = /^(?:id|uuid)$|_(?:id|uuid)s?$|^url$|_url$|email|^profile_|^owner|^account_(?:id|uuid|email|name)$|^title$|^description$/i;
function scrub(v, depth) {
  if (depth > 10) return null;
  if (Array.isArray(v)) { var a = []; for (var i = 0; i < v.length && i < 200; i++) a.push(scrub(v[i], depth + 1)); return a; }
  if (isObject(v)) {
    var o = {};
    for (var k in v) if (Object.prototype.hasOwnProperty.call(v, k) && !SCRUB_KEY.test(k)) o[k] = scrub(v[k], depth + 1);
    return o;
  }
  return v;
}
function pick(doc, keys) {
  if (!isObject(doc)) return null;
  var o = {};
  for (var i = 0; i < keys.length; i++) if (Object.prototype.hasOwnProperty.call(doc, keys[i])) o[keys[i]] = scrub(doc[keys[i]], 0);
  return o;
}
// "In use on this computer" marker: an id is only ever returned as HMAC-SHA-256(subkey, lower-cased id), first 16 bytes as 32 hex
// characters, where the subkey is a per-site, per-process secret handed in as a.identityKey (64 hex characters). It is
// computed here, in the page, so the raw id never leaves it. Anything unusual (no key, no crypto.subtle) gives null.
async function hashId(keyHex, id) {
  try {
    if (typeof keyHex !== 'string' || !/^[0-9a-f]{64}$/.test(keyHex) || typeof id !== 'string' || !id) return null;
    var bytes = new Uint8Array(32);
    for (var i = 0; i < 32; i++) bytes[i] = parseInt(keyHex.substr(i * 2, 2), 16);
    var k = await crypto.subtle.importKey('raw', bytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    var sig = new Uint8Array(await crypto.subtle.sign('HMAC', k, new TextEncoder().encode(id.toLowerCase())));
    var out = '';
    for (var j = 0; j < 16; j++) out += ('0' + sig[j].toString(16)).slice(-2);
    return out;
  } catch (e) { return null; }
}
function onLoginPath() { return /^\/(log-?in|sign-?in|sign-?up|auth|logout|oauth|verify|onboarding)(\/|$)/i.test(location.pathname); }
`

/** What the page reports about a failed step: fixed fields only. */
export interface BatchError extends LandingResponseDiagnostic {
  /** Fixed navigation diagnostic only; never used by error classification. */
  navigationCode?: string
  cspObserved?: true
  retryAfterMs?: number
  networkCode?: string
  stage: string
  status: number | null
  errorType: 'permission_error' | 'detail' | 'none'
  html: boolean
  challenge: boolean
  refused: boolean
  network: boolean
}

/**
 * The HTTP-level error table of architecture §7.3, applied to a step the page reported. PURE.
 *   guard refusal / wrong origin           -> other
 *   fetch threw (network)                  -> target-unreachable
 *   challenge (cf-mitigated, HTML 403/503) -> bot-challenge
 *   429                                    -> rate-limited
 *   5xx                                    -> http
 *   401, 403 (JSON), status 0 (opaque redirect), 200 non-JSON / HTML / empty, login page  -> not-authenticated
 *   any other status                       -> http
 */
export function classifyBatchError(e: BatchError | null | undefined): ErrorCategory {
  if (!e || typeof e !== 'object') return 'other'
  if (e.stage === 'login-page') return 'not-authenticated'
  if (e.refused || e.stage === 'location') return 'other'
  if (e.networkCode === 'TIMEOUT') return 'timeout'
  if (e.networkCode === 'CONTEXT_CLOSED') return 'other'
  if (e.network) return 'target-unreachable'
  const s = e.status
  if (s === 429) return 'rate-limited'
  if (e.challenge) return 'bot-challenge'
  if (typeof s === 'number' && s >= 500) return 'http'
  if (s === null || s === 0 || s === 401 || s === 403 || (s >= 200 && s < 300)) return 'not-authenticated'
  return 'http'
}

/** The ONE way a runtime module evaluates in a page: a batch source applied to JSON-serialized arguments. */
export function batchExpression(source: string, args: Record<string, unknown>): string {
  return `${source}(${JSON.stringify(args)})`
}
