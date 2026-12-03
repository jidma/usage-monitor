// Complete only the loopback callback advertised by this CLI session. Never log an address, query, response or error.
import { get } from 'node:http'

export interface LocalCallback { port: string; pathname: string }

/** Require the literal host spellings, explicit port and no credentials/fragment; URL normalization must not widen this. */
function loopback(raw: string): URL | null {
  if (!/^http:\/\/(?:localhost|127\.0\.0\.1):[1-9][0-9]{0,4}\//.test(raw) || /[\s\\#]/.test(raw)) return null
  try {
    const url = new URL(raw)
    if (url.protocol !== 'http:' || !['localhost', '127.0.0.1'].includes(url.hostname) || url.username || url.password || url.hash) return null
    return url
  } catch { return null }
}

export function localCallback(signin: string | null): LocalCallback | null {
  if (!signin) return null
  try {
    const auth = new URL(signin), redirects = auth.searchParams.getAll('redirect_uri')
    if (redirects.length !== 1) return null
    const redirect = loopback(redirects[0])
    if (!redirect || redirect.search || !['/callback', '/auth/callback'].includes(redirect.pathname)) return null
    return { port: redirect.port || '80', pathname: redirect.pathname }
  } catch { return null }
}

/** Validate before network I/O; pin the connection to IPv4 loopback instead of resolving localhost. */
export function callbackPath(target: LocalCallback, raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.length > 4096) return null
  const url = loopback(raw.trim())
  if (!url || (url.port || '80') !== target.port || url.pathname !== target.pathname) return null
  if (url.searchParams.getAll('state').length > 1 || url.searchParams.getAll('code').length !== 1 || !url.searchParams.get('code')) return null
  // The CLI validates OAuth state. Preserve it verbatim: Codex also accepts a vendor onboarding suffix.
  return url.pathname + url.search
}

/** Codex waits for its local success page before exiting. Never follow external redirects or retain its query. */
function localSuccess(target: LocalCallback, location: string | undefined): boolean {
  if (!location) return false
  const raw = location.startsWith('/') ? `http://127.0.0.1:${target.port}${location}` : location
  const next = loopback(raw)
  return next !== null && (next.port || '80') === target.port && next.pathname === '/success'
}

/** No response content is exposed. At most one fixed /success GET on the same port; cancellation aborts both. */
export async function completeLocalCallback(target: LocalCallback, requestPath: string, signal: AbortSignal): Promise<void> {
  const deadline = Date.now() + 20_000
  const request = (pathname: string): Promise<{ status: number; location: string | undefined }> => new Promise((resolve, reject) => {
    const req = get({ hostname: '127.0.0.1', port: target.port, path: pathname, signal, agent: false, headers: { connection: 'close' } }, res => {
      res.resume()
      resolve({ status: res.statusCode ?? 0, location: res.headers.location })
    })
    const timer = setTimeout(() => req.destroy(new Error('callback failed')), Math.max(1, deadline - Date.now()))
    timer.unref()
    req.on('close', () => clearTimeout(timer))
    req.on('error', () => reject(new Error('callback failed')))
  })
  const first = await request(requestPath)
  if (first.status < 200 || first.status >= 400) throw new Error('callback failed')
  if (first.status >= 300 && localSuccess(target, first.location)) {
    // Credentials have already been saved by the CLI. Its success query can contain secrets; none are needed here.
    const last = await request('/success')
    if (last.status < 200 || last.status >= 300) throw new Error('callback failed')
  }
}
