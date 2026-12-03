// "Next resets": per service, the accounts in the order their WEEKLY window resets next (soonest first). PURE.
// Claude: the weekly window; Codex: its weekly window (the first one the page shows). An account whose service needs a login, or
// whose weekly window has no usable reset time, goes to the end (original order) with resetsAt null. An account without that
// service (switched off) is left out. Labels only: nothing here carries an id beyond our own accountId.

import { weeklyWindow } from './weekly.js'
import type { AccountSnapshot, SourceKind, SourceSnapshot, UsageWindow } from './snapshot.js'

export interface NextReset {
  accountId: string
  label: string
  /** ISO time of the weekly reset, or null (needs login, or no reset time). */
  resetsAt: string | null
  needsLogin: boolean
}

export type NextResets = Record<SourceKind, NextReset[]>

function listFor(accounts: readonly Pick<AccountSnapshot, 'id' | 'label' | 'sources'>[], service: SourceKind): NextReset[] {
  const entries: NextReset[] = []
  for (const a of accounts) {
    const source = a.sources.find((s) => s.source === service)
    if (!source) continue
    const needsLogin = source.status === 'needs-login'
    const at = needsLogin ? undefined : weeklyWindow(source)?.resetsAt
    const valid = typeof at === 'string' && Number.isFinite(Date.parse(at))
    entries.push({ accountId: a.id, label: a.label, resetsAt: valid ? (at as string) : null, needsLogin })
  }
  const withTime = entries.filter((e) => e.resetsAt !== null).sort((x, y) => Date.parse(x.resetsAt as string) - Date.parse(y.resetsAt as string)) // stable: ties keep account order
  return [...withTime, ...entries.filter((e) => e.resetsAt === null)]
}

export function nextResetsOf(accounts: readonly Pick<AccountSnapshot, 'id' | 'label' | 'sources'>[]): NextResets {
  return { claude: listFor(accounts, 'claude'), codex: listFor(accounts, 'codex') }
}
