// Copied from project-mcp-hub apps/hub/src/main/lib/browser-auth.ts @ 2728fcc9868af706cdb28d78c5349e2c410f1b6e; changes: none (verbatim, header line added)
// Per-target browser auth STATE MACHINE — PURE (B2-001).
//
// Auth health is per TARGET (not one global IdP boolean — spike 009B): each target owns its success
// probe; IdP cookies are diagnostic only. This module is the pure, total transition over a target's
// auth state; the provider drives events from the (injected) Playwright edge, and the doctor reads
// `status` from it. No I/O, no timers — the login time-box lives in the edge (see browser-provider).
//
// INVARIANTS (load-bearing — tested):
//  - `login-in-progress` is reachable ONLY via `login-start`, and ALWAYS exits: `login-success` →
//    authenticated; `login-fail`/`login-timeout` → login-required; `clear` → login-required. It can
//    never get stuck (a crashed/aborted login resolves to login-required — see the provider finally).
//  - The login PLAN's terminal probe is a DISTINCT event (`login-success`/`login-fail`), never the
//    steady-state `probe-ok`/`probe-fail` — so a probe that briefly fails mid-relaunch can't flip an
//    authenticating session to `expired`.
//  - `authenticated` + steady-state `probe-fail` → `expired` (the session lapsed).
//  - `clear` → `login-required` from ANY state (deterministic reset after a profile wipe).
//  - TOTAL: an illegal/stale event for the current state returns the SAME state (no throw, no drift),
//    mirroring remediation-state's "unknown step id → same ref" discipline.

/** A target's auth health (spike 009B / architecture v1.2 §6). */
export type AuthState =
  | 'unknown' // not yet probed (e.g. just after launch — status() re-probes)
  | 'login-required' // no session — the user must log in
  | 'login-in-progress' // a user-initiated headful login is running (browser ops are blocked)
  | 'expired' // was authenticated, the session lapsed — re-login (often silent via IdP cookies)
  | 'authenticated' // the target's success probe passed

/** Events that drive the machine. Steady-state probes vs the login-plan's terminal probe are distinct. */
export type AuthEvent =
  | { kind: 'probe-ok' } // a steady-state success probe passed
  | { kind: 'probe-fail' } // a steady-state success probe failed (not authed)
  | { kind: 'login-start' } // a user-initiated login began (provider entered the headful transition)
  | { kind: 'login-success' } // the login plan's terminal probe passed
  | { kind: 'login-fail' } // the login plan failed (error / probe never passed)
  | { kind: 'login-timeout' } // the login plan exceeded its (edge-enforced) time box
  | { kind: 'clear' } // clear_session — the profile was wiped

/** The pure, total transition. Illegal/stale events return the same state. */
export function authTransition(state: AuthState, event: AuthEvent): AuthState {
  switch (event.kind) {
    case 'clear':
      // A wiped profile always means "log in" — from any state.
      return 'login-required'
    case 'login-start':
      // A user-initiated login began. (A stale start while already mid-login lands on the same state.)
      return 'login-in-progress'
    case 'login-success':
      // Terminal probe of the login plan passed — only meaningful while logging in; else ignore.
      return state === 'login-in-progress' ? 'authenticated' : state
    case 'login-fail':
    case 'login-timeout':
      // The login plan ended without success — resolve to login-required (never stuck in-progress).
      return state === 'login-in-progress' ? 'login-required' : state
    case 'probe-ok':
      // A steady-state probe passed — ignored during a login transition (the plan owns that probe).
      return state === 'login-in-progress' ? state : 'authenticated'
    case 'probe-fail':
      // A steady-state probe failed: an authenticated session lapsed → expired; an unknown one needs
      // login; login-required/expired self-loop; ignored during a login transition.
      if (state === 'login-in-progress') return state
      if (state === 'authenticated') return 'expired'
      if (state === 'unknown') return 'login-required'
      return state // login-required / expired stay put
  }
}

/** Whether a target's auth state means it can serve browser-backed operations. Pure. */
export function isUsable(state: AuthState): boolean {
  return state === 'authenticated'
}
