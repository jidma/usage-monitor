import type {SourceKind} from './snapshot.js'
export interface PlanRow { id:string; provider:SourceKind; name:string; reportedId:string|null; priceUsdMonthly:number|null; usageMultiplier:number|null; confidence:'official'|'reported'|'not published'; source:string; asOf?:string }
export interface PlanMap { asOf:string; base:Record<SourceKind,string>; plans:PlanRow[] }
export type PlanRefs=Partial<Record<SourceKind,string>>
/** Legacy default table; no row is selected without an exact detected id or explicit override. Price never determines quota. */
export function defaultPlanMap():PlanMap {return {asOf:'2026-11-09',base:{claude:'claude-200',codex:'codex-200'},plans:[
 {id:'claude-200',provider:'claude',name:'Claude $200',reportedId:null,priceUsdMonthly:200,usageMultiplier:1,confidence:'reported',source:''},
 {id:'codex-200',provider:'codex',name:'Codex $200',reportedId:null,priceUsdMonthly:200,usageMultiplier:1,confidence:'reported',source:''},
 {id:'codex-500',provider:'codex',name:'Codex $500',reportedId:null,priceUsdMonthly:500,usageMultiplier:2.5,confidence:'not published',source:''}]}}
const record=(x:unknown):x is Record<string,unknown>=>typeof x==='object'&&x!==null&&!Array.isArray(x)
export function readPlanMap(raw:unknown):PlanMap|null {
 if(raw===undefined)return defaultPlanMap()
 if(!record(raw)||!record(raw.base)||!Array.isArray(raw.plans)||!raw.plans.length||raw.plans.length>100)return null
 const plans:PlanRow[]=[]
 for(const p of raw.plans){
  if(!record(p)||typeof p.id!=='string'||! /^[a-z0-9-]{1,64}$/.test(p.id)||plans.some(x=>x.id===p.id)||(p.provider!=='claude'&&p.provider!=='codex')||typeof p.name!=='string'||!p.name.trim()||p.name.length>100)return null
  if(p.reportedId!==null&&p.reportedId!==undefined&&(typeof p.reportedId!=='string'||p.reportedId.length>100))return null
  if(p.priceUsdMonthly!==null&&(typeof p.priceUsdMonthly!=='number'||!Number.isFinite(p.priceUsdMonthly)||p.priceUsdMonthly<0||p.priceUsdMonthly>1e6))return null
  if(p.usageMultiplier!==null&&(typeof p.usageMultiplier!=='number'||!Number.isFinite(p.usageMultiplier)||p.usageMultiplier<=0||p.usageMultiplier>1e6))return null
  if(!['official','reported','not published'].includes(String(p.confidence))||typeof p.source!=='string'||p.source.length>500)return null
  plans.push({id:p.id,provider:p.provider,name:p.name,reportedId:(p.reportedId??null) as string|null,priceUsdMonthly:p.priceUsdMonthly as number|null,usageMultiplier:p.usageMultiplier as number|null,confidence:p.confidence as PlanRow['confidence'],source:p.source,...(typeof p.asOf==='string'?{asOf:p.asOf.slice(0,40)}:{})})
 }
 const baseRaw=raw.base
 const base={} as PlanMap['base']
 for(const kind of ['claude','codex'] as const){const p=plans.find(p=>p.provider===kind&&(p.id===baseRaw[kind]||p.name===baseRaw[kind]));if(!p||p.usageMultiplier!==1)return null;base[kind]=p.id}
 return {asOf:typeof raw.asOf==='string'?raw.asOf.slice(0,40):'',base,plans}
}
export function readPlanRefs(raw:unknown,map:PlanMap,current:PlanRefs={}):PlanRefs|null {
 if(raw===undefined)return{...current};if(!record(raw))return null
 const out={...current};for(const [k,v]of Object.entries(raw)){if((k!=='claude'&&k!=='codex')||typeof v!=='string'||(v!==''&&!map.plans.some(p=>p.id===v&&p.provider===k)))return null;if(v==='')delete out[k];else out[k]=v}return out
}
/** Exact source identifier preserved outside this lookup. No generic prefix or substring matching. */
export function detectedPlan(raw:string|null|undefined,kind:SourceKind,map:PlanMap){
 const aliases:Record<string,string>={claude_max_20x:'default_claude_max_20x',claude_max_5x:'default_claude_max_5x'}
 const id=kind==='claude'&&raw?aliases[raw]??raw:raw
 const rows=map.plans.filter(p=>p.provider===kind&&id!=null&&(kind==='claude'&&p.reportedId?(aliases[p.reportedId]??p.reportedId):p.reportedId)===id)
 return rows.length===1?rows[0]:undefined
}
export function planOf(refs:PlanRefs|undefined,kind:SourceKind,map:PlanMap,raw?:string|null){
 return refs?.[kind]?map.plans.find(p=>p.provider===kind&&p.id===refs[kind]):detectedPlan(raw,kind,map)
}
export const unconfirmed=(row:PlanRow|undefined,_map?:PlanMap):boolean=>!!row&&row.confidence==='not published'
