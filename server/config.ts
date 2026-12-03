import {readPlanMap,readPlanRefs,defaultPlanMap} from './model/plans.js'
import type {PlanMap,PlanRefs} from './model/plans.js'
// Paths, the accounts.json loader/validator, the settings defaults and the bearer-token loader (architecture §5, §11).
//
//   <home> = $USAGE_MONITOR_HOME, else <repo>/workspace/usage-monitor      (accounts.json, profiles/, state/, history/)
//   token  = $USAGE_MONITOR_AUTH,  else <repo>/workspace/usage-monitor-auth/credentials.json   ({"apiKey":"<hex>"})
//
// The token file has the same shape the hub's own `readBearerToken` reads (`{apiKey}`), so the hub can forward it
// unchanged. Errors NEVER carry file content: a missing or malformed token file stops the start with a fixed message.
// The runtime must not import `scripts/` (guard test), so the home resolution is repeated here.

import { chmodSync, closeSync, copyFileSync, existsSync, fsyncSync, openSync, readFileSync, renameSync, rmSync, writeSync } from 'node:fs'
import path from 'node:path'
import { DEFAULT_ACTIVE_SETTINGS } from './accounts/localIdentity.js'
import type { ActiveSettings } from './accounts/localIdentity.js'
import { accountLabel } from './accounts/label.js'
import { MAX_NOTES_LENGTH, cleanNotes } from './accounts/notes.js'
import type { SourceKind } from './model/snapshot.js'

/** The account id rule (architecture §11): lower-case letters, digits and dashes, 1-32 characters. */
export const ACCOUNT_ID = /^[a-z0-9-]{1,32}$/
export const isAccountId = (value: unknown): value is string => typeof value === 'string' && ACCOUNT_ID.test(value)

export const DEFAULT_PORT = 3081
export const SOURCES: readonly SourceKind[] = ['claude', 'codex']
export const MAX_ACCOUNTS = 10
const MIN_TOKEN_LENGTH = 32

export interface AccountEntry {
  planRefs?: PlanRefs
  id: string
  label: string
  sources: SourceKind[]
  /** Optional plain-text usage notes (W2.19), echoed to agents as advice; nothing enforces them. Absent = none. */
  notes?: string
}

/** What accounts.json says per account since W2.7: `"sources": {"claude": true, "codex": false}` (at least one true). */
export interface SourceFlags {
  claude: boolean
  codex: boolean
}

export const flagsOf = (sources: readonly SourceKind[]): SourceFlags => ({ claude: sources.includes('claude'), codex: sources.includes('codex') })
export const sourcesOfFlags = (flags: SourceFlags): SourceKind[] => SOURCES.filter((s) => flags[s])

/** An account's sources from the file: the object form, or the older list form (`["claude","codex"]`). null = not valid. */
export function readSources(raw: unknown): { sources: SourceKind[]; legacy: boolean } | null {
  if (Array.isArray(raw)) {
    if (raw.length === 0 || raw.some((s) => s !== 'claude' && s !== 'codex') || new Set(raw).size !== raw.length) return null
    return { sources: SOURCES.filter((s) => raw.includes(s)), legacy: true }
  }
  if (isRecord(raw)) {
    const keys = Object.keys(raw)
    if (keys.length === 0 || keys.some((k) => k !== 'claude' && k !== 'codex') || keys.some((k) => typeof raw[k] !== 'boolean')) return null
    const sources = SOURCES.filter((s) => raw[s] === true)
    return sources.length === 0 ? null : { sources, legacy: false }
  }
  return null
}

export interface MonitorSettings {
  planMap?: PlanMap
  intervalSec: number
  jitterSec: number
  highPercent: number
  historyDays: number
  /** The "in use on this computer" marker: per-tool on/off (the kill switches) and which local files hold the logins. */
  activeOnThisMac?: ActiveSettings
}

export const DEFAULT_SETTINGS: MonitorSettings = { intervalSec: 300, jitterSec: 30, highPercent: 80, historyDays: 30, activeOnThisMac: DEFAULT_ACTIVE_SETTINGS, planMap:defaultPlanMap() }

