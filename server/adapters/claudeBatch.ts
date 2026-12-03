// claude.ai in-page batch (architecture §7.1, §7.3, §11). ONE evaluate per cycle:
//   1. GET /api/organizations and list the uuids INSIDE the page (they never leave it);
//   2. try the remembered organization index first, then the others in list order; the first whose usage call answers
//      200 JSON wins. A 403/404 means "try the next one" (the spike: org 0 answered 403 permission_error, org 1 worked).
//      If the organization count changed, the remembered index is ignored (it may point at another organization now);
//   3. GET that organization's prepaid credits (a SECTION: a failure leaves `docs.credits` null).
// Returned: `{kind, ok, orgIndex, orgCount, scanned, docs:{usage, credits}}` with allowlisted top-level keys only, or
// `{kind, ok:false, error}` with fixed fields. `mode:'probe'` only answers whether a session is there.

import { BATCH_HELPERS_SRC, DOC_KEYS, batchExpression } from './batchCommon.js'
import type { BatchError } from './batchCommon.js'

export const CLAUDE_ORIGIN = 'https://claude.ai'
export const CLAUDE_USAGE_QUERY = '?cedar_ember=true&skip_spend=true'

export const CLAUDE_BATCH_SRC = String.raw`(async (a) => {
${BATCH_HELPERS_SRC}
  var USAGE_KEYS = ${JSON.stringify(DOC_KEYS.claudeUsage)};
  var CREDIT_KEYS = ${JSON.stringify(DOC_KEYS.claudeCredits)};
  var origin = location.origin;
  var hdr = { accept: 'application/json' };
  if (origin !== a.origin) return { kind: 'claude', ok: false, error: errInfo('location', { refused: true }) };
  if (onLoginPath()) return { kind: 'claude', ok: false, error: errInfo('login-page', null) };
  var orgs = await getJson('claude', origin, '/api/organizations', hdr);
  if (orgs.status !== 200 || !Array.isArray(orgs.json)) return { kind: 'claude', ok: false, error: errInfo('orgs', orgs) };
  var ids = [], tiers = [];
  for (var i = 0; i < orgs.json.length && i < 50; i++) {
    var o = orgs.json[i];
    if (isObject(o) && typeof o.uuid === 'string' && o.uuid) { ids.push(o.uuid); var tier=o.rateLimitTier !== undefined ? o.rateLimitTier : o.rate_limit_tier; tiers.push(typeof tier === 'string' && /^[a-zA-Z0-9_-]{1,100}$/.test(tier) ? tier : null); }
  }
  orgs = null;
  if (a.mode === 'probe') return { kind: 'claude', ok: true, probe: ids.length > 0, orgCount: ids.length };
  if (ids.length === 0) return { kind: 'claude', ok: false, noUsableOrg: true, orgCount: 0, scanned: 0, error: errInfo('orgs', { status: 200 }) };
  var order = [];
  var rem = a.rememberedOrgIndex;
  var countChanged = typeof a.rememberedOrgCount === 'number' && a.rememberedOrgCount !== ids.length;
  if (!countChanged && typeof rem === 'number' && rem >= 0 && rem < ids.length && Math.floor(rem) === rem) order.push(rem);
  for (var j = 0; j < ids.length; j++) if (order.indexOf(j) === -1) order.push(j);
  var found = -1, usage = null, scanned = 0;
  for (var k = 0; k < order.length; k++) {
    var idx = order[k];
    scanned++;
    var u = await getJson('claude', origin, '/api/organizations/' + encodeURIComponent(ids[idx]) + '/usage' + ${JSON.stringify(CLAUDE_USAGE_QUERY)}, hdr);
    if (u.status === 200 && isObject(u.json)) { found = idx; usage = u.json; break; }
    if ((u.status === 403 || u.status === 404) && !u.challenge && !u.html) continue;
    return { kind: 'claude', ok: false, orgCount: ids.length, scanned: scanned, error: errInfo('usage', u) };
  }
  if (found === -1) return { kind: 'claude', ok: false, noUsableOrg: true, orgCount: ids.length, scanned: scanned, error: errInfo('usage', { status: 403 }) };
  var c = await getJson('claude', origin, '/api/organizations/' + encodeURIComponent(ids[found]) + '/prepaid/credits', hdr);
  var credits = c.status === 200 && isObject(c.json) ? pick(c.json, CREDIT_KEYS) : null;
  var usageDoc = pick(usage, USAGE_KEYS);
  if (usageDoc && tiers[found] !== null) usageDoc.rateLimitTier = tiers[found];
  // event_props also carries tenure/billing fields the monitor does not read (3.1 review P3 #3): only the plan tier crosses.
  var ce = usageDoc && usageDoc.cedar_ember;
  if (isObject(ce) && Object.prototype.hasOwnProperty.call(ce, 'event_props')) {
    var ep = ce.event_props;
    ce.event_props = isObject(ep) && typeof ep.tier === 'string' ? { tier: ep.tier } : null;
  }
  var out = {
    kind: 'claude', ok: true, orgIndex: found, orgCount: ids.length, scanned: scanned,
    docs: { usage: usageDoc, credits: credits },
    creditsError: credits ? null : errInfo('credits', c)
  };
  // marker hashes (never the uuids): every organization of the account, and the one whose usage answered 200
  var orgHashes = [];
  for (var h = 0; h < ids.length; h++) { var hh = await hashId(a.identityKey, ids[h]); if (hh) orgHashes.push(hh); }
  out.identity = { claudeOrgHashes: orgHashes, claudeUsageOrgHash: await hashId(a.identityKey, ids[found]) };
  ids = null; usage = null; c = null;
  return out;
})`

