// The monitor admin API (architecture §12): JSON over HTTP, for the hub's capability. Auth/Origin/body-size are done by
// the middleware in auth.ts, which runs before these routes. Nothing here ever returns a token, cookie, uuid or page
// content: only the snapshot (already sanitized), fixed reason strings and counts.
//
//   GET  /healthz          {ok:true} and nothing else (unauthenticated)
//   GET  /v1/snapshot      the full UsageSnapshot
//   POST /v1/refresh       {accountId?, source?}  -> {refreshed:[{accountId,source,ok,reason?,nextAttemptAt?}], snapshot}
//   POST /v1/login         {accountId, source?}            -> 202 {started:true,accountId}; 409 when ANY login is already open
//   POST /v1/login/finish  {accountId?}           -> Done pressed: ends the open window as 'reached'
//   POST /v1/login/cancel  {accountId?}           -> Cancel pressed: ends the open window as 'failed'. With no login open it also clears a
//                          LEFTOVER sign-in (Switch) browser session of that account (or of any account), if no switch is running
//                          ({ok:true, clearedSession:true}); 409 only when there is nothing to cancel
//   POST  /v1/accounts     {label, sources?, notes?} -> 201 {id,label,sources,notes}: adds an account (the SERVER picks the id), live
//   PATCH /v1/accounts/:id {label?, sources?, notes?} -> 200 {id,label,sources,notes}: rename, Claude / Codex on/off ({claude?, codex?}),
//                          or the usage notes (plain text, <= 2000 characters; null or "" removes them), live
//   DELETE /v1/accounts/:id                      -> 200 {id,removed:true,profileDeleted}: removes the account and its saved sign-in
//                          (POST/PATCH need Content-Type: application/json -> 415; 409 while a login is open or a fetch is running)
//   POST /v1/switch        {service, accountId, deviceAuth?, usageOnly?} -> 202 {switchId, state, url, ...}: runs the CLI's own sign-in (claude auth
//                          login / codex login) on this computer; one at a time (409); the link and the state are polled, never a token
//   GET  /v1/switch/:id                                 -> 200 the same view (starting | waiting-for-browser | waiting-for-code | done | error | cancelled)
//   POST /v1/switch/:id/code {code}                     -> 200: sends the pasted code (Claude) to the CLI's stdin
//   POST /v1/switch/:id/window                          -> 200: "Show window": the account's profile as a visible window (the monitor works headless first)
//   POST /v1/switch/:id/cancel                          -> 200: ends the sign-in, aborts its browser step and clears the account's browser session
//   (a switch uses the account's own browser profile through its provider lease: logins and switches refuse each other with 409)
//
// Login is started in the background (the window stays open for minutes): the panel polls /v1/snapshot, whose
// `monitor.login` and per-source `loginInProgress` show it. The ONE global slot (loginSlot.ts) is released when the login
// ends however it ends, including a thrown error. A source login only ever happens here; no MCP tool can start one.

import type { Express, NextFunction, Request, Response } from 'express'
import { isAccountId, SOURCES } from '../config.js'
import type { Logger } from '@usage-monitor/shared/browser/logger.js'
import type { TargetStatus } from '../browser/browser-provider.js'
import type { RefreshEntry, Scheduler } from '../scheduler/scheduler.js'
import type { SourceKind } from '../model/snapshot.js'
import type { LoginSlot } from './loginSlot.js'
import { AccountError } from '../accounts/accountManager.js'
import type { AccountManager } from '../accounts/accountManager.js'
import { SwitchError } from '../switch/cliLogin.js'
import type { SwitchManager } from '../switch/cliLogin.js'

/** What the admin routes need of one account's browser runtime. */
export interface LoginRuntime {
  provider: { openLogin(target?: string): Promise<TargetStatus[]>; cancelSession?(): Promise<boolean> }
  edge: { finishLogin(): boolean; cancelLogin(): boolean }
}