const FILE_PATH = /^(?:~\/|\/)[^\0\r\n]{1,200}$/

function activeSettings(value: unknown): ActiveSettings {
  if (value === undefined) return { ...DEFAULT_ACTIVE_SETTINGS, claudeConfigFiles: [...DEFAULT_ACTIVE_SETTINGS.claudeConfigFiles] }
  if (!isRecord(value)) throw new ConfigError('settings.activeOnThisMac must be an object')
  const flag = (v: unknown, name: string, fallback: boolean): boolean => {
    if (v === undefined) return fallback
    if (typeof v !== 'boolean') throw new ConfigError(`settings.activeOnThisMac.${name} must be true or false`)
    return v
  }
  const files = value.claudeConfigFiles
  if (files !== undefined && (!Array.isArray(files) || files.length === 0 || files.length > 5 || files.some((f) => typeof f !== 'string' || !FILE_PATH.test(f)))) {
    throw new ConfigError('settings.activeOnThisMac.claudeConfigFiles must be 1-5 absolute or ~/ paths')
  }
  if (value.codexAuthFile !== undefined && (typeof value.codexAuthFile !== 'string' || !FILE_PATH.test(value.codexAuthFile))) {
    throw new ConfigError('settings.activeOnThisMac.codexAuthFile must be an absolute or ~/ path')
  }
  return {
    claudeCode: flag(value.claudeCode, 'claudeCode', true),
    codex: flag(value.codex, 'codex', true),
    claudeConfigFiles: (files as string[] | undefined) ?? [...DEFAULT_ACTIVE_SETTINGS.claudeConfigFiles],
    codexAuthFile: (value.codexAuthFile as string | undefined) ?? DEFAULT_ACTIVE_SETTINGS.codexAuthFile
  }
}

export interface MonitorConfig {
  port: number
  home: string
  authPath: string
  accounts: AccountEntry[]
  settings: MonitorSettings
  /** false = the scheduler is created but never started (USAGE_MONITOR_SCHEDULER=off); manual refresh still works. */
  schedulerEnabled: boolean
  /** One-line, fixed-vocabulary notes for the log (e.g. an ignored settings key). */
  warnings: string[]
}

/** A configuration problem with a message that is safe to print (no file content, no secret). */
export class ConfigError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ConfigError'
  }
}

/** `<repo>/workspace` from the directory of this module (`src/` or `dist/`, both one below the package root). */
function workspaceDir(moduleDir: string): string {
  return path.resolve(moduleDir, '..', '..', '..', 'workspace')
}

export function resolveHome(env: Record<string, string | undefined>, moduleDir: string): string {
  const override = env.USAGE_MONITOR_HOME
  return override ? path.resolve(override) : path.join(workspaceDir(moduleDir), 'usage-monitor')
}

export function resolveAuthPath(env: Record<string, string | undefined>, moduleDir: string): string {
  const override = env.USAGE_MONITOR_AUTH
  return override ? path.resolve(override) : path.join(workspaceDir(moduleDir), 'usage-monitor-auth', 'credentials.json')
}

function parsePort(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === '') return DEFAULT_PORT
  const port = Number(raw)
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new ConfigError('PORT must be an integer between 1 and 65535')
  return port
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

function numberIn(value: unknown, name: string, min: number, max: number, fallback: number): number {
  if (value === undefined) return fallback
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
    throw new ConfigError(`settings.${name} must be a number between ${min} and ${max}`)
  }
  return value
}

