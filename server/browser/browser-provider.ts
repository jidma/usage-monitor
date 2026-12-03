// Account browser orchestration: background work uses headless Playwright; manual sign-in uses
// plain Chrome under the same profile lease. Opening/closing a manual window never proves auth.
import { type AuthEvent, type AuthState, authTransition, isUsable } from './browser-auth.js'
import {
  OperationBlockedError,
  OperationTimeoutError,
  createKeyedSerializer,
  createTransitionBarrier
} from '@usage-monitor/shared/browser/browser-lease.js'
import {
  type JsonValue,
  type LoginOutcome,
  type TargetAdapter,
  type TargetRegistry,
  TargetNotAuthenticatedError,
  toStrictJson
} from '@usage-monitor/shared/browser/browser-target.js'
import { classifyBrowserOpFailure } from '@usage-monitor/shared/browser/browser-failure.js'
import type { PlainWindow } from './plainChrome.js'
import { type Logger } from '@usage-monitor/shared/browser/logger.js'
import { AbortedError, TimeLimitError, settleWithin, withTimeLimit } from './timeLimit.js'

type BrowserMode = 'none' | 'headless' | 'headful'

/** A target's current auth health: what the doctor's CheckResult was in project, reduced to the state itself. */
export interface TargetStatus {
  target: string
  label: string
  state: AuthState
}

/** The injected Playwright edge (real impl: browser-provider-io). It owns the Page/Context + the timing. */
export interface BrowserEdge {
  /** Launch the single headless persistent context (closing any current one first). */
  launch(mode: 'headless', signal?: AbortSignal): Promise<void>
  /** Close the current context gracefully. Idempotent (no-op if none open). */
  close(): Promise<void>
  /** Run the target's success probe on a freshly-leased page; resolves the boolean (read-only). */
  runProbe(adapter: TargetAdapter): Promise<boolean>
  /** Open only the requested target in plain Chrome; wait for process exit or panel Done/Cancel. */
  showLoginWindow(adapters: readonly TargetAdapter[], deadlineMs: number): Promise<LoginOutcome>
  /** Read-only strict headless check, for background diagnostics only. */
  verifyLogin(adapter: TargetAdapter): Promise<boolean>
  /**
   * Run a named target op on a leased page; returns JSON only (the Page never escapes — mediation). `key` is the
   * provider's per-key serialization key; same-key ops are already serialized by the provider, while DIFFERENT keys
   * keep their own (concurrent) pages.
   */
  runTargetOp(
    adapter: TargetAdapter,
    key: string,
    opName: string,
    args: JsonValue
  ): Promise<JsonValue>
  /**
   * "Switch": open a plain Chrome window and report its process lifetime; no page control. The caller
   * is the provider's `runSwitchSession`, which holds the account's lease around it. Optional so older fakes keep working.
   */
  openSessionWindow?(url: string, signal?: AbortSignal): Promise<PlainWindow>
  /** Process-exit fence, including a plain launch still awaiting its spawn event. */
  waitForSessionExit?(): Promise<void>
}

export interface BrowserProviderDeps {
  edge: BrowserEdge
  registry: TargetRegistry
  clock: () => string
  /** Manual window time box handed to the edge's showLoginWindow (default 10 min). */
  loginTimeoutMs?: number
  /** Legacy option, ignored: manual login never schedules a verify. */
  settleMs?: number
  /** Legacy option, ignored by manual login. */
  sleep?: (ms: number) => Promise<void>
  logger?: Logger
  /** How long a session's `open` (launch + first page) may take (default 120 s). */
  sessionOpenTimeoutMs?: number
  /** How long closing the browser may take, in the session, the login plan, suspend and shutdown (default 15 s). */
  closeTimeoutMs?: number
  /** After an abort, how long the session's run may take to wind down before the session is ended anyway (default 20 s). */
  abortGraceMs?: number
  /** Push a target's status to a listener whenever its auth state changes (untrusted: a throw is swallowed). */
  onStatus?: (status: TargetStatus) => void
}

/** The result of a mediated operation: a JSON value, or a typed reason it couldn't run. */
export type RunOpResult =
  | { ok: true; value: JsonValue }
  | {
      ok: false
      reason:
        | 'login-in-progress'
        | 'not-authenticated'
        | 'unknown-target'
        | 'invalid-json'
        | 'error'
      detail?: string
    }