export interface AdminDeps {
  /** The configured account ids (a function: accounts can be added while the monitor runs). */
  accountIds: readonly string[] | (() => readonly string[])
  /** Live account changes; when absent the two /v1/accounts routes are not registered. */
  accounts?: AccountManager
  /** The "Switch" sign-in runner; when absent the /v1/switch routes are not registered. */
  switches?: SwitchManager
  scheduler: Pick<Scheduler, 'snapshot' | 'refresh' | 'loginFinished'>
  logins: LoginSlot
  runtimeFor(accountId: string): LoginRuntime | undefined
  /** A manual login window ended without an error (the slot is still held): the owner may back up the login files once the card reads signed in. */
  afterLogin?: (accountId: string, source: SourceKind | undefined) => void
  logger?: Logger
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

class BadRequest extends Error {}

/** The request body as an object with only the allowed keys; anything else is a 400. */
function bodyOf(req: Request, allowed: readonly string[]): Record<string, unknown> {
  const body: unknown = req.body ?? {}
  if (!isRecord(body)) throw new BadRequest('body must be a JSON object')
  for (const key of Object.keys(body)) if (!allowed.includes(key)) throw new BadRequest('unexpected field')
  return body
}

function accountIdOf(body: Record<string, unknown>, required: boolean): string | undefined {
  const value = body.accountId
  if (value === undefined && !required) return undefined
  if (!isAccountId(value)) throw new BadRequest('accountId is invalid')
  return value
}

function sourceOf(body: Record<string, unknown>): SourceKind | undefined {
  const value = body.source
  if (value === undefined) return undefined
  if (typeof value !== 'string' || !(SOURCES as readonly string[]).includes(value)) throw new BadRequest('source is invalid')
  return value as SourceKind
}

/** Wrap an async handler: a thrown error becomes a fixed 500 (never the error text), a BadRequest a 400. */
function handler(logger: Logger | undefined, fn: (req: Request, res: Response) => void | Promise<void>) {
  return (req: Request, res: Response): void => {
    void (async () => {
      try {
        await fn(req, res)
      } catch (e) {
        if (e instanceof BadRequest) {
          res.status(400).json({ error: e.message })
          return
        }
        logger?.error('admin route failed', { errorName: e instanceof Error ? e.name : 'unknown' })
        if (!res.headersSent) res.status(500).json({ error: 'internal error' })
      }
    })()
  }
}

/** Run one login to the end, in the background. The slot is ALWAYS released. */
async function runLogin(accountId: string, source: SourceKind | undefined, runtime: LoginRuntime, deps: AdminDeps, release: () => void): Promise<void> {
  try {
    const statuses = await runtime.provider.openLogin(source)
    // Re-arm this source for the next scheduled cycle without running a check or asserting auth.
    const selected = source ?? statuses[0]?.target
    if (selected && (SOURCES as readonly string[]).includes(selected)) {
      deps.scheduler.loginFinished(accountId, { [selected]: 'unknown' })
    }
    deps.logger?.info('manual login ended', { accountId })
    try { deps.afterLogin?.(accountId, source) } catch { /* a backup hook never matters to the login */ }
  } catch (e) {
    deps.logger?.error('manual login failed', { accountId, errorName: e instanceof Error ? e.name : 'unknown' })
  } finally {
    release()
  }
}

export function registerAdminRoutes(app: Express, deps: AdminDeps): void {
  const { logger } = deps
  const knownIds = (): Set<string> => new Set(typeof deps.accountIds === 'function' ? deps.accountIds() : deps.accountIds)
  app.disable('x-powered-by')

  // Unauthenticated, and says nothing about the monitor: no version, accounts, paths or state.
  app.get('/healthz', (_req, res) => {
    res.json({ ok: true })
  })

  app.get('/v1/snapshot', handler(logger, (_req, res) => {
    res.json(deps.scheduler.snapshot())
  }))

  app.post('/v1/refresh', handler(logger, async (req, res) => {
    const body = bodyOf(req, ['accountId', 'source'])
    const accountId = accountIdOf(body, false)
    const source = sourceOf(body)
    if (accountId !== undefined && !knownIds().has(accountId)) {
      res.status(404).json({ error: 'unknown account' })
      return
    }
    const refreshed: RefreshEntry[] = await deps.scheduler.refresh(accountId, source)
    res.json({ refreshed, snapshot: deps.scheduler.snapshot() })
  }))

  app.post('/v1/login', handler(logger, (req, res) => {
    const body = bodyOf(req, ['accountId', 'source'])
    const accountId = accountIdOf(body, true) as string
    const source = sourceOf(body)
    if (deps.switches?.active()) {
      res.status(409).json({ error: 'a sign-in is running, finish or cancel it first' })
      return
    }
    const runtime = knownIds().has(accountId) ? deps.runtimeFor(accountId) : undefined
    if (!runtime) {
      res.status(404).json({ error: 'unknown account' })
      return
    }
    const account = deps.accounts?.list().find((a) => a.id === accountId)
    if (source && account && !account.sources[source]) throw new BadRequest('source is invalid')
    // Only Claude has a browser sign-in; Codex usage is read from the official CLI and signed in with the Codex sign-in button (usageOnly).
    if (source === 'codex' || (account && !account.sources.claude)) throw new BadRequest('this account signs in to Codex with the Codex sign-in button')
    if (deps.accounts?.isChanging()) {
      res.status(409).json({ error: 'accounts are being changed, try again in a moment' })
      return
    }
    const release = deps.logins.acquire(accountId)
    if (!release) {
      res.status(409).json({ error: 'a login is already in progress' })
      return
    }
    logger?.info('login started', { accountId })
    void runLogin(accountId, source, runtime, deps, release)
    res.status(202).json({ started: true, accountId })
  }))

  const endLogin = (action: 'finish' | 'cancel') => handler(logger, async (req, res) => {
    const body = bodyOf(req, ['accountId'])
    const requested = accountIdOf(body, false)
    const open = deps.logins.current()
    if (!open && action === 'cancel' && !deps.switches?.active()) {
      // No login window, no running switch: a browser session still marked active is a leftover (a cancelled switch whose
      // browser step hung). Clear it, so "sign-in window open" never needs a restart to go away.
      let cleared = false
      for (const id of requested !== undefined ? [requested] : [...knownIds()]) {
        if (await deps.runtimeFor(id)?.provider.cancelSession?.()) cleared = true
      }
      if (cleared) {
        logger?.info('leftover browser session cleared', requested !== undefined ? { accountId: requested } : {})
        res.json({ ok: true, clearedSession: true })
        return
      }
    }
    if (!open || (requested !== undefined && requested !== open.accountId)) {
      res.status(409).json({ error: 'no login in progress' })
      return
    }
    const runtime = deps.runtimeFor(open.accountId)
    const signalled = action === 'finish' ? runtime?.edge.finishLogin() : runtime?.edge.cancelLogin()
    if (!signalled) {
      res.status(409).json({ error: 'the login window is not open yet' })
      return
    }
    res.json({ ok: true })
  })
  app.post('/v1/login/finish', endLogin('finish'))
  app.post('/v1/login/cancel', endLogin('cancel'))

  if (deps.accounts) {
    const manager = deps.accounts
    const json = (req: Request, res: Response): boolean => {
      const type = req.headers['content-type']
      if (typeof type === 'string' && /^application\/json\s*(?:;.*)?$/i.test(type.trim())) return true
      res.status(415).json({ error: 'Content-Type must be application/json' })
      return false
    }
    const refuse = (res: Response, e: unknown): void => {
      if (e instanceof AccountError) {
        res.status(e.status).json({ error: e.message })
        return
      }
      throw e
    }

    app.post('/v1/accounts', handler(logger, async (req, res) => {
      if (!json(req, res)) return
      const body = bodyOf(req, ['label', 'codex', 'sources', 'notes', 'planRefs'])
      try {
        res.status(201).json(await manager.add({ label: body.label, codex: body.codex, sources: body.sources, notes: body.notes, planRefs: body.planRefs }))
      } catch (e) {
        refuse(res, e)
      }
    }))

    app.delete('/v1/accounts/:id', handler(logger, async (req, res) => {
      const id = req.params.id
      if (!isAccountId(id)) throw new BadRequest('accountId is invalid')
      try {
        res.json(await manager.remove(id))
      } catch (e) {
        refuse(res, e)
      }
    }))

    app.patch('/v1/accounts/:id', handler(logger, async (req, res) => {
      if (!json(req, res)) return
      const id = req.params.id
      if (!isAccountId(id)) throw new BadRequest('accountId is invalid')
      const body = bodyOf(req, ['label', 'codex', 'sources', 'notes', 'planRefs'])
      try {
        res.json(await manager.update(id, { label: body.label, codex: body.codex, sources: body.sources, notes: body.notes, planRefs: body.planRefs }))
      } catch (e) {
        refuse(res, e)
      }
    }))
  }

  if (deps.switches) {
    const switches = deps.switches
    const SWITCH_ID = /^[0-9a-f]{32}$/
    const jsonBody = (req: Request, res: Response): boolean => {
      const type = req.headers['content-type']
      if (typeof type === 'string' && /^application\/json\s*(?:;.*)?$/i.test(type.trim())) return true
      res.status(415).json({ error: 'Content-Type must be application/json' })
      return false
    }
    const switchId = (req: Request): string => {
      const id = req.params.id
      if (typeof id !== 'string' || !SWITCH_ID.test(id)) throw new BadRequest('switchId is invalid')
      return id
    }
    const answer = (res: Response, fn: () => unknown, status = 200): void => {
      try {
        res.status(status).json(fn())
      } catch (e) {
        if (e instanceof SwitchError) {
          res.status(e.status).json({ error: e.message })
          return
        }
        throw e
      }
    }

    app.post('/v1/switch', handler(logger, (req, res) => {
      if (!jsonBody(req, res)) return
      const body = bodyOf(req, ['service', 'accountId', 'deviceAuth', 'usageOnly'])
      const accountId = accountIdOf(body, true) as string
      if (!knownIds().has(accountId)) {
        res.status(404).json({ error: 'unknown account' })
        return
      }
      // the browser step uses the account's profile: not while a login window is open, nor while accounts are being changed
      if (deps.logins.current() !== null || deps.accounts?.isChanging()) {
        res.status(409).json({ error: 'a login is in progress, finish it first' })
        return
      }
      answer(res, () => switches.start({ service: body.service, accountId, deviceAuth: body.deviceAuth, usageOnly: body.usageOnly }), 202)
    }))
    app.get('/v1/switch/:id', handler(logger, (req, res) => {
      const id = switchId(req)
      answer(res, () => switches.get(id))
    }))
    app.post('/v1/switch/:id/code', handler(logger, (req, res) => {
      if (!jsonBody(req, res)) return
      const id = switchId(req)
      const body = bodyOf(req, ['code'])
      answer(res, () => switches.submitCode(id, body.code))
    }))
    app.post('/v1/switch/:id/callback', handler(logger, async (req, res) => {
      if (!jsonBody(req, res)) return
      const id = switchId(req)
      const body = bodyOf(req, ['address'])
      try { res.json(await switches.submitCallback(id, body.address)) }
      catch (e) { answer(res, () => { throw e }) }
    }))
    app.post('/v1/switch/:id/window', handler(logger, (req, res) => {
      const id = switchId(req)
      answer(res, () => switches.showWindow(id))
    }))
    app.post('/v1/switch/:id/cancel', handler(logger, async (req, res) => {
      const id = switchId(req)
      let view: ReturnType<SwitchManager['cancel']>
      try {
        view = switches.cancel(id)
      } catch (e) {
        answer(res, () => { throw e })
        return
      }
      // The cancel aborted the browser step; also clear the account's browser session if it is still marked active (a leftover of an
      // earlier hung switch, or this one still winding down), and answer once the flag is down.
      if (!switches.active()) await deps.runtimeFor(view.accountId)?.provider.cancelSession?.()
      res.json(view)
    }))
  }

  // Unknown routes and body-parser errors (bad JSON, too large) get a fixed body: never a stack trace or an HTML page.
  app.use((_req: Request, res: Response) => {
    res.status(404).json({ error: 'not found' })
  })
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    const status = isRecord(err) && typeof err.status === 'number' && err.status >= 400 && err.status < 500 ? err.status : 500
    if (status === 500) logger?.error('request failed', { errorName: err instanceof Error ? err.name : 'unknown' })
    if (!res.headersSent) res.status(status).json({ error: status === 413 ? 'payload too large' : status === 500 ? 'internal error' : 'bad request' })
  })
}
