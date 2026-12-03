import type {AccountSnapshot,PlanMap,SourceKind} from '../stores/usage';
export function detectedPlan(raw:string|null|undefined,kind:SourceKind,map?:PlanMap){
 const aliases:Record<string,string>={claude_max_20x:'default_claude_max_20x',claude_max_5x:'default_claude_max_5x'};
 const id=kind==='claude'&&raw?aliases[raw]??raw:raw;
 const rows=map?.plans.filter(p=>p.provider===kind&&id!=null&&(kind==='claude'&&p.reportedId?(aliases[p.reportedId]??p.reportedId):p.reportedId)===id)??[];
 return rows.length===1?rows[0]:undefined;
}
export function planOf(account:Pick<AccountSnapshot,'planRefs'>,kind:SourceKind,map?:PlanMap,raw?:string|null){
 return account.planRefs?.[kind]?map?.plans.find(p=>p.provider===kind&&p.id===account.planRefs?.[kind]):detectedPlan(raw,kind,map);
}
export const unconfirmed=(id:string,map?:PlanMap)=>map?.plans.find(p=>p.id===id)?.confidence==='not published';
export const confidenceText=(confidence:string|undefined)=>confidence==='reported'?'Reported':confidence==='not published'?'Unconfirmed':'';
export const planText=(row:ReturnType<typeof planOf>)=>row?`${row.name}${row.priceUsdMonthly===null?'':` · $${row.priceUsdMonthly}/mo`} · ${row.usageMultiplier===null?'multiplier unknown':row.usageMultiplier+'× quota'}${confidenceText(row.confidence)?' · '+confidenceText(row.confidence):''}`:'Plan unknown';
export function planWarning(ref:string|undefined,raw:string|null|undefined,kind:SourceKind,map?:PlanMap){
 const detected=detectedPlan(raw,kind,map),selected=map?.plans.find(p=>p.provider===kind&&p.id===ref);
 return !ref?'':!detected?`Plan detection unknown; override ${selected?.name??'unavailable'}`:selected?.id!==detected.id?`Detected ${detected.name}, set to ${selected?.name??'unavailable'}`:'';
}
