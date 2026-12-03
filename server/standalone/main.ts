import path from 'node:path'
import os from 'node:os'
import { mkdirSync, existsSync, writeFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { spawn } from 'node:child_process'
import { startMonitor } from '../index.js'
import { DEFAULT_SETTINGS, loadConfig } from '../config.js'
const home = path.join(process.env.APPDATA ?? path.join(os.homedir(), '.config'), 'usage-monitor')
mkdirSync(home, { recursive: true, mode: 0o700 })
process.env.PORT = process.env.USAGE_MONITOR_PORT ?? '3181'
process.env.MCP_BIND_HOST = '127.0.0.1'
process.env.USAGE_MONITOR_HOME = home
process.env.USAGE_MONITOR_AUTH = path.join(home, 'admin-token.json')
process.env.USAGE_MONITOR_PUBLIC = path.join(path.dirname(process.argv[1]), 'public')
const create = (file: string, value: unknown): void => { if (!existsSync(file)) writeFileSync(file, JSON.stringify(value, null, 2) + '\n', { flag: 'wx', mode: 0o600 }) }
create(process.env.USAGE_MONITOR_AUTH, { apiKey: randomBytes(32).toString('hex') })
create(path.join(home, 'accounts.json'), { accounts: [], settings: DEFAULT_SETTINGS })
async function main(): Promise<void> {
  const monitor = await startMonitor(loadConfig(process.env, path.dirname(process.argv[1])))
  let stopping = false
  const stop = async () => { if (stopping) return; stopping = true; await monitor.close(); process.exit(0) }
  process.on('SIGINT', () => void stop())
  process.on('SIGTERM', () => void stop())
  const url = `http://127.0.0.1:${process.env.PORT}/`
  console.log(`Account usage: ${url}\nKeep this window open. Press Ctrl+C to stop.`)
  if (process.platform === 'win32' && process.env.USAGE_MONITOR_NO_OPEN !== '1') {
    const opener = spawn(process.env.ComSpec ?? 'cmd.exe', ['/d', '/c', 'start', '', url], { stdio: 'ignore', windowsHide: true })
    opener.on('error', () => console.log('Open the address above in your browser.'))
  }
}
main().catch(() => { console.error('Could not start. Check the port and the data folder permissions.'); process.exitCode = 1 })