export interface BrowserProvider {
  /** A target's current auth state (cached; no I/O). */
  status(target: string): TargetStatus
  /** Every target's current auth state, in registry order. */
  statuses(): TargetStatus[]
  /** Re-probe a target's auth health (read-only op) and return the updated status. */
  refresh(target: string): Promise<TargetStatus>
  /** Open one service in plain account Chrome. Legacy callers without a target open the first configured service. */
  openLogin(target?: string): Promise<TargetStatus[]>
  /** Await an in-flight login's completion (or return the current statuses if none). */
  waitForLogin(): Promise<TargetStatus[]>
  /** Run a named, mediated operation against a target (per-key serialized). JSON in / JSON out. */
  runOperation(target: string, key: string, opName: string, args: JsonValue): Promise<RunOpResult>
  /** Cold mode: drain in-flight ops, close the context, return to mode 'none'. Idempotent. */
  suspend(): Promise<void>
  /**
   * Close the context (best-effort). `final: true` = the process is stopping: from then on no login step launches
   * another browser (a manual login still waiting for the profile ends without opening its window).
   * Without it (the fetcher's abort of a hung fetch) the provider stays usable.
   */
  shutdown(options?: { final?: boolean }): Promise<void>
  /** True while this account's plain Chrome login window or a Switch session is in flight. */
  loginActive(): boolean
  /**
   * "Switch" (W2.20 v2): use THIS account's profile for the browser step of a CLI sign-in. It takes the account's lease (a barrier
   * transition: the in-flight fetches drain, new ones are refused, the scheduler skips the account because `loginActive()` is true),
   * lets `run` open plain Chrome through `open`, and ALWAYS closes the browser and releases the lease at the
   * end. Never a second Chrome on the profile: `open` relaunches the one context. Refused (SessionBusyError) while a login or another
   * session is in flight, and after a final shutdown.
   */
  runSwitchSession<T>(
    run: (session: SwitchSession) => Promise<T>,
    options?: { signal?: AbortSignal }
  ): Promise<T>
  /**
   * End the Switch session now, whatever state it is in (the cancel routes call this): abort it, close the browser and release
   * `loginActive()` within the abort grace even if its run hangs. True when a session was active, false when there was none.
   */
  cancelSession(): Promise<boolean>
}

/** What a Switch session's run can do: open the profile in plain Chrome, and learn when the session was aborted. */
export interface SwitchSession {
  open(url: string): Promise<PlainWindow>
  /** Aborted when the switch is cancelled, times out or fails, or the session is cancelled with `cancelSession()`. */
  readonly signal: AbortSignal
}

/** The account's browser is in use (a login window or another Switch session): the session did not start. */
export class SessionBusyError extends Error {
  constructor() {
    super('the account browser is busy')
    this.name = 'SessionBusyError'
  }
}

