// The abort signal of the HTTP request a tool call arrived on: it aborts when the client goes away before the answer was sent (the
// connection closed, a proxy timed out). A long-running tool reads it with currentRequestSignal() and stops waiting for a caller that is
// gone. The HTTP kit (httpMcpServer.ts) sets it around every POST /mcp; outside a request (a unit test, a stdio server) there is none.

import { AsyncLocalStorage } from 'node:async_hooks'

const scope = new AsyncLocalStorage<AbortSignal>()

/** Run `fn` with `signal` as the current request signal (the HTTP kit does this for every POST /mcp). */
export function withRequestSignal<T>(signal: AbortSignal, fn: () => T): T {
  return scope.run(signal, fn)
}

/** The signal of the request the current tool call belongs to, or undefined when there is none. */
export function currentRequestSignal(): AbortSignal | undefined {
  return scope.getStore()
}
