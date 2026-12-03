import {readPlanRefs,defaultPlanMap} from '../model/plans.js'
import type {PlanRefs} from '../model/plans.js'
// Live account changes (architecture §5, piece "Add account"): add an account and edit one (label, Codex on/off) while the
// monitor runs, without a restart.
//
//  - The server picks the id (`account-N`, next free), never the caller. The label goes through the same display rules as
//    every other string (`text()`: charset, 40 characters, not id-shaped). Duplicate labels and an empty label are refused.
//  - Every change is SERIALISED: one at a time (a promise chain), and refused while a login window is open (409), because
//    adding or removing a source rebuilds what the login window shows. A login in turn refuses to start while a change is
//    running (`isChanging`). The scheduler is not locked: it swaps entries copy-on-write, so a cycle that is running keeps
//    the object it started the account with, and a source that is switched off while it is being fetched is ignored when
//    its result arrives.
//  - Order of an add: id -> profile directory (0700) -> accounts.json (atomic) -> runtime -> scheduler. If the file cannot be
//    written nothing is registered and the empty directory is removed. The new account starts as needs-login.
//  - Remove (the owner approved) deletes the account's saved sign-in, so it is fenced: only while that account has no login window
//    and no fetch running, the last account cannot be removed, and the profile path is verified (profileDir.ts) before anything
//    changes and again before deleting. History rows are left (they age out).

import { mkdir, chmod, rmdir } from 'node:fs/promises'
import path from 'node:path'
import type { Logger } from '@usage-monitor/shared/browser/logger.js'
import { MAX_ACCOUNTS, isAccountId } from '../config.js'
import { flagsOf } from '../config.js'
import type { AccountEntry, MonitorSettings, SourceFlags } from '../config.js'
import type { SourceKind } from '../model/snapshot.js'
import type { Scheduler } from '../scheduler/scheduler.js'
import { accountLabel, labelKey, MAX_LABEL_LENGTH } from './label.js'
import { cleanNotes, MAX_NOTES_LENGTH } from './notes.js'
import { readRetiredIds, writeAccountsFile } from './accountsFile.js'
import { checkProfileDir, deleteProfileDir } from './profileDir.js'
import type { AccountsFs } from './accountsFile.js'
import { realAccountsFs } from './accountsFile.js'
import type { AccountRuntime } from '../adapters/accountRuntime.js'

export { MAX_LABEL_LENGTH }

/** A refusal with a fixed, printable message and the HTTP status the admin route answers. */
export class AccountError extends Error {
  constructor(readonly status: 400 | 404 | 409, message: string) {
    super(message)
    this.name = 'AccountError'
  }
}

export const ACCOUNT_MESSAGES = {
  label: 'label must be 1-40 characters of letters, digits, spaces and simple punctuation',
  duplicate: 'an account with that label already exists',
  limit: 'the account limit is reached',
  login: 'a login is in progress, finish it first',
  unknown: 'unknown account',
  notes: `notes must be plain text of at most ${MAX_NOTES_LENGTH} characters, with no links, email addresses, ids or credentials`,
  planRefs: 'planRefs must name rows of the matching provider',
  empty: 'nothing to change',
  codex: 'codex must be true or false',
  sources: 'sources must be {"claude": true or false, "codex": true or false}',
  lastSource: 'an account needs at least one source',
  failed: 'the account could not be saved',
  fetching: 'a fetch for this account is running, try again in a moment',
  lastAccount: 'keep at least one account',
  profile: 'the saved sign-in folder is not where expected; nothing was removed'
} as const

export interface AccountView { id: string; label: string; sources: SourceFlags; /** null = no notes */ notes: string | null; planRefs?:PlanRefs }

/** What a caller may send for the sources: the flags object, or (older callers) just `codex`. */
export interface SourcesInput { sources?: unknown; codex?: unknown }
export interface RemovedView {
  id: string
  removed: true
  profileDeleted: boolean
  /** Set when the saved sign-in folder could not be deleted even after a retry: its name, to delete by hand. */
  leftoverProfile?: string
}