export function createBrowserProvider(deps: BrowserProviderDeps): BrowserProvider {
  const { edge, registry, logger } = deps
  const loginTimeoutMs = Math.max(1, deps.loginTimeoutMs ?? 600_000)
  const sessionOpenTimeoutMs = Math.max(1, deps.sessionOpenTimeoutMs ?? 120_000)
  const closeTimeoutMs = Math.max(1, deps.closeTimeoutMs ?? 20_000 /* above the worst plain-Chrome close: 15 s grace + 3 s group kill */)
  const abortGraceMs = Math.max(1, deps.abortGraceMs ?? 20_000)
  const barrier = createTransitionBarrier()
  const serializer = createKeyedSerializer()
  const authByTarget = new Map<string, AuthState>()
  let mode: BrowserMode = 'none'
  let headlessLaunch: Promise<void> | null = null
  // The in-flight login. ONE account ⇒ one shared context ⇒ at most one login at a time (a second call dedups to it).
  let inFlightLogin: Promise<TargetStatus[]> | null = null
  // The in-flight Switch session (set synchronously, before the barrier has drained, so the scheduler already skips the account).
  let sessionActive = false
  // The active session's abort handle and its end (settled when `sessionActive` has been reset): for cancelSession().
  let sessionAbort: AbortController | null = null
  let sessionEnded: Promise<void> = Promise.resolve()
  // Set by a FINAL shutdown. Checked before every browser launch of the login plan.
  let stopping = false

  /** Close the browser, never throws and never waits longer than the close limit. `onError`: told when the close itself failed. */
  async function closeEdge(onError?: (e: unknown) => void): Promise<void> {
    const closing = (async () => edge.close())().catch((e: unknown) => onError?.(e))
    if (!(await settleWithin(closing, closeTimeoutMs))) logger?.warn('browser close timed out', { category: 'timeout' })
  }

  const adapters = (): TargetAdapter[] =>
    registry.ids().flatMap((id) => {
      const a = registry.get(id)
      return a ? [a] : []
    })
  const stateOf = (target: string): AuthState => authByTarget.get(target) ?? 'unknown'
  const resultOf = (a: TargetAdapter): TargetStatus => ({ target: a.id, label: a.label, state: stateOf(a.id) })
  const unknownTargetResult = (target: string): TargetStatus => ({ target, label: target, state: 'unknown' })
  // A not-usable target reports WHY: a login-in-progress is a distinct, retry-soon reason vs needs-login.
  const notAuthenticated = (target: string): RunOpResult => ({
    ok: false,
    reason: stateOf(target) === 'login-in-progress' ? 'login-in-progress' : 'not-authenticated'
  })

  function drive(a: TargetAdapter, event: AuthEvent): void {
    const next = authTransition(stateOf(a.id), event)
    authByTarget.set(a.id, next)
    logger?.info('browser auth state', { target: a.id, event: event.kind, state: next })
    // onStatus is an UNTRUSTED app listener. A throw here must NOT break the engine — it would otherwise reject
    // open_login or abort the safe-failure path.
    try {
      deps.onStatus?.(resultOf(a))
    } catch (e) {
      logger?.warn('browser onStatus listener threw — ignoring', { target: a.id, errorName: errorName(e) })
    }
  }

  function status(target: string): TargetStatus {
    const a = registry.get(target)
    return a ? resultOf(a) : unknownTargetResult(target)
  }

  // Lazy, memoized headless launch — concurrent ops share one launch. Only ever called inside runOp
  // (never during a transition), so it can't race a context teardown. Headless is not a visible login.
  async function ensureHeadless(): Promise<void> {
    if (mode === 'headless') return
    if (!headlessLaunch) {
      headlessLaunch = (async () => {
        await edge.launch('headless')
        mode = 'headless'
      })().finally(() => {
        headlessLaunch = null
      })
    }
    await headlessLaunch
  }

  // READ-ONLY re-probe: is the session live RIGHT NOW (no driving). A runOp (concurrent with ops).
  async function refresh(target: string): Promise<TargetStatus> {
    const a = registry.get(target)
    if (!a) return unknownTargetResult(target)
    try {
      return await barrier.runOp(async () => {
        await ensureHeadless()
        let probedOk: boolean
        try {
          probedOk = await edge.runProbe(a)
        } catch (e) {
          // C-036 item 5: distinguish "the target was unreachable" (network/DNS/TLS) from a genuine
          // not-authenticated. `category` is a safe label.
          logger?.warn('browser probe threw — treating as not authenticated', {
            target,
            category: classifyBrowserOpFailure(e),
            errorName: errorName(e)
          })
          probedOk = false
        }
        drive(a, probedOk ? { kind: 'probe-ok' } : { kind: 'probe-fail' })
        return resultOf(a)
      })
    } catch (e) {
      if (e instanceof OperationBlockedError) return resultOf(a) // login-in-progress — don't probe
      logger?.warn('browser refresh failed', {
        target,
        category: classifyBrowserOpFailure(e),
        errorName: errorName(e)
      })
      return resultOf(a)
    }
  }

  function openLogin(target?: string): Promise<TargetStatus[]> {
    if (inFlightLogin) return inFlightLogin
    if (stopping || sessionActive) return Promise.reject(new SessionBusyError())
    const selected = target === undefined ? adapters()[0] : registry.get(target)
    if (!selected) return Promise.reject(new Error('unknown login target'))
    // Set the latch synchronously: the scheduler skips this profile even while existing ops drain.
    const promise = barrier.transition(async () => {
      drive(selected, { kind: 'login-start' })
      try {
        await closeEdge() // release an existing background context, without launching any check
        mode = 'none'
        if (!stopping) await edge.showLoginWindow([selected], loginTimeoutMs)
      } catch (error) {
        logger?.error('manual login window failed', { errorName: errorName(error) })
      } finally {
        await closeEdge()
        await edge.waitForSessionExit?.() // keep refresh paused until Chrome really releases the profile
        mode = 'none'
        // Re-probe on the next ordinary fetch, without checking around the manual window.
        authByTarget.set(selected.id, 'unknown')
        try { deps.onStatus?.(resultOf(selected)) } catch { /* listener cannot hold the lease */ }
      }
      return adapters().map(resultOf)
    }).finally(() => { inFlightLogin = null })
    inFlightLogin = promise
    return promise
  }

  async function runSwitchSession<T>(run: (session: SwitchSession) => Promise<T>, options: { signal?: AbortSignal } = {}): Promise<T> {
    if (stopping) throw new Error('browser provider is stopping')
    if (inFlightLogin || sessionActive || !edge.openSessionWindow) throw new SessionBusyError()
    if (options.signal?.aborted) throw new AbortedError() // cancelled before it started: nothing to take, nothing to release
    sessionActive = true
    const controller = new AbortController()
    sessionAbort = controller
    let sessionDone!: () => void
    sessionEnded = new Promise<void>((r) => { sessionDone = r })
    // An abort of the caller's signal is an abort of the session.
    const forward = (): void => controller.abort()
    options.signal?.addEventListener('abort', forward, { once: true })
    // After an abort the run gets `abortGraceMs` to wind down; then the session ends anyway (the run is orphaned, not waited for).
    let graceTimer: ReturnType<typeof setTimeout> | undefined
    let giveUp!: (e: Error) => void
    const gaveUp = new Promise<never>((_, reject) => { giveUp = reject })
    gaveUp.catch(() => undefined)
    const onAbort = (): void => {
      graceTimer = setTimeout(() => giveUp(new TimeLimitError(abortGraceMs)), abortGraceMs)
      // Close NOW: this ends a launch that is still starting and the page work that is hung on the Chrome.
      void closeEdge()
    }
    controller.signal.addEventListener('abort', onAbort, { once: true })
    if (options.signal?.aborted) controller.abort() // aborted in the meantime (cannot happen synchronously; kept for safety)
    // The switch has priority over a fetch of this account: a fetch that is running is cut short (its browser is closed, its pages
    // fail fast and count out), instead of making the owner wait up to a whole operation deadline. The scheduler reports that source's
    // fetch as failed for one cycle; the next cycle fetches it again.
    if (barrier.inFlight() > 0) void closeEdge()
    let ownedWindow: PlainWindow | undefined
    const waitForOwnedExit = async (): Promise<void> => {
      if (ownedWindow) await ownedWindow.close().catch(() => undefined)
      await edge.waitForSessionExit?.()
      await ownedWindow?.closed // close timeout/abort grace never proves a real process has exited
    }
    const session: SwitchSession = {
      signal: controller.signal,
      open: async (url) => {
        if (stopping) throw new Error('browser provider is stopping')
        // Before EVERY launch: a cancelled session never starts a Chrome, headless or visible.
        if (controller.signal.aborted) throw new AbortedError()
        const opening = (edge.openSessionWindow as NonNullable<BrowserEdge['openSessionWindow']>)(url, controller.signal).then((window) => { ownedWindow = window; return window })
        let page: PlainWindow
        try {
          page = await withTimeLimit(opening, sessionOpenTimeoutMs, controller.signal)
        } catch (e) {
          // The launch did not answer in time: end it (a late Chrome is closed by the edge, not left open).
          if (e instanceof TimeLimitError) await closeEdge()
          throw e
        }
        if (controller.signal.aborted) throw new AbortedError() // cancelled while the page was opening: the finally below closes it
        mode = 'headful'
        return page
      }
    }
    let transition: Promise<T> | undefined
    try {
      transition = barrier.transition(async () => {
        try {
          // aborted while it waited for the in-flight operations to drain: the run never starts
          if (controller.signal.aborted) throw new AbortedError()
          // The run is raced against the give-up too: a run that hangs (and ignores the abort) must not hold the barrier for ever, or
          // every fetch of this account would be refused as "login-in-progress" and the next session could never start.
          await closeEdge() // release the headless context before plain Chrome owns this profile
          if (controller.signal.aborted) throw new AbortedError()
          return await Promise.race([run(session), gaveUp])
        } finally {
          await closeEdge() // the window / the headless Chrome ends with the session, whatever happened
          await waitForOwnedExit()
          mode = 'none'
        }
      })
      transition.catch(() => undefined) // if the session gave up on it, a late failure is not unhandled
      return await Promise.race([transition, gaveUp])
    } finally {
      await waitForOwnedExit()
      if (graceTimer) clearTimeout(graceTimer)
      options.signal?.removeEventListener('abort', forward)
      controller.signal.removeEventListener('abort', onAbort)
      sessionActive = false
      if (sessionAbort === controller) sessionAbort = null
      // cancelSession() waits for this: the barrier is free again (the run wound down and the browser was closed), not just the flag.
      // Bounded, so a transition that is stuck behind a hung drain cannot hold the cancel route.
      void settleWithin(transition ?? Promise.resolve(), closeTimeoutMs + 500).then(sessionDone)
    }
  }

  async function cancelSession(): Promise<boolean> {
    if (!sessionActive) return false
    sessionAbort?.abort()
    // wait until the flag is down (bounded by the grace in runSwitchSession), so the caller's answer is true to the state
    await settleWithin(sessionEnded, abortGraceMs + 1000)
    return true
  }

  async function waitForLogin(): Promise<TargetStatus[]> {
    return inFlightLogin ?? adapters().map(resultOf)
  }

  async function runOperation(
    target: string,
    key: string,
    opName: string,
    args: JsonValue
  ): Promise<RunOpResult> {
    const a = registry.get(target)
    if (!a) return { ok: false, reason: 'unknown-target' }
    // Auth gate. Safe WITHOUT a re-check inside the barrier: there is no `await` between this read and
    // entering barrier.runOp (nothing can interleave), and once counted in-flight a transition DRAINS
    // this op before it can close the context. So an op admitted here can't run against a torn-down context.
    if (!isUsable(stateOf(target))) return notAuthenticated(target)
    try {
      const value = await barrier.runOp(async () => {
        await ensureHeadless()
        return serializer.runExclusive(key, () => edge.runTargetOp(a, key, opName, args))
      })
      // RUNTIME mediation boundary (STRICT — B3-002): `JsonValue` is compile-time only, so a buggy/hostile
      // adapter could return a non-JSON value (a function, a cyclic-internal Playwright Page, a BigInt). The
      // strict validator REJECTS any non-JSON content with a typed reason instead of silently dropping/coercing
      // it (a silent drop would mask a leaked handle); on failure we refuse with a distinct `invalid-json`
      // reason so the broker/logs can tell "unserializable result" apart from "the op threw". Never leak the raw value.
      const strict = toStrictJson(value)
      if (!strict.ok) {
        logger?.warn('browser op returned a non-JSON value — refusing', {
          target,
          opName,
          reason: strict.reason
        })
        return {
          ok: false,
          reason: 'invalid-json',
          detail: `operation '${opName}' returned a non-JSON value`
        }
      }
      return { ok: true, value: strict.value }
    } catch (error) {
      if (error instanceof OperationBlockedError) return { ok: false, reason: 'login-in-progress' }
      // The op reached the edge but found the session unusable — e.g. the leased page could only land on the
      // login page, never an authenticated app page (B3-008 P1). Surface the SAME typed reason as the pre-op
      // auth-gate so the caller tells the user to re-auth (not a raw 401 / generic error).
      if (error instanceof TargetNotAuthenticatedError) {
        logger?.info('browser op found the target not authenticated', { target, opName })
        // Self-heal: the session is genuinely lapsed — drive the steady-state probe-fail so the state flips
        // authenticated→expired (a 'Log in' affordance) instead of staying green while every op keeps failing.
        drive(a, { kind: 'probe-fail' })
        return { ok: false, reason: 'not-authenticated' }
      }
      // The edge tore the leased page down on its deadline (B3-007) — the barrier has already decremented, so
      // a following login/suspend isn't wedged. Surface a typed, sanitized timeout failure.
      if (error instanceof OperationTimeoutError) {
        logger?.warn('browser op timed out — leased page torn down', {
          target,
          opName,
          deadlineMs: error.deadlineMs
        })
        return { ok: false, reason: 'error', detail: `operation '${opName}' timed out` }
      }
      // Sanitize — never leak Playwright page/DOM internals to the caller (mediation boundary). C-036 item 5:
      // tag the safe failure category so a target-unreachable (network) reads apart from a generic op failure.
      logger?.warn('browser op failed', {
        target,
        opName,
        category: classifyBrowserOpFailure(error),
        errorName: errorName(error)
      })
      return { ok: false, reason: 'error', detail: `operation '${opName}' failed` }
    }
  }

  // Cold mode: a TRANSITION, so in-flight ops drain first and ops arriving meanwhile reject-fast as login-in-progress.
  async function suspend(): Promise<void> {
    await barrier.transition(async () => {
      await closeEdge((e) => {
        logger?.warn('browser close failed during suspend', { errorName: errorName(e) })
      })
      mode = 'none'
    })
  }

  async function shutdown(options?: { final?: boolean }): Promise<void> {
    if (options?.final) {
      stopping = true
      sessionAbort?.abort() // a Switch session in flight ends with the process
    }
    await closeEdge()
    mode = 'none'
  }

  return {
    status,
    statuses: () => adapters().map(resultOf),
    refresh,
    openLogin,
    waitForLogin,
    runOperation,
    suspend,
    shutdown,
    loginActive: () => inFlightLogin !== null || sessionActive,
    runSwitchSession,
    cancelSession
  }
}

/** The error's NAME only (never its message: messages can carry URLs, bodies or ids). */
function errorName(e: unknown): string {
  return e instanceof Error ? e.name : typeof e
}
