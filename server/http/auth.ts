// Bearer auth + Origin refusal for the monitor (architecture §2, §11). Installed through the shared kit's `middleware`
// option, so it runs BEFORE the /mcp routes and the admin routes.
//
//   1. Any request that carries an `Origin` header is refused with 403 - on EVERY route, `/healthz` included. The only
//      legitimate callers (the hub, a curl, a test) are not browsers; a browser page cannot be made to call the monitor.
//   2. `GET /healthz` is the one unauthenticated route.
//   3. Everything else needs `Authorization: Bearer <token>`; compared with timingSafeEqual (over SHA-256 digests, so
//      the comparison length is fixed and a wrong-length token does not short-circuit). 401 otherwise, with a fixed body.
//   4. Bodies outside /mcp are capped at 1 KB (413), except the two account routes (/v1/accounts, /v1/accounts/:id), which carry the
//      optional notes (2000 characters, up to 12 bytes each when \u-escaped) and are capped at 32 KB. Callback bodies get8 KB. The SDK's JSON parser has
//      already run (limit 100 KB); this check uses Content-Length when present and the parsed size otherwise.
//
// The token is never logged and never appears in a response; refusals log only the reason.

import { createHash, timingSafeEqual } from 'node:crypto'
import type { NextFunction, Request, RequestHandler, Response } from 'express'
import type { Logger } from '@usage-monitor/shared/browser/logger.js'

export const MAX_ADMIN_BODY_BYTES = 1024
/** The account routes: 2000 characters of notes can be 12 000 bytes as \u escapes, plus the JSON around them. */
export const MAX_ACCOUNT_BODY_BYTES = 32 * 1024
/** Callback address is at most4096 characters, including JSON escaping overhead. */
export const MAX_CALLBACK_BODY_BYTES = 8192

const capFor = (req: Pick<Request, 'path'>): number => (/^\/v1\/switch\/[0-9a-f]{32}\/callback$/.test(req.path) ? MAX_CALLBACK_BODY_BYTES : req.path === '/v1/accounts' || req.path.startsWith('/v1/accounts/') ? MAX_ACCOUNT_BODY_BYTES : MAX_ADMIN_BODY_BYTES)

const digest = (value: string): Buffer => createHash('sha256').update(value).digest()

/** Constant-time comparison of a presented token with the expected one. */
export function tokensMatch(presented: string, expected: string): boolean {
  return timingSafeEqual(digest(presented), digest(expected))
}

/** The token of an `Authorization: Bearer <token>` header (exactly one token), or null. */
export function bearerFrom(header: string | undefined): string | null {
  if (typeof header !== 'string') return null
  const m = /^Bearer ([^\s]+)$/i.exec(header)
  return m ? m[1] : null
}

export function isHealthz(req: Pick<Request, 'method' | 'path'>): boolean {
  return req.method === 'GET' && req.path === '/healthz'
}

function bodyTooLarge(req: Request): boolean {
  const cap = capFor(req)
  const declared = req.headers['content-length']
  if (declared !== undefined) {
    const n = Number(declared)
    return !Number.isFinite(n) || n > cap
  }
  if (req.body === undefined || req.body === null) return false
  try {
    return Buffer.byteLength(JSON.stringify(req.body), 'utf8') > cap
  } catch {
    return true
  }
}

export function createAuthMiddleware(token: string, logger?: Logger): RequestHandler {
  if (token.length < 32) throw new Error('refusing to start the auth middleware with a short token')
  return (req: Request, res: Response, next: NextFunction): void => {
    if (req.headers.origin !== undefined) {
      logger?.warn('request refused', { reason: 'origin' })
      res.status(403).json({ error: 'forbidden' })
      return
    }
    if (isHealthz(req)) {
      next()
      return
    }
    const presented = bearerFrom(req.headers.authorization)
    if (presented === null || !tokensMatch(presented, token)) {
      logger?.warn('request refused', { reason: 'unauthorized' })
      res.set('WWW-Authenticate', 'Bearer').status(401).json({ error: 'unauthorized' })
      return
    }
    if (req.path !== '/mcp' && bodyTooLarge(req)) {
      logger?.warn('request refused', { reason: 'body-too-large' })
      res.status(413).json({ error: 'payload too large' })
      return
    }
    next()
  }
}