/** Validate a parsed accounts.json. Unknown settings keys are ignored with ONE warning (architecture §5). */
export function parseAccounts(doc: unknown): { accounts: AccountEntry[]; settings: MonitorSettings; warnings: string[]; legacySources: boolean } {
  if (!isRecord(doc)) throw new ConfigError('accounts.json must be a JSON object')
  const list = doc.accounts
  if (!Array.isArray(list) || list.length > MAX_ACCOUNTS) {
    throw new ConfigError(`accounts.json: "accounts" must be a list of 0 to ${MAX_ACCOUNTS} accounts`)
  }
  const rawMap=isRecord(doc.settings)?doc.settings.planMap:undefined
  const planMap=readPlanMap(rawMap)
  if(!planMap)throw new ConfigError('settings.planMap is invalid: rows need provider, id, name, price, multiplier, confidence and source; base multiplier must be 1')
  const seen = new Set<string>()
  let legacySources = false
  const accounts: AccountEntry[] = list.map((raw, i) => {
    if (!isRecord(raw)) throw new ConfigError(`accounts.json: account #${i + 1} must be an object`)
    if (!isAccountId(raw.id)) throw new ConfigError(`accounts.json: account #${i + 1} has an invalid id (a-z, 0-9, dash; 1-32 characters)`)
    if (seen.has(raw.id)) throw new ConfigError(`accounts.json: duplicate account id "${raw.id}"`)
    seen.add(raw.id)
    if (accountLabel(raw.label) === null) throw new ConfigError(`accounts.json: account "${raw.id}" needs a label of 1-40 characters (letters, digits, spaces and . , : ( ) ' / + & _ -)`)
    const sources = readSources(raw.sources)
    if (sources === null) {
      throw new ConfigError(`accounts.json: account "${raw.id}" needs "sources": {"claude": true|false, "codex": true|false} with at least one true`)
    }
    if (sources.legacy) legacySources = true
    // Optional since W2.19; an account without "notes" loads as before. A note that is not text, is over 2000 characters or holds a
    // link, an address, an id or a credential stops the start with a fixed message (never the note itself), like a bad label.
    const notes = cleanNotes(raw.notes)
    if (!notes.ok) throw new ConfigError(`accounts.json: account "${raw.id}" has invalid "notes": plain text of at most ${MAX_NOTES_LENGTH} characters, with no links, email addresses, ids or credentials`)
    const planRefs=readPlanRefs(raw.planRefs,planMap)
    if(!planRefs)throw new ConfigError('account planRefs must name rows of the matching provider')
    return { ...(raw.planRefs===undefined?{}:{planRefs}), id: raw.id, label: accountLabel(raw.label) as string, sources: sources.sources, ...(notes.notes === undefined ? {} : { notes: notes.notes }) }
  })

  const warnings: string[] = []
  const rawSettings = doc.settings
  if (rawSettings !== undefined && !isRecord(rawSettings)) throw new ConfigError('accounts.json: "settings" must be an object')
  const s = isRecord(rawSettings) ? rawSettings : {}
  const settings: MonitorSettings = {
    planMap,
    intervalSec: numberIn(s.intervalSec, 'intervalSec', 60, 86_400, DEFAULT_SETTINGS.intervalSec),
    jitterSec: numberIn(s.jitterSec, 'jitterSec', 0, 600, DEFAULT_SETTINGS.jitterSec),
    highPercent: numberIn(s.highPercent, 'highPercent', 1, 100, DEFAULT_SETTINGS.highPercent),
    historyDays: Math.floor(numberIn(s.historyDays, 'historyDays', 1, 365, DEFAULT_SETTINGS.historyDays)),
    activeOnThisMac: activeSettings(s.activeOnThisMac)
  }
  if (Object.keys(s).some((k) => !Object.hasOwn(DEFAULT_SETTINGS, k))) warnings.push('accounts.json: unknown settings keys were ignored')
  return { accounts, settings, warnings, legacySources }
}

export function loadAccounts(file: string): { accounts: AccountEntry[]; settings: MonitorSettings; warnings: string[]; legacySources: boolean } {
  let text: string
  try {
    text = readFileSync(file, 'utf8')
  } catch {
    throw new ConfigError(`accounts.json not found or unreadable at ${file}; copy servers/usage-monitor/accounts.example.json there and edit it`)
  }
  let doc: unknown
  try {
    doc = JSON.parse(text)
  } catch {
    throw new ConfigError('accounts.json is not valid JSON')
  }
  return parseAccounts(doc)
}

