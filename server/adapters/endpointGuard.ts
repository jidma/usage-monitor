// The in-page endpoint guard (architecture §11), moved from scripts/spikeLib.ts so the runtime batches and the spike
// share ONE implementation. Plus the v1 ENDPOINT ALLOWLIST (§7.1): the runtime batches may fetch these paths and
// nothing else; the allowlist is also plain JavaScript in a string, so the page runs the very code that is tested.

/** True when the guard accepts the path as a plain same-origin absolute path (see ENDPOINT_GUARD_SRC for the rules). */
export function isSafeEndpointPath(p: string): boolean {
  return guard(p, GUARD_PLACEHOLDER_ORIGIN, null).ok
}

/**
 * THE one implementation of "may this endpoint be fetched, and may its body cross into Node": plain JavaScript kept as
 * a string so the SAME source runs inside the page (it is embedded verbatim in IN_PAGE_FETCH) and in Node (compiled
 * once below, with no inputs). A transpiler cannot rewrite a string, so what is tested here is what the page runs.
 *
 * endpointGuard(raw, origin, bearerNorm) resolves `raw` with `new URL(raw, origin)` like the browser does and answers:
 *   { ok:false, reason:'bad-path'|'off-origin' }   the endpoint must not be fetched at all (nothing is sent, no bearer)
 *   { ok:true, target, norm, sensitive }           `target` = pathname+search to fetch; `norm` = decoded, lower-cased
 *                                                   pathname; `sensitive` = the body must stay inside the page
 * Rejected before resolving: anything not starting with '/', '//' anywhere, a backslash, ';', '#', whitespace or
 * control characters, a scheme-like start ('/x:'), a '.' or '..' segment (also percent-encoded, even double-encoded),
 * an encoded slash or backslash, and undecodable percent escapes. After resolving: the origin must equal `origin`.
 *
 * Sensitive (decided on the normalized pathname, percent-decoded up to three rounds, case-insensitive): contains
 * auth, session or token; is the bare organization list; or equals the normalized bearer-source path (`bearerNorm`).
 * An undecodable or over-encoded pathname counts as sensitive.
 */
export const ENDPOINT_GUARD_SRC = String.raw`
function decodeAll(s) {
  var d = s;
  for (var i = 0; i < 3; i++) {
    var n;
    try { n = decodeURIComponent(d); } catch (e) { return null; }
    if (n === d) return d;
    d = n;
  }
  try { return decodeURIComponent(d) === d ? d : null; } catch (e2) { return null; }
}
function stripSlashes(s) { return s.replace(/\/+$/, ''); }
function sensitivePathname(pathname, bearerNorm) {
  var d = decodeAll(pathname);
  if (d === null) return true;
  d = d.toLowerCase();
  if (/auth|session|token/.test(d)) return true;
  if (/^\/api\/organizations\/?$/.test(d)) return true;
  if (bearerNorm && stripSlashes(d) === stripSlashes(bearerNorm)) return true;
  return false;
}
function endpointGuard(raw, origin, bearerNorm) {
  var fail = function (reason) { return { ok: false, reason: reason, sensitive: true, target: null, norm: null }; };
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 2048) return fail('bad-path');
  if (/[\\\u0000- \u007f#;]/.test(raw)) return fail('bad-path');
  if (raw.charAt(0) !== '/' || raw.indexOf('//') !== -1) return fail('bad-path');
  if (/^\/[a-z][a-z0-9+.-]*:/i.test(raw)) return fail('bad-path');
  var q = raw.indexOf('?');
  var segs = (q === -1 ? raw : raw.slice(0, q)).split('/');
  for (var i = 0; i < segs.length; i++) {
    var ds = decodeAll(segs[i]);
    if (ds === null || ds === '.' || ds === '..' || /[\/\\]/.test(ds)) return fail('bad-path');
  }
  var u;
  try { u = new URL(raw, origin); } catch (e) { return fail('bad-path'); }
  if (u.origin !== origin) return fail('off-origin');
  var norm = decodeAll(u.pathname);
  if (norm === null) return fail('bad-path');
  return { ok: true, reason: null, sensitive: sensitivePathname(u.pathname, bearerNorm || null), target: u.pathname + u.search, norm: norm.toLowerCase() };
}
`

interface GuardResult {
  ok: boolean
  reason: 'bad-path' | 'off-origin' | null
  sensitive: boolean
  target: string | null
  norm: string | null
}
interface GuardApi {
  endpointGuard(raw: string, origin: string, bearerNorm: string | null): GuardResult
  sensitivePathname(pathname: string, bearerNorm: string | null): boolean
}

const guardApi = new Function(`${ENDPOINT_GUARD_SRC}\nreturn { endpointGuard: endpointGuard, sensitivePathname: sensitivePathname };`)() as GuardApi

/** The origin used when only the path matters (Node-side checks); never fetched. */
const GUARD_PLACEHOLDER_ORIGIN = 'https://endpoint-check.invalid'

function guard(raw: string, origin: string, bearerNorm: string | null): GuardResult {
  return guardApi.endpointGuard(raw, origin, bearerNorm)
}

/** Exposed for the page-side embedding and for tests. */
export function endpointGuard(raw: string, origin: string, bearerFrom?: string | null): GuardResult {
  let bearerNorm: string | null = null
  if (bearerFrom) {
    const gb = guard(bearerFrom, origin, null)
    if (!gb.ok) return { ok: false, reason: gb.reason, sensitive: true, target: null, norm: null }
    bearerNorm = gb.norm
  }
  return guard(raw, origin, bearerNorm)
}

/** Whether the body of this endpoint must stay out of Node. An endpoint the guard refuses counts as sensitive. */
export function isSensitivePath(p: string, bearerFrom?: string | null): boolean {
  const g = endpointGuard(p, GUARD_PLACEHOLDER_ORIGIN, bearerFrom)
  return !g.ok || g.sensitive
}

/** Same decision for an absolute response URL seen by `capture` (the browser has already normalized it). */
export function isSensitiveUrl(rawUrl: string): boolean {
  let pathname: string
  try {
    pathname = new URL(rawUrl).pathname
  } catch {
    return true
  }
  return guardApi.sensitivePathname(pathname, null)
}

/** The only paths (pathname + search) the runtime batches may fetch, per site (architecture §7.1). `{org}` is a uuid. */
export const ALLOWLIST_SRC = String.raw`
function allowedPath(site, target) {
  var org = '[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}';
  var claude = [
    new RegExp('^/api/organizations$'),
    new RegExp('^/api/organizations/' + org + '/usage\\?cedar_ember=true&skip_spend=true$'),
    new RegExp('^/api/organizations/' + org + '/prepaid/credits$')
  ];
  var codex = [
    new RegExp('^/api/auth/session$'),
    new RegExp('^/backend-api/wham/usage$'),
    new RegExp('^/backend-api/wham/rate-limit-reset-credits$')
  ];
  var list = site === 'claude' ? claude : site === 'codex' ? codex : [];
  for (var i = 0; i < list.length; i++) if (list[i].test(target)) return true;
  return false;
}
`

const allowApi = new Function(`${ALLOWLIST_SRC}\nreturn { allowedPath: allowedPath };`)() as { allowedPath(site: string, target: string): boolean }

/** Node twin of the in-page allowlist check (the same source). */
export function isAllowedPath(site: 'claude' | 'codex', target: string): boolean {
  return allowApi.allowedPath(site, target)
}
