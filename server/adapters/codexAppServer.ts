// Codex usage from the official CLI (W2.83): `codex app-server` over stdio, four JSON-RPC messages, then the process is ended.
//
//   initialize -> initialized -> account/read -> account/rateLimits/read
//
// No thread, no turn, no login method is ever sent, so a read costs no model usage. The app-server sees only the login of the
// CODEX_HOME it is started with (no account selector exists): the caller decides which folder, and checks the account id that
// comes back before it attributes the figures to anyone. This file reads no token and no auth file; Codex does its own.
//
// One call = one short process (about a second). It is always ended: stdin closed, then SIGTERM to the process group, then SIGKILL
// after a grace period; a timeout does the same. Any odd reply (method missing, error, malformed line, wrong shape) is a plain
// `unavailable`: the card goes stale, nothing throws and nothing retries here.

import { spawnVendor, stopVendor } from '../standalone/vendorProcess.js'
import { spawn as nodeSpawn } from 'node:child_process'
import type { ChildProcessWithoutNullStreams, SpawnOptionsWithoutStdio } from 'node:child_process'
import type { ParsedSource } from '../scheduler/scheduler.js'
import { isObj, prop } from './sanitize.js'
import { accountIdOf, parseRateLimits } from './codexLimitsParse.js'

export type CodexReadResult =
  | { ok: true; /** the ChatGPT account the answer is about (never shown, logged or stored by this file) */ accountId: string; parsed: ParsedSource }
  | { ok: false; reason: 'no-login' | 'unavailable' | 'timeout' }

export const READ_TIMEOUT_MS = 15_000
const KILL_GRACE_MS = 3_000
const MAX_LINE = 1024 * 1024

type SpawnFn = (command: string, args: readonly string[], options: SpawnOptionsWithoutStdio) => ChildProcessWithoutNullStreams

export interface CodexAppServerDeps {
  spawn?: SpawnFn
  now?: () => Date
  timeoutMs?: number
  killGraceMs?: number
}

export interface CodexAppServer {
  /** Read once. `home` null = the CLI's own default folder (`~/.codex`); otherwise that folder is passed as CODEX_HOME. */
  read(input: { binary: string; home: string | null; env: Record<string, string> }): Promise<CodexReadResult>
  /** The monitor is stopping: end every process still running. */
  shutdown(): Promise<void>
}

// ── the process ─────────────────────────────────────────────────────────────────────────────────────────────────

export function createCodexAppServer(deps: CodexAppServerDeps = {}): CodexAppServer {
  const spawn: SpawnFn = deps.spawn ?? ((c, a, o) => spawnVendor(c, a, o))
  const now = deps.now ?? (() => new Date())
  const timeoutMs = deps.timeoutMs ?? READ_TIMEOUT_MS
  const grace = deps.killGraceMs ?? KILL_GRACE_MS
  const running = new Set<{ end(): Promise<void> }>()

  function read(input: { binary: string; home: string | null; env: Record<string, string> }): Promise<CodexReadResult> {
    return new Promise<CodexReadResult>((resolve) => {
      let child: ChildProcessWithoutNullStreams
      try {
        child = spawn(input.binary, ['app-server', '--listen', 'stdio://'], { env: { ...input.env, ...(input.home ? { CODEX_HOME: input.home } : {}) }, cwd: input.env.HOME, detached: true })
      } catch {
        resolve({ ok: false, reason: 'unavailable' })
        return
      }
      let settled = false
      let exited = false
      let buffer = ''
      let step: 'init' | 'account' | 'limits' = 'init'
      let accountId = ''
      let killTimer: ReturnType<typeof setTimeout> | undefined
      const exit = new Promise<void>((done) => {
        child.once('close', () => { exited = true; if (killTimer) clearTimeout(killTimer); done() })
        child.once('error', () => { exited = true; done() })
      })
      const signal = (sig: NodeJS.Signals): void => {
        if (process.platform === 'win32') { stopVendor(child, sig); return }
        const pid = child.pid
        try { if (pid) process.kill(-pid, sig); else child.kill(sig) } catch { try { child.kill(sig) } catch { /* already gone */ } }
      }
      const end = async (): Promise<void> => {
        try { child.stdin.end() } catch { /* closed */ }
        if (!exited) {
          signal('SIGTERM')
          killTimer = setTimeout(() => signal('SIGKILL'), grace)
          killTimer.unref?.()
        }
        await Promise.race([exit, new Promise<void>((r) => { const t = setTimeout(r, grace + 1500); t.unref?.() })])
      }
      const handle = { end }
      running.add(handle)
      const finish = (result: CodexReadResult): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        void end().finally(() => { running.delete(handle); resolve(result) })
      }
      const timer = setTimeout(() => finish({ ok: false, reason: 'timeout' }), timeoutMs)
      timer.unref?.()
      const send = (m: Record<string, unknown>): void => { try { child.stdin.write(`${JSON.stringify(m)}\n`) } catch { finish({ ok: false, reason: 'unavailable' }) } }
      const onMessage = (m: unknown): void => {
        if (!isObj(m) || typeof m.id !== 'number') return // notifications and anything else are ignored
        if (prop(m, 'error') !== undefined) { finish({ ok: false, reason: 'unavailable' }); return }
        if (m.id === 1 && step === 'init') {
          step = 'account'
          send({ method: 'initialized' })
          send({ id: 2, method: 'account/read', params: {} })
        } else if (m.id === 2 && step === 'account') {
          const a = accountIdOf(prop(m, 'result'))
          if (a.state === 'no-login') { finish({ ok: false, reason: 'no-login' }); return }
          if (a.state === 'unknown') { finish({ ok: false, reason: 'unavailable' }); return }
          accountId = a.accountId
          step = 'limits'
          send({ id: 3, method: 'account/rateLimits/read', params: {} })
        } else if (m.id === 3 && step === 'limits') {
          const result = prop(m, 'result')
          const claimed = isObj(result) ? prop(result, 'accountId') : undefined
          // The usage answer names its account too: when it does, it must be the account that account/read named.
          if (typeof claimed === 'string' && claimed !== accountId) { finish({ ok: false, reason: 'unavailable' }); return }
          const parsed = parseRateLimits(result, now())
          finish(parsed ? { ok: true, accountId, parsed } : { ok: false, reason: 'unavailable' })
        }
      }
      child.stdout.on('data', (chunk: Buffer | string) => {
        if (settled) return
        buffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8')
        if (buffer.length > MAX_LINE * 4) { finish({ ok: false, reason: 'unavailable' }); return }
        let nl: number
        while ((nl = buffer.indexOf('\n')) >= 0 && !settled) {
          const line = buffer.slice(0, nl).trim()
          buffer = buffer.slice(nl + 1)
          if (line === '' || line.length > MAX_LINE) continue
          let m: unknown
          try { m = JSON.parse(line) } catch { continue }
          onMessage(m)
        }
      })
      child.stderr.on('data', () => undefined) // never logged: the CLI may print paths
      child.stdin.on('error', () => undefined)
      child.once('error', () => finish({ ok: false, reason: 'unavailable' }))
      child.once('close', () => finish({ ok: false, reason: 'unavailable' }))
      send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'usage-monitor', version: '0.1.0' } } })
    })
  }

  return { read, async shutdown() { await Promise.all([...running].map((r) => r.end())) } }
}
