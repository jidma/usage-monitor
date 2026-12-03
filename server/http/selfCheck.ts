// Fail closed: after the server is listening, prove that the auth middleware is really in front of the routes.
//
// The middleware is installed through the shared kit's `middleware` option. `servers/shared` is a separate package whose
// compiled `dist/` is NOT built by the monitor's own `tsc` (nor by rebuild.sh); a stale copy from before the option existed
// ignores it silently, and the server would then answer /v1/* and /mcp WITHOUT a token. So the monitor asks itself, with
// no credentials, and refuses to run unless it is told 401.

import { ConfigError } from '../config.js'

const PROBES: ReadonlyArray<{ method: 'GET' | 'POST'; path: string }> = [
  { method: 'GET', path: '/v1/snapshot' },
  { method: 'POST', path: '/v1/refresh' },
  { method: 'POST', path: '/mcp' }
]

export async function assertAuthEnforced(port: number, host = '127.0.0.1'): Promise<void> {
  const fail = (): never => {
    throw new ConfigError('the auth middleware is not active: stop the application and run npm start again')
  }
  for (const { method, path } of PROBES) {
    let status: number
    try {
      const res = await fetch(`http://${host}:${port}${path}`, {
        method,
        ...(method === 'POST' ? { headers: { 'content-type': 'application/json' }, body: '{}' } : {}),
        redirect: 'manual',
        signal: AbortSignal.timeout(5000)
      })
      status = res.status
      await res.body?.cancel()
    } catch {
      return fail()
    }
    if (status !== 401) return fail()
  }
}