export interface ClaudeBatchArgs {
  origin: string
  mode: 'probe' | 'usage'
  rememberedOrgIndex?: number | null
  rememberedOrgCount?: number | null
  /** The Claude subkey (64 hex characters) for the "in use on this computer" hashes; absent = no identity returned. */
  identityKey?: string | null
}

export type ClaudeBatchResult =
  | { kind: 'claude'; ok: true; probe: boolean; orgCount: number }
  | { kind: 'claude'; ok: true; orgIndex: number; orgCount: number; scanned: number; docs: { usage: Record<string, unknown> | null; credits: Record<string, unknown> | null }; creditsError: BatchError | null; identity?: { claudeOrgHashes: string[]; claudeUsageOrgHash: string | null } }
  | { kind: 'claude'; ok: false; noUsableOrg?: boolean; orgCount?: number; scanned?: number; error: BatchError }

export function claudeBatchExpression(args: ClaudeBatchArgs): string {
  return batchExpression(CLAUDE_BATCH_SRC, { ...args })
}

/** One organization's answer to the usage call, as the pure twin sees it. */
export interface OrgAnswer { status: number | null; json: boolean; html?: boolean; challenge?: boolean }

export type OrgChoice = { kind: 'chosen'; index: number; scanned: number } | { kind: 'stop'; index: number; scanned: number } | { kind: 'no-usable-org'; scanned: number }

/**
 * The PURE twin of the in-page organization rotation (tested with the same table as the batch): the remembered index
 * first (unless the count changed), then list order; 200 JSON wins; a clean 403/404 tries the next; anything else stops.
 */
export function chooseOrg(answers: readonly OrgAnswer[], rememberedIndex: number | null, rememberedCount: number | null = null): OrgChoice {
  const order: number[] = []
  const countChanged = typeof rememberedCount === 'number' && rememberedCount !== answers.length
  if (!countChanged && rememberedIndex !== null && Number.isInteger(rememberedIndex) && rememberedIndex >= 0 && rememberedIndex < answers.length) order.push(rememberedIndex)
  for (let i = 0; i < answers.length; i++) if (!order.includes(i)) order.push(i)
  let scanned = 0
  for (const index of order) {
    scanned++
    const a = answers[index]
    if (a.status === 200 && a.json) return { kind: 'chosen', index, scanned }
    if ((a.status === 403 || a.status === 404) && !a.challenge && !a.html) continue
    return { kind: 'stop', index, scanned }
  }
  return { kind: 'no-usable-org', scanned }
}
