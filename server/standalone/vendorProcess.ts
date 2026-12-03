import { spawn, execFile } from 'node:child_process'
import type { ChildProcess, ChildProcessWithoutNullStreams, SpawnOptionsWithoutStdio } from 'node:child_process'
export function spawnVendor(command: string, args: readonly string[], options: SpawnOptionsWithoutStdio): ChildProcessWithoutNullStreams {
  if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(command)) {
    // Only resolved filenames and fixed vendor CLI arguments reach cmd.exe. Reject expansion/metacharacters.
    if (/["%!?^&|<>\r\n]/.test(command) || args.some(a => !['login', '--device-auth', 'app-server', '--listen', 'stdio://'].includes(a))) throw new Error('Unsupported CLI path')
    return spawn(process.env.ComSpec ?? 'cmd.exe', ['/d', '/s', '/c', `""${command}" ${args.join(' ')}"`], { ...options, detached: false, windowsVerbatimArguments: true, stdio: ['pipe', 'pipe', 'pipe'] }) as ChildProcessWithoutNullStreams
  }
  return spawn(command, [...args], { ...options, detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'pipe'] }) as ChildProcessWithoutNullStreams
}
export function stopVendor(child: ChildProcess, signal: NodeJS.Signals): void {
  if (process.platform === 'win32' && child.pid) {
    execFile('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }, () => {})
  } else {
    try { if (child.pid) process.kill(-child.pid, signal); else child.kill(signal) } catch { try { child.kill(signal) } catch {} }
  }
}