/**
 * Rewrite the older list form of every account's `sources` into the object form, atomically (a temp file in the same
 * directory, mode 0600, flushed, then a rename). Everything else in the file (settings, retired ids, unknown keys) stays as
 * it is. The first time, the old file is kept next to it as `accounts.json.before-sources-object` (mode 0600), so a rollback
 * to a build that only reads the list form has the file it needs. A file with no list-form account is not touched.
 * Returns whether the file was rewritten.
 */
export function migrateAccountsFile(file: string): boolean {
  let text: string
  try {
    text = readFileSync(file, 'utf8')
  } catch {
    return false
  }
  let doc: unknown
  try {
    doc = JSON.parse(text)
  } catch {
    return false
  }
  if (!isRecord(doc) || !Array.isArray(doc.accounts)) return false
  let changed = false
  const accounts = doc.accounts.map((a: unknown) => {
    if (!isRecord(a)) return a
    const read = readSources(a.sources)
    if (read === null || !read.legacy) return a
    changed = true
    return { ...a, sources: flagsOf(read.sources) }
  })
  if (!changed) return false
  const backup = `${file}.before-sources-object`
  if (!existsSync(backup)) {
    copyFileSync(file, backup)
    chmodSync(backup, 0o600)
  }
  const temp = path.join(path.dirname(file), `.accounts-migrate-${process.pid}-${Math.random().toString(36).slice(2, 10)}.tmp`)
  let fd = -1
  try {
    fd = openSync(temp, 'wx', 0o600)
    writeSync(fd, `${JSON.stringify({ ...doc, accounts }, null, 2)}\n`)
    fsyncSync(fd)
    closeSync(fd)
    fd = -1
    renameSync(temp, file)
  } catch (error) {
    if (fd >= 0) closeSync(fd)
    rmSync(temp, { force: true })
    throw error
  }
  return true
}

/**
 * Read the bearer token (`{"apiKey":"<hex>"}`). Refuses a missing, unreadable, malformed or short (< 32 characters)
 * token with a fixed message; the message never contains the file content.
 */
export function loadToken(file: string): string {
  let text: string
  try {
    text = readFileSync(file, 'utf8')
  } catch {
    throw new ConfigError(`bearer token file not found or unreadable at ${file}; it is created by init-workspace.sh (a JSON file {"apiKey":"<64 hex characters>"}, mode 0600)`)
  }
  let key: unknown
  try {
    key = (JSON.parse(text) as { apiKey?: unknown } | null)?.apiKey
  } catch {
    key = undefined
  }
  if (typeof key !== 'string' || key.length < MIN_TOKEN_LENGTH || key.length > 4096 || /[\s\x00-\x1f\x7f]/.test(key)) {
    throw new ConfigError(`bearer token file at ${file} is invalid: it must be {"apiKey":"<at least ${MIN_TOKEN_LENGTH} characters, no spaces>"}`)
  }
  return key
}

/** Everything the server needs, from the environment and the two files. Throws ConfigError with a printable message. */
export function loadConfig(env: Record<string, string | undefined>, moduleDir: string): MonitorConfig & { token: string } {
  const port = parsePort(env.PORT)
  const home = resolveHome(env, moduleDir)
  const authPath = resolveAuthPath(env, moduleDir)
  const token = loadToken(authPath)
  const file = path.join(home, 'accounts.json')
  let loaded = loadAccounts(file)
  let migrated = false
  if (loaded.legacySources) {
    try {
      migrated = migrateAccountsFile(file)
    } catch {
      throw new ConfigError('accounts.json could not be updated to the new sources form; nothing was changed')
    }
    if (migrated) loaded = loadAccounts(file)
  }
  const { accounts, settings, warnings } = loaded
  if (migrated) warnings.push('accounts.json: the sources of every account were rewritten in the new form')
  const scheduler = (env.USAGE_MONITOR_SCHEDULER ?? 'on').trim().toLowerCase()
  return { port, home, authPath, accounts, settings, schedulerEnabled: !['off', '0', 'false', 'no'].includes(scheduler), warnings, token }
}
