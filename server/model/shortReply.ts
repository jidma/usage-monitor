// A compact view of the same snapshot, with provider pace kept once rather than repeated per account.
import type {UsageSnapshot, SourceKind} from './snapshot.js'
import {weeklyWindow} from './weekly.js'
import {bothOutText} from './forecastText.js'
import {planOf} from './plans.js'

const n = (v: number | null | undefined): string => v == null ? '?' : String(Number(v.toFixed(1)))
const hours = (v: number): string => v !== 0 && Math.abs(v) < 0.1 ? '<0.1' : n(v)
const time = (v: string | null | undefined): string => v ? v.slice(5, 16).replace('T', ' ') + 'Z' : '?'

export function shortReply(snap: UsageSnapshot, accountId?: string, source?: SourceKind, extra?: string): string {
  const compactRows: {id: string; cells: string[]}[] = []
  const lines = ['Usage · UTC · weekly % used; pace pts/h (1h/6h/12h). Reserves in account notes are not subtracted.']
  if (extra) lines.push(extra)
  for (const a of snap.accounts) {
    if (accountId && a.id !== accountId) continue
    const row = {id:a.id, cells:[] as string[]}
    compactRows.push(row)
    for (const s of a.sources) {
      if (source && s.source !== source) continue
      const w = weeklyWindow(s)
      const current = s.source === 'claude' ? snap.monitor.activeOnThisMac?.claudeCode : snap.monitor.activeOnThisMac?.codex
      const active = current?.state === 'matched' ? current.accountId === a.id : null
      const marker = active === true ? 'in use on this computer' : active === false || current?.state === 'unmonitored' ? 'not in use' : 'in use unknown'
      const points = snap.monitor.providerPace?.[s.source].forecast?.accounts.find(x => x.accountId === a.id)?.leftPoints
      const mult = snap.monitor.planMap ? planOf(a.planRefs, s.source, snap.monitor.planMap, s.plan)?.usageMultiplier : null
      const left = points ?? (w?.usedPercent != null && mult != null ? (100 - Math.min(100, Math.max(0, w.usedPercent))) * mult : null)
      const reset = time(w?.resetsAt).replace(/[- :Z]/g, '')
      row.cells.push(`${s.source === 'claude' ? 'C' : 'X'}:${active === true ? 'Y' : active === false || current?.state === 'unmonitored' ? 'N' : '?'}/${n(w?.usedPercent)}/${reset}/${n(left)}`)
      lines.push(`${a.label} (${a.id}) ${s.source} [${marker}]: ${n(w?.usedPercent)}%; reset ${time(w?.resetsAt)}; ${n(left)} pts left; ${s.status}`)
    }
  }
  const providerStart = lines.length
  for (const k of ['claude', 'codex'] as const) {
    if (source && source !== k) continue
    const p = snap.monitor.providerPace?.[k]
    lines.push(`${k} pace: ${(['1h', '6h', '12h'] as const).map(h => {
      const q = p?.paceQuality?.[h]
      const grade = q ? ({ok:'ok', low:'unreliable', idle:'idle', none:'unknown'} as const)[q.grade] : 'unknown'
      return `${h} ${n(q?.rate)} ${grade}`
    }).join('; ')}`)
    const f = p?.defaultHorizon ? p.forecast?.byHorizon[p.defaultHorizon] : null
    const out = f?.withoutResets
    const headroom = f?.outMinusSpareHours != null && !out?.out.length ? ` · ${hours(Math.abs(f.outMinusSpareHours))} h spare` : ''
    lines.push(`${k} Out: ${!f ? 'unknown' : !out!.out.length ? 'none in 7d' + headroom : `${hours(out!.outHours)} h, ${time(out!.out[0].from)} → ${time(out!.out[0].to)}${out!.out.length > 1 ? ` +${out!.out.length - 1} intervals` : ''}`}; with resets ${!f ? 'unknown' : f.withResets.out.length ? hours(f.withResets.outHours) + ' h' : 'none'}.`)
  }
  const p = snap.monitor.providerPace, b = snap.monitor.bothOut
  lines.push(b && p ? bothOutText(b, p.claude, p.codex) : 'Both out forecast: unknown (no reliable forecast).')
  const normal = lines.join('\n')
  if (normal.length <= 1400) return normal
  // Long labels/status prose are optional. Preserve account ids and all requested numeric fields in a table.
  const context = lines.slice(providerStart, -1)
  const compactInterval = (items: {from:string;to:string;hours:number}[]): string => !items.length ? 'none' : `${time(items[0].from)}→${time(items[0].to)}${items.length > 1 ? ` +${items.length - 1} intervals` : ''}`
  const both = b?.current.state === 'known' ? `Both out forecast: ${compactInterval(b.current.withoutResets)} without resets; ${compactInterval(b.current.withResets)} with resets.`
    : 'Both out forecast: unknown (no reliable forecast).'
  const header = 'UTC; pace pts/h; reserves in account notes are not subtracted. C=Claude X=Codex; Y=in use on this computer N=not ?=unknown.\nAccount | service:in-use/weekly%/reset MMDDHHmm/pts-left'
  const rows = compactRows.filter(r => r.cells.length).map(r => `${r.id} | ${r.cells.join(' | ')}`)
  const tail = [...context, both]
  const assemble = (selected: string[], omitted = 0): string => [header, ...(extra ? [extra] : []), ...selected, ...(omitted ? [`${omitted} more account rows in full reply.`] : []), ...tail].join('\n')
  let count = rows.length
  while (count > 0 && assemble(rows.slice(0,count), rows.length-count).length > 1400) count--
  return assemble(rows.slice(0,count), rows.length-count)

}
