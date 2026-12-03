// Output boundary for the retired five-hour limits, including old saved snapshots.
import type {SourceSnapshot,UsageWindow} from './snapshot.js'
export const retiredSession = (w: Pick<UsageWindow,'kind'|'windowSeconds'>): boolean => w.kind === 'session' || w.windowSeconds === 18000
export function weeklyWindow(source: Pick<SourceSnapshot,'source'|'windows'>): UsageWindow | undefined {
  return source.source === 'claude' ? source.windows.find(w=>w.kind==='weekly') : source.windows.find(w=>(w.kind==='codex-primary'||w.kind==='codex-secondary')&&w.windowSeconds===604800) ?? source.windows.find(w=>w.kind==='codex-primary'&&w.windowSeconds===null)
}
export function weeklyOnly(source: SourceSnapshot): SourceSnapshot {
  const windows=source.windows.filter(w=>!retiredSession(w)).map(({pace: _pace,...w})=>w)
  const claude=source.claude ? (({session: _session,...rest})=>rest)(source.claude as typeof source.claude & {session?:unknown}) : undefined
  return {...source,windows,...(claude?{claude}:{}),...(source.codex?{codex:{...source.codex,extraWindows:(source.codex.extraWindows??[]).filter(w=>!retiredSession(w)).map(({pace: _pace,...w})=>w)}}:{})}
}
