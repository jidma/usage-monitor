import { browserFailureName } from '@usage-monitor/shared/browser/browser-failure.js'

// Fixed normal-log metadata only. No raw error, policy directive, URL, headers or body crosses this boundary.
const STAGES = ['landing', 'location', 'login-page', 'orgs', 'session', 'usage', 'credits', 'resets'] as const
export interface LandingResponseDiagnostic {
  landingResponse?: 'observed' | 'unavailable' | 'ambiguous' | 'hop-limit'
  landingStatus?: number
  landingStatusHop?: number
  landingRequestHop?: number
  landingStatusMatchesLastRequest?: boolean
}
export interface FetchDiagnostic extends LandingResponseDiagnostic {
  /** Richer fixed name only. Existing networkCode alone retains semantic classification. */
  navigationCode?: string
  failureStage?: typeof STAGES[number]
  httpStatus?: number
  /** An enforced connect-src violation for this exact request was observed in the page. Absence is inconclusive. */
  cspObserved?: true
}
export function safeFetchDiagnostic(raw: unknown): FetchDiagnostic {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const value = raw as Record<string, unknown>, out: FetchDiagnostic = {}
  if (typeof value.stage === 'string' && (STAGES as readonly string[]).includes(value.stage)) out.failureStage = value.stage as FetchDiagnostic['failureStage']
  if (typeof value.status === 'number' && Number.isInteger(value.status) && value.status >= 0 && value.status <= 599) out.httpStatus = value.status
  if (typeof value.navigationCode === 'string' && value.navigationCode !== 'UNKNOWN' && browserFailureName(value.navigationCode) === value.navigationCode) out.navigationCode = value.navigationCode
  if (value.cspObserved === true) out.cspObserved = true
  if (value.stage === 'landing') {
    if (value.landingResponse === 'unavailable' || value.landingResponse === 'ambiguous' || value.landingResponse === 'hop-limit') out.landingResponse = value.landingResponse
    const hop = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 8
    if (value.landingResponse === 'observed' && typeof value.landingStatus === 'number' && Number.isInteger(value.landingStatus) && value.landingStatus >= 100 && value.landingStatus <= 599 && hop(value.landingStatusHop) && hop(value.landingRequestHop) && value.landingStatusHop <= value.landingRequestHop && value.landingStatusMatchesLastRequest === (value.landingStatusHop === value.landingRequestHop)) {
      out.landingResponse = 'observed'; out.landingStatus = value.landingStatus; out.landingStatusHop = value.landingStatusHop; out.landingRequestHop = value.landingRequestHop; out.landingStatusMatchesLastRequest = value.landingStatusMatchesLastRequest
    }
  }
  return out
}