export interface AccountManager {
  add(input: { label: unknown; planRefs?:unknown; notes?: unknown } & SourcesInput): Promise<AccountView>
  /** `notes`: left out = unchanged; null or blank = remove the notes. */
  update(id: string, patch: { label?: unknown; planRefs?:unknown; notes?: unknown } & SourcesInput): Promise<AccountView>
  /** True while a change is being made: a login must not start meanwhile. */
  /** Remove an account: out of the scheduler and provider set, browser closed, accounts.json rewritten, profile deleted. */
  remove(id: string): Promise<RemovedView>
  isChanging(): boolean
  list(): AccountView[]
  /** The live accounts with their sources (for the marker's matcher). */
  entries(): AccountEntry[]
}

export interface AccountManagerDeps {
  /** `<home>/accounts.json` */
  file: string
  /** `<home>/profiles` */
  profilesDir: string
  /** The accounts as loaded at start (the manager owns the live list from here on). */
  accounts: readonly AccountEntry[]
  settings: MonitorSettings
  scheduler: Pick<Scheduler, 'addAccount' | 'updateAccount' | 'removeAccount' | 'isFetching'>
  runtimes: Map<string, AccountRuntime>
  /** Build the runtime of a NEW account (the real cold Playwright one, or a fake in tests). */
  createRuntime(account: AccountEntry): AccountRuntime
  /** Is a login window open (any account)? */
  loginOpen(): boolean
  /** Is THIS account's login window open? */
  loginOpenFor(accountId: string): boolean
  logger?: Logger
  fs?: AccountsFs
  /** Test seams: the profile deletion and the pause before its single retry. */
  deleteProfile?: (profilesDir: string, id: string) => Promise<boolean>
  sleep?: (ms: number) => Promise<void>
}

const view = (a: AccountEntry): AccountView => ({ id: a.id, label: a.label, sources: flagsOf(a.sources), ...(a.planRefs===undefined?{}:{planRefs:{...a.planRefs}}), notes: a.notes ?? null })
const copy = (a: AccountEntry): AccountEntry => ({ id: a.id, label: a.label, sources: [...a.sources], ...(a.planRefs===undefined?{}:{planRefs:{...a.planRefs}}), ...(a.notes === undefined ? {} : { notes: a.notes }) })

/**
 * The sources a request asks for. `sources` is {claude?, codex?} (booleans); a flag left out keeps `current` (an edit) or is
 * claude on / codex off (a new account). The older `codex: boolean` alone still works. null = the request says nothing about
 * sources. At least one source must stay on.
 */
function requestedSources(input: SourcesInput, current: readonly SourceKind[] | null): SourceKind[] | null {
  const base = flagsOf(current ?? ['claude'])
  if (input.sources !== undefined) {
    const raw = input.sources
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new AccountError(400, ACCOUNT_MESSAGES.sources)
    const flags: SourceFlags = { ...base }
    for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
      if ((key !== 'claude' && key !== 'codex') || typeof value !== 'boolean') throw new AccountError(400, ACCOUNT_MESSAGES.sources)
      flags[key] = value
    }
    return pick(flags)
  }
  if (input.codex !== undefined) {
    if (typeof input.codex !== 'boolean') throw new AccountError(400, ACCOUNT_MESSAGES.codex)
    return pick({ ...base, codex: input.codex })
  }
  return null
}

function pick(flags: SourceFlags): SourceKind[] {
  const sources = (['claude', 'codex'] as const).filter((s) => flags[s])
  if (sources.length === 0) throw new AccountError(400, ACCOUNT_MESSAGES.lastSource)
  return sources
}

