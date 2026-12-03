// Passive metadata from the EXISTING navigation only. Never navigates, fetches, reads a body/header or changes policy.
import type { Page, Request, Response } from 'playwright-core'
import type { LandingResponseDiagnostic } from '../model/fetchDiagnostic.js'

export const MAX_LANDING_HOP = 8

export function observeLandingResponse(page: Page, landingUrl: string): { fields(): LandingResponseDiagnostic; stop(): void } {
  let active = true, root: Request | undefined, last: Request | undefined
  let state: 'unavailable' | 'ambiguous' | 'hop-limit' = 'unavailable'
  let observed: { status: number; hop: number; request: Request } | undefined
  const hops = new Map<Request, number>()
  const mainNavigation = (request: Request): boolean => request.isNavigationRequest() && request.frame() === page.mainFrame()
  function requestSeen(request: Request): void {
    if (!active || state !== 'unavailable') return
    try {
      if (!mainNavigation(request) || hops.has(request)) return
      const from = request.redirectedFrom()
      if (!root) {
        if (from || request.url() !== landingUrl) return
        root = last = request; hops.set(request, 0); return
      }
      const previousHop = from ? hops.get(from) : undefined
      if (previousHop === undefined) {
        // Another main-frame navigation conflicts with this one. Never attribute its response to our goto.
        state = 'ambiguous'; observed = undefined; return
      }
      if (from !== last) { state = 'ambiguous'; observed = undefined; return }
      if (previousHop >= MAX_LANDING_HOP) { state = 'hop-limit'; observed = undefined; return }
      hops.set(request, previousHop + 1); last = request
    } catch { if (root) { state = 'ambiguous'; observed = undefined } }
  }
  function responseSeen(response: Response): void {
    if (!active || state !== 'unavailable') return
    try {
      const request = response.request(), hop = hops.get(request)
      if (hop === undefined || !mainNavigation(request)) return
      const status = response.status()
      if (!Number.isInteger(status) || status < 100 || status > 599) return
      if (!observed || hop > observed.hop) observed = { status, hop, request }
      else if (hop === observed.hop && status !== observed.status) { state = 'ambiguous'; observed = undefined }
    } catch { /* An unavailable event does not supply a status. */ }
  }
  function stop(): void {
    active = false
    try { page.off('request', requestSeen) } catch { /* Existing owned-page cleanup remains the final bound. */ }
    try { page.off('response', responseSeen) } catch { /* Inactive listeners cannot consume late events. */ }
    hops.clear(); root = last = undefined; observed = undefined
  }
  try {
    page.on('request', requestSeen)
    page.on('response', responseSeen)
  } catch { stop() }
  return {
    fields: () => {
      if (state !== 'unavailable') return { landingResponse: state }
      const lastHop = last ? hops.get(last) : undefined
      if (!active || !observed || lastHop === undefined) return { landingResponse: 'unavailable' }
      return { landingResponse: 'observed', landingStatus: observed.status, landingStatusHop: observed.hop, landingRequestHop: lastHop, landingStatusMatchesLastRequest: observed.request === last }
    },
    stop
  }
}
