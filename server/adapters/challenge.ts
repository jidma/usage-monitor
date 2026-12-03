// Cloudflare challenge detection (architecture §9). PURE. Moved from scripts/spikeLib.ts so the runtime does not
// import the spike. The engine never tries to solve a challenge: any hit becomes the category `bot-challenge`.

/** `text/html; charset=utf-8` -> `text/html`. Only a plain mime type is ever looked at. */
function mimeOnly(contentType: string | null | undefined): string | null {
  const match = /^\s*([a-z]+\/[a-z0-9.+-]+)/i.exec(contentType ?? '')
  return match ? match[1].toLowerCase() : null
}

export function isHtmlContentType(contentType: string | null | undefined): boolean {
  return mimeOnly(contentType) === 'text/html'
}

export interface ChallengeInput {
  status: number | null
  /** The value of the `cf-mitigated` response header, if any. */
  cfMitigated?: string | null
  contentType?: string | null
  /** The document title, only consulted for 403/503 HTML responses. */
  title?: string | null
}

/** A Cloudflare interstitial: the `cf-mitigated: challenge` header, or a 403/503 HTML page titled like a challenge. */
export function detectChallenge(input: ChallengeInput): boolean {
  if ((input.cfMitigated ?? '').toLowerCase() === 'challenge') return true
  if (input.status === 403 || input.status === 503) {
    return isHtmlContentType(input.contentType) && /just a moment|attention required/i.test(input.title ?? '')
  }
  return false
}