export function createAccountManager(deps: AccountManagerDeps): AccountManager {
  const accounts: AccountEntry[] = deps.accounts.map(copy)
  const fs = deps.fs ?? realAccountsFs
  let chain: Promise<unknown> = Promise.resolve()
  let changing = 0

  /** Run `fn` after every earlier change; its outcome (or error) is returned to its own caller only. */
  function serialised<T>(fn: () => Promise<T>): Promise<T> {
    changing++
    const run = chain.then(fn)
    chain = run.then(() => undefined, () => undefined).finally(() => { changing-- })
    return run
  }

  function cleanLabel(raw: unknown, except?: string): string {
    const label = accountLabel(raw)
    if (label === null) throw new AccountError(400, ACCOUNT_MESSAGES.label)
    const same = labelKey(label)
    if (accounts.some((a) => a.id !== except && labelKey(a.label) === same)) throw new AccountError(409, ACCOUNT_MESSAGES.duplicate)
    return label
  }

  function cleanNotesArg(raw: unknown): string | undefined {
    const result = cleanNotes(raw)
    if (!result.ok) throw new AccountError(400, ACCOUNT_MESSAGES.notes)
    return result.notes
  }

  function nextId(retired: readonly string[]): string {
    let highest = 0
    for (const a of [...accounts, ...retired.map((id) => ({ id }))]) {
      const m = /^account-(\d{1,6})$/.exec(a.id)
      if (m) highest = Math.max(highest, Number(m[1]))
    }
    for (let n = highest + 1; n < highest + 1000; n++) {
      const id = `account-${n}`
      if (isAccountId(id) && !accounts.some((a) => a.id === id) && !retired.includes(id)) return id
    }
    throw new AccountError(409, ACCOUNT_MESSAGES.limit)
  }

  async function add(input: { label: unknown; planRefs?:unknown; notes?: unknown } & SourcesInput): Promise<AccountView> {
    return serialised(async () => {
      if (deps.loginOpen()) throw new AccountError(409, ACCOUNT_MESSAGES.login)
      const requested = requestedSources(input, null)
      const label = cleanLabel(input.label)
      const notes = cleanNotesArg(input.notes)
      const planRefs=readPlanRefs(input.planRefs,deps.settings.planMap??defaultPlanMap())
      if(!planRefs)throw new AccountError(400,ACCOUNT_MESSAGES.planRefs)
      if (accounts.length >= MAX_ACCOUNTS) throw new AccountError(409, ACCOUNT_MESSAGES.limit)
      const retired = await readRetiredIds(deps.file, fs) // an id of a removed account is never reused (its history rows are keyed by id)
      const id = nextId(retired)
      const account: AccountEntry = { id, label, sources: requested ?? ['claude'], ...(input.planRefs===undefined?{}:{planRefs}), ...(notes === undefined ? {} : { notes }) }
      const profile = path.join(deps.profilesDir, id)
      let created = false
      try {
        await mkdir(deps.profilesDir, { recursive: true, mode: 0o700 })
        await mkdir(profile, { mode: 0o700 })
        created = true
        await chmod(profile, 0o700)
        await writeAccountsFile(deps.file, [...accounts, account], deps.settings, fs, undefined, { retiredAccountIds: retired })
      } catch (e) {
        if (created) await rmdir(profile).catch(() => undefined) // nothing was registered: do not leave the directory
        deps.logger?.error('account could not be saved', { errorName: e instanceof Error ? e.name : 'unknown' })
        throw new AccountError(409, ACCOUNT_MESSAGES.failed)
      }
      deps.runtimes.set(id, deps.createRuntime(account))
      deps.scheduler.addAccount(copy(account))
      accounts.push(account)
      deps.logger?.info('account added', { accountId: id, claude: account.sources.includes('claude'), codex: account.sources.includes('codex'), hasNotes: notes !== undefined })
      return view(account)
    })
  }

  async function update(id: string, patch: { label?: unknown; planRefs?:unknown; notes?: unknown } & SourcesInput): Promise<AccountView> {
    return serialised(async () => {
      const index = accounts.findIndex((a) => a.id === id)
      if (index < 0) throw new AccountError(404, ACCOUNT_MESSAGES.unknown)
      const old = accounts[index]
      if (patch.label === undefined && patch.codex === undefined && patch.sources === undefined && patch.notes === undefined && patch.planRefs === undefined) throw new AccountError(400, ACCOUNT_MESSAGES.empty)
      const requested = requestedSources(patch, old.sources)
      const label = patch.label === undefined ? old.label : cleanLabel(patch.label, id)
      const sources: SourceKind[] = requested ?? [...old.sources]
      const notes = patch.notes === undefined ? old.notes : cleanNotesArg(patch.notes) // null or blank: removed
      const planRefs=readPlanRefs(patch.planRefs,deps.settings.planMap??defaultPlanMap(),old.planRefs)
      if(!planRefs)throw new AccountError(400,ACCOUNT_MESSAGES.planRefs)
      const plansChanged=JSON.stringify(planRefs)!==JSON.stringify(old.planRefs??{})
      const notesChanged = notes !== old.notes
      const sourcesChanged = sources.length !== old.sources.length || sources.some((s) => !old.sources.includes(s))
      if (label === old.label && !sourcesChanged && !notesChanged && !plansChanged) return view(old)
      // Rebuilding what a login window shows must not happen while one is open. (A rename is harmless at any time.)
      if (sourcesChanged && deps.loginOpen()) throw new AccountError(409, ACCOUNT_MESSAGES.login)
      const next: AccountEntry = { id, label, sources, ...(old.planRefs!==undefined||patch.planRefs!==undefined?{planRefs}:{}), ...(notes === undefined ? {} : { notes }) }
      const list = accounts.map((a, i) => (i === index ? next : a))
      try {
        await writeAccountsFile(deps.file, list, deps.settings, fs)
      } catch (e) {
        deps.logger?.error('account could not be saved', { accountId: id, errorName: e instanceof Error ? e.name : 'unknown' })
        throw new AccountError(409, ACCOUNT_MESSAGES.failed)
      }
      if (sourcesChanged) deps.runtimes.get(id)?.setSources?.(sources)
      deps.scheduler.updateAccount(id, { label, sources, notes: notes ?? null, ...(next.planRefs===undefined?{}:{planRefs:next.planRefs}) })
      accounts[index] = next
      deps.logger?.info('account updated', { accountId: id, renamed: label !== old.label, sourcesChanged, notesChanged })
      return view(next)
    })
  }

  async function remove(id: string): Promise<RemovedView> {
    return serialised(async () => {
      const index = accounts.findIndex((a) => a.id === id)
      if (index < 0) throw new AccountError(404, ACCOUNT_MESSAGES.unknown)
      if (accounts.length < 1) throw new AccountError(409, ACCOUNT_MESSAGES.lastAccount)
      // Fenced BEFORE anything changes: the profile directory must be exactly where it should be.
      if (!(await checkProfileDir(deps.profilesDir, id)).ok) throw new AccountError(409, ACCOUNT_MESSAGES.profile)
      // From here to the scheduler removal there is no await: a login or a fetch cannot slip in between the checks and the removal.
      if (deps.loginOpenFor(id)) throw new AccountError(409, ACCOUNT_MESSAGES.login)
      if (deps.scheduler.isFetching(id)) throw new AccountError(409, ACCOUNT_MESSAGES.fetching)
      const old = accounts[index]
      const runtime = deps.runtimes.get(id)
      // 1) out of the scheduler and the provider set (the snapshot stops showing it at once)
      deps.runtimes.delete(id)
      deps.scheduler.removeAccount(id)
      // 2) its browser, gracefully (never a login window: refused above)
      await runtime?.provider?.shutdown?.({ final: true }).catch(() => undefined) // final: this provider is discarded, it must never launch again
      // 3) accounts.json, atomically; on failure put everything back
      try {
        await writeAccountsFile(deps.file, accounts.filter((_, i) => i !== index), deps.settings, fs, undefined, { retiredAccountIds: [...new Set([...(await readRetiredIds(deps.file, fs)), id])] })
      } catch (e) {
        if (runtime) deps.runtimes.set(id, runtime)
        deps.scheduler.addAccount(copy(old))
        deps.logger?.error('account could not be removed', { accountId: id, errorName: e instanceof Error ? e.name : 'unknown' })
        throw new AccountError(409, ACCOUNT_MESSAGES.failed)
      }
      accounts.splice(index, 1)
      // 4) its saved sign-in. The account is already gone, so a failure is not rolled back, but it is never silent: retried
      // once after a pause (Chrome may still be finishing its exit), then reported with the folder name (the reply and the
      // panel) and logged.
      const del = deps.deleteProfile ?? deleteProfileDir
      const pause = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
      let profileDeleted = false
      let retried = false
      for (let attempt = 1; attempt <= 2 && !profileDeleted; attempt++) {
        try {
          profileDeleted = await del(deps.profilesDir, id)
          break
        } catch (e) {
          if (attempt === 1) {
            retried = true
            await pause(1000)
          } else {
            deps.logger?.error('profile directory could not be deleted', { accountId: id, errorName: e instanceof Error ? e.name : 'unknown', retried })
          }
        }
      }
      const failed = !profileDeleted && retried
      deps.logger?.info('account removed', { accountId: id, profileDeleted })
      return { id, removed: true, profileDeleted, ...(failed ? { leftoverProfile: id } : {}) }
    })
  }

  return { add, update, remove, isChanging: () => changing > 0, list: () => accounts.map(view), entries: () => accounts.map(copy) }
}
