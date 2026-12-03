import express from 'express'
import type { RequestHandler } from 'express'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import { tokensMatch } from '../http/auth.js'
export function createPageMiddleware(token: string): RequestHandler {
  const session = randomBytes(32).toString('hex')
  const root = path.resolve(process.env.USAGE_MONITOR_PUBLIC ?? 'public')
  const serve = express.static(root, { index: false, dotfiles: 'deny' })
  return (req, res, next) => {
    res.set({ 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer', 'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'" })
    const host = req.headers.host ?? ''
    if (host !== `127.0.0.1:${process.env.PORT}`) { res.status(403).json({ error: 'forbidden' }); return }
    if ((req.headers.origin && req.headers.origin !== `http://${host}`) || (req.headers['sec-fetch-site'] && !['same-origin', 'none'].includes(String(req.headers['sec-fetch-site'])))) { res.status(403).json({ error: 'forbidden' }); return }
    if (req.method === 'GET' && req.path === '/favicon.ico') { res.status(204).end(); return }
    if (req.method === 'GET' && ['/', '/account-usage'].includes(req.path)) {
      res.cookie('usage_session', session, { httpOnly: true, sameSite: 'strict', path: '/' })
      res.sendFile(path.join(root, 'index.html')); return
    }
    if ((req.method === 'GET' || req.method === 'HEAD') && req.path.startsWith('/assets/')) { serve(req, res, next); return }
    if (req.path.startsWith('/v1/')) {
      const presented = /(?:^|;\s*)usage_session=([a-f0-9]{64})(?:;|$)/.exec(req.headers.cookie ?? '')?.[1]
      if (presented && tokensMatch(presented, session)) {
        req.headers.authorization = `Bearer ${token}`
        delete req.headers.origin // original bearer/body-size guard still runs, after same-origin validation above
      }
    }
    next()
  }
}
