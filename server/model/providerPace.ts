import {currentAccountEmpty} from './currentAccountEmpty.js'
import type {CurrentAccountEmpty} from './currentAccountEmpty.js'
import {defaultPlanMap,planOf,unconfirmed} from './plans.js'
import type {PlanMap} from './plans.js'
// Provider totals share a cutoff AND observed time coverage; no per-account rate extrapolation is summed.
import type {AccountSnapshot,MonitorActive,SourceKind,SourceSnapshot} from './snapshot.js'
import type {HistoryRow} from '../store/history.js'
import {etaOf,HORIZONS,rateText} from './pace.js'
import type {PaceEta,PaceHorizon} from './pace.js'
import {historyKeys} from './pace.js'
import {weeklyWindow} from './weekly.js'
import {PACE_WINDOWS,providerPaceOver,r1} from './paceRules.js'
import type {PaceAccount,PaceQuality} from './paceRules.js'
import {accountsJson,forecastAt,forecastInput,iso,noOutBelow,WEEK} from './forecast.js'
import {paceHistoryOver} from './paceSeries.js'
import type {PaceDay,PaceHistory} from './paceSeries.js'
import type {ForecastAccountJson,ForecastAt,LeftOut} from './forecast.js'
const HOUR=3600000
const HOURS:Record<PaceHorizon,number>={'1h':1,'6h':6,'12h':12,'24h':24}
export interface ProviderHistory { fetchedAt:string|null;rows:readonly HistoryRow[] }
export interface ProviderEstimate extends PaceEta {
  accountId:string|null
  label:string|null
  horizon:PaceHorizon|null
  /** true = a longer window than the shortest one with data was used because the shorter one(s) saw no use (W2.147). */
  fallback?:boolean
  rate:number|null
  /** Hours between the active account's own reset and its empty time (eta only; relation says before/after). */
  relationGapHours?:number|null
  usedPercent:number|null
  resetsAt:string|null
  reason:'active-unknown'|'stale'|'reset-due'|'no-history'|null
}
/** Pool view of one provider (W2.148): every account together. Fractions are percent 0-100; null when a needed account value is missing. */
export interface PoolView {
  /** Points used / total points over the pool's accounts (weekly windows). */
  usedPercent:number|null
  /** Each account's elapsed share of its own weekly window, weighted by its points (plan multiplier). */
  timeGonePercent:number|null
  /** ahead = used share is more than POOL_PACE_MARGIN points above time gone; behind = more than that below; else on-pace. */
  verdict:'ahead'|'on-pace'|'behind'|null
  /** Sum of the "limit resets available" over the pool's accounts; null when no account reported any. */
  resetsAvailable:number|null
  /** When the pool's remaining points run out at the same pace as `estimate` (the shortest window that drains). */
  empty:{state:'eta'|'flat'|'none';at:string|null;horizon:PaceHorizon|null}
}
export const POOL_PACE_MARGIN=10
export interface ProviderForecast {
  reservesApplied:false
  /** W2.163: the account the card's forecast drains first (in use on this computer); null = plain least-waste order. */
  inUseFirst:{accountId:string;label:string}|null
  asOf:string
  horizonEnd:string
  leftNow:{points:number;fullPoints:number;accounts:number}
  noOutBelow:{withoutResets:number;withResets:number}
  limitResets:{weekly:number;weeklyFirstExpiresAt:string|null;otherCount:number}
  leftOut:LeftOut[]
  /** Every account in the forecast: left now and its refill (the rows of a window with no forecast show only these). */
  accounts:ForecastAccountJson[]
  byHorizon:Record<PaceHorizon,ForecastAt|null>
}
export interface ProviderPace {
  /** W2.164: the provider's pace over the last 7 days, hourly (6 h rolling, same rules as the tabs). Page only: the MCP reply carries `paceByDay` instead. */
  paceHistory?:PaceHistory
  /** W2.164, MCP full reply only: the pace of each of the last 7 UTC days. */
  paceByDay?:PaceDay[]
  currentAccountEmpty?:Record<PaceHorizon,CurrentAccountEmpty>
  /** W2.150: how well each window is measured (grade ok / low / idle / none). `rates` follows rules S1-S5; null when the grade is none. */
  paceQuality?:Record<PaceHorizon,PaceQuality>
  defaultHorizon?:PaceHorizon|null
  fastestHorizon?:PaceHorizon|null
  forecast?:ProviderForecast
  asOf:string
  rates:Record<PaceHorizon,number|null>
  rateUnit?:'base-plan-points-per-hour'
  historyWeightPolicy?:'current-configured-multipliers'
  unconfirmedPlanIds?:string[]
  balances?:{current:{remainingPoints:number|null;totalPoints:number|null};pool:{remainingPoints:number|null;totalPoints:number|null}}
  shares?:Record<PaceHorizon,{currentPercentPerHour:number|null;poolPercentPerHour:number|null}>
  accountCount:number
  estimate:ProviderEstimate
  pool?:PoolView
}
// The 7-day series costs ~170 pace evaluations: recomputed when a source got a new reading, the configuration changed, or 10 minutes passed.
const seriesMemo=new WeakMap<ReadonlyMap<string,ProviderHistory>,Partial<Record<SourceKind,{key:string;value:PaceHistory|null}>>>()
const SERIES_BUCKET_S=600
const round=(n:number)=>Math.round(n*1000)/1000
const roundedRate=(n:number)=>round(n)===0&&n>0?n:round(n)
function fresh(s:SourceSnapshot,at:Date,age:number):boolean {
  const t=s.fetchedAt===null?NaN:Date.parse(s.fetchedAt)
  return ['ok','high','limit-hit'].includes(s.status)&&s.auth==='authenticated'&&!s.loginInProgress&&!s.lastError&&Number.isFinite(t)&&t<=at.getTime()&&at.getTime()-t<=age
}
export function providerPaces(accounts:readonly AccountSnapshot[],active:MonitorActive,history:ReadonlyMap<string,ProviderHistory>,now:Date,intervalSec=300,planMap:PlanMap=defaultPlanMap()):Record<SourceKind,ProviderPace> {
  const age=intervalSec*3000
  const make=(kind:SourceKind):ProviderPace=>{
    const sources=accounts.flatMap(a=>a.sources.filter(s=>s.source===kind).map(s=>({a,s})))
    const rates={} as Record<PaceHorizon,number|null>,raw={} as Record<PaceHorizon,number|null>
    const missingMultiplier=sources.some(({a,s})=>planOf(a.planRefs,kind,planMap,s.plan)?.usageMultiplier==null)
    const assumed=[...new Set(sources.flatMap(({a,s})=>{const p=planOf(a.planRefs,kind,planMap,s.plan);return unconfirmed(p,planMap)?[p!.id]:[]}))]
    // Pace (W2.150 rules S1-S5, paceRules.ts): base-plan points per hour used by ALL the provider's accounts, over the time the readings
    // really cover. A window that is not measured well enough has no figure (null) and a grade that says why.
    const nowS=now.getTime()/1000
    const paceAccts:PaceAccount[]=[],rowsAll:HistoryRow[]=[]
    for(const {a,s} of sources) {
      const window=weeklyWindow(s),mult=planOf(a.planRefs,kind,planMap,s.plan)?.usageMultiplier
      const key=window?historyKeys(s.windows)[s.windows.indexOf(window)]:null
      if(!window||!key||mult==null)continue
      paceAccts.push({id:a.id,label:a.label,kind,mult,key,windowSeconds:window.windowSeconds??null})
      rowsAll.push(...(history.get(a.id+':'+kind)?.rows??[]))
    }
    const memoKey=`${Math.floor(nowS/SERIES_BUCKET_S)}|${missingMultiplier}|${paceAccts.map(a=>`${a.id}:${a.label}:${a.mult}:${a.key}:${a.windowSeconds}:${history.get(a.id+':'+kind)?.fetchedAt??''}:${history.get(a.id+':'+kind)?.rows.length??0}`).join(',')}`
    const memo=seriesMemo.get(history)??{};seriesMemo.set(history,memo)
    if(memo[kind]?.key!==memoKey)memo[kind]={key:memoKey,value:paceAccts.length&&rowsAll.length?paceHistoryOver(rowsAll,paceAccts,nowS,missingMultiplier):null}
    const paceHistory=memo[kind]!.value??undefined
    const signalNow=kind==='claude'?active.claudeCode:active.codex
    const inUseId=signalNow?.state==='matched'?signalNow.accountId:null
    const paceQuality={} as Record<PaceHorizon,PaceQuality>
    for(const {h,hours} of PACE_WINDOWS) {
      const q=providerPaceOver(rowsAll,paceAccts,inUseId,hours,nowS,missingMultiplier)
      paceQuality[h]=q
      rates[h]=q.rate
      raw[h]=q.rate
    }
    const okHs=HORIZONS.filter(h=>paceQuality[h].grade==='ok')
    const defaultHorizon:PaceHorizon|null=okHs[0]??(paceQuality['24h'].grade==='idle'?'24h':null)
    const fastestHorizon:PaceHorizon|null=okHs.length?okHs.reduce((b,h)=>paceQuality[h].rate!>paceQuality[b].rate!?h:b):null
    const finput=forecastInput(accounts,kind,nowS,intervalSec,planMap)
    // W2.163: the CARD forecast drains the account in use on this computer first (the one the card marks "in use"); the others follow soonest-refill-first.
    // No account in use, or it is not in the forecast (left out): plain least waste. The Suggested plan alone keeps the least-waste order (forecast.ts).
    const flagKey=kind==='claude'?'claudeCode':'codex'
    const inUseAccts=accounts.filter(a=>a.activeOnThisMac?.[flagKey]===true&&finput.accounts.some(f=>f.id===a.id))
    const inUseFirst=inUseAccts.length===1?{accountId:inUseAccts[0].id,label:inUseAccts[0].label}:null
    const inUseFirstId=inUseFirst?.accountId??null
    const noOutPaces={withoutResets:noOutBelow(finput.accounts,nowS,false,inUseFirstId),withResets:noOutBelow(finput.accounts,nowS,true,inUseFirstId)}
    const byHorizon={} as Record<PaceHorizon,ForecastAt|null>
    for(const h of HORIZONS) {
      const q=paceQuality[h]
      if((q.grade==='ok'||q.grade==='idle')&&q.rate!==null&&finput.accounts.length>0){byHorizon[h]=forecastAt(finput.accounts,nowS,q.rate,inUseFirstId,noOutPaces.withoutResets)}
      else byHorizon[h]=null
    }
    const weeklyExp=finput.accounts.flatMap(a=>a.weekly).sort((x,y)=>x-y)
    const forecast:ProviderForecast={reservesApplied:false,asOf:now.toISOString(),horizonEnd:iso(nowS+WEEK),
      leftNow:{points:r1(finput.accounts.reduce((s,a)=>s+a.left,0)),fullPoints:finput.accounts.reduce((s,a)=>s+a.full,0),accounts:finput.accounts.length},
      noOutBelow:noOutPaces,
      limitResets:{weekly:weeklyExp.length,weeklyFirstExpiresAt:weeklyExp.length?iso(weeklyExp[0]):null,otherCount:finput.accounts.reduce((s,a)=>s+a.other,0)},
      inUseFirst,leftOut:finput.leftOut,accounts:accountsJson(finput.accounts,nowS),byHorizon}
    // The shortest window that actually drains; a 0 pace (no use in the last hour) must not hide a longer window that does (W2.147).
    const first=HORIZONS.find(h=>raw[h]!==null),horizon=HORIZONS.find(h=>raw[h]!==null&&raw[h]!>0)??first
    const missing:ProviderEstimate={state:'none',at:null,relation:null,accountId:null,label:null,horizon:null,rate:null,usedPercent:null,resetsAt:null,reason:'active-unknown'}
    let estimate={...missing}
    const signal=kind==='claude'?active.claudeCode:active.codex,checked=active.checkedAt===null?NaN:Date.parse(active.checkedAt)
    const item=sources.find(x=>x.a.id===signal?.accountId)
    if(signal?.state==='matched'&&!signal.restored&&Number.isFinite(checked)&&checked<=now.getTime()&&now.getTime()-checked<=age&&item) {
      const w=weeklyWindow(item.s)
      estimate={...missing,accountId:item.a.id,label:item.a.label,usedPercent:w?.usedPercent??null,resetsAt:w?.resetsAt??null,reason:'stale'}
      if(w&&fresh(item.s,now,age)&&w.usedPercent!==null&&Number.isFinite(w.usedPercent)) {
        if(w.resetsAt!==null&&Date.parse(w.resetsAt)<=now.getTime())estimate.reason='reset-due'
        else {
          if(horizon) {
            const eta=etaOf(raw[horizon]!/(planOf(item.a.planRefs,kind,planMap,item.s.plan)?.usageMultiplier??1),w.usedPercent,new Date(item.s.fetchedAt!),w.resetsAt)
            estimate={...estimate,...eta,horizon,...(horizon!==first?{fallback:true}:{}),...(eta.state==='eta'&&eta.at!==null&&w.resetsAt!==null?{relationGapHours:round(Math.abs(Date.parse(w.resetsAt)-Date.parse(eta.at))/HOUR)}:{}),rate:rates[horizon],reason:null}
            if(eta.at!==null&&Date.parse(eta.at)<=now.getTime())estimate={...estimate,state:'none',at:null,relation:null,reason:'stale'}
          }
          else if(w.usedPercent>=100)estimate={...estimate,state:'reached',reason:null}
          else estimate.reason='no-history'
        }
      }
    }
    // Capacity means the entire weekly quota, never the currently remaining balance.
    const balancesOf=(rows:typeof sources)=>{
      if(rows.length===0)return{remainingPoints:null,totalPoints:null}
      let remainingPoints=0,totalPoints=0
      for(const {a,s} of rows){
        const weight=planOf(a.planRefs,kind,planMap,s.plan)?.usageMultiplier,w=weeklyWindow(s)
        if(weight==null||!Number.isFinite(weight)||weight<=0||!w||!fresh(s,now,age)||w.usedPercent===null||!Number.isFinite(w.usedPercent)||(w.resetsAt!==null&&Date.parse(w.resetsAt)<=+now))return{remainingPoints:null,totalPoints:null}
        totalPoints+=100*weight;remainingPoints+=(100-Math.min(100,Math.max(0,w.usedPercent)))*weight
      }
      return Number.isFinite(totalPoints)&&Number.isFinite(remainingPoints)?{remainingPoints,totalPoints}:{remainingPoints:null,totalPoints:null}
    }
    const currentKnown=signal?.state==='matched'&&!signal.restored&&Number.isFinite(checked)&&checked<=+now&&+now-checked<=age&&item
    const balances={current:balancesOf(currentKnown?[item]:[]),pool:balancesOf(sources)}
    const currentEmpty=Object.fromEntries(HORIZONS.map(h=>[h,currentAccountEmpty(currentKnown&&balances.current.remainingPoints!==null
      ?{accountId:item.a.id,label:item.a.label,pointsLeft:balances.current.remainingPoints,resetsAt:weeklyWindow(item.s)?.resetsAt??null}:null,paceQuality[h],h,now)])) as Record<PaceHorizon,CurrentAccountEmpty>
    const share=(rate:number|null,total:number|null):number|null=>{const value=rate===null||total===null||total<=0?null:rate/total*100;return value!==null&&Number.isFinite(value)?value:null}
    const shares=Object.fromEntries(HORIZONS.map(h=>[h,{currentPercentPerHour:share(rates[h],balances.current.totalPoints),poolPercentPerHour:share(rates[h],balances.pool.totalPoints)}])) as NonNullable<ProviderPace['shares']>
    // Pool: used share, weighted time gone, verdict, resets, and the pool's own empty time (W2.148).
    const pct=(n:number)=>Math.round(n*100)/100
    let usedPercent:number|null=null
    if(balances.pool.totalPoints!==null&&balances.pool.remainingPoints!==null&&balances.pool.totalPoints>0)usedPercent=pct((balances.pool.totalPoints-balances.pool.remainingPoints)/balances.pool.totalPoints*100)
    let timeGonePercent:number|null=null
    if(sources.length>0) {
      let weighted=0,weights=0,ok=true
      for(const {a,s} of sources) {
        const weight=planOf(a.planRefs,kind,planMap,s.plan)?.usageMultiplier,w=weeklyWindow(s)
        const reset=w?.resetsAt==null?NaN:Date.parse(w.resetsAt),length=(w?.windowSeconds??(kind==='claude'?604800:NaN))*1000
        if(weight==null||!Number.isFinite(weight)||weight<=0||!w||!Number.isFinite(reset)||!Number.isFinite(length)||length<=0){ok=false;break}
        weighted+=weight*Math.min(1,Math.max(0,(length-(reset-+now))/length))*100;weights+=weight
      }
      if(ok&&weights>0)timeGonePercent=pct(weighted/weights)
    }
    const diff=usedPercent===null||timeGonePercent===null?null:usedPercent-timeGonePercent
    const verdict:PoolView['verdict']=diff===null?null:diff>POOL_PACE_MARGIN?'ahead':diff<-POOL_PACE_MARGIN?'behind':'on-pace'
    const known=sources.map(({s})=>s.limitResets?.available).filter((n):n is number=>typeof n==='number'&&Number.isFinite(n))
    let empty:PoolView['empty']={state:'none',at:null,horizon:null}
    if(horizon&&raw[horizon]!==null&&balances.pool.remainingPoints!==null) {
      if(balances.pool.remainingPoints<=0)empty={state:'eta',at:now.toISOString(),horizon}
      else if(raw[horizon]!>0){const at=new Date(+now+balances.pool.remainingPoints/raw[horizon]!*HOUR);empty=Number.isFinite(+at)?{state:'eta',at:at.toISOString(),horizon}:empty}
      else empty={state:'flat',at:null,horizon}
    }
    const pool:PoolView={usedPercent,timeGonePercent,verdict,resetsAvailable:known.length===0?null:known.reduce((x,y)=>x+y,0),empty}
    return{...(paceHistory?{paceHistory}:{}),currentAccountEmpty:currentEmpty,asOf:now.toISOString(),rates,paceQuality,defaultHorizon,fastestHorizon,forecast,balances,shares,pool,rateUnit:'base-plan-points-per-hour',historyWeightPolicy:'current-configured-multipliers',unconfirmedPlanIds:assumed,accountCount:sources.length,estimate}
  }
  return{claude:make('claude'),codex:make('codex')}
}
const spanH=(h:number)=>h>=48?`${Math.round(h/24*10)/10} d`:h>=1?`${Math.round(h*10)/10} h`:`${Math.round(h*60)} min`
export function providerPaceText(kind:SourceKind,p:ProviderPace):string {
  const percent=(n:number|null|undefined)=>n==null?'unavailable':`${n>0&&n<0.005?'<0.01':Number(n.toFixed(2))}%/h`
  const rates=HORIZONS.map(h=>`${h}: ${p.rates[h]===null?'insufficient data':rateText(p.rates[h]!)+' base-plan points/h'}${p.shares?` (current ${percent(p.shares[h].currentPercentPerHour)}, pool ${percent(p.shares[h].poolPercentPerHour)})`:''}`).join(', ')
  const totals=p.balances?`; current ${p.balances.current.remainingPoints??'unknown'} pts left of ${p.balances.current.totalPoints??'unknown'}; pool ${p.balances.pool.remainingPoints??'unknown'} pts left of ${p.balances.pool.totalPoints??'unknown'}`:''
  const e=p.estimate;let estimate='active-account estimate unavailable'
  if(e.label) {
    const prefix=`${e.label}${e.horizon?' at '+e.horizon+' pace'+(e.fallback?' (no use in a shorter window)':''):''}`
    if(e.state==='eta')estimate=`${prefix}: 100% about ${e.at}${e.relation?', '+e.relation+' reset':', reset time unknown'}`
    else if(e.state==='flat')estimate=`${prefix}: no increase`
    else if(e.state==='reached')estimate=`${prefix}: already at 100%`
    else estimate=`${prefix}: ${e.reason==='reset-due'?'reset due; awaiting update':'estimate unavailable'}`
  }
  const q=p.pool,poolText=q?`; pool ${q.usedPercent===null?'used unknown':q.usedPercent+'% used'}, ${q.timeGonePercent===null?'time gone unknown':q.timeGonePercent+'% of the week gone (points-weighted)'}${q.verdict?', '+({ahead:'using faster than time passes',behind:'using slower than time passes','on-pace':'on pace'})[q.verdict]:''}${q.empty.state==='eta'?`, pool empty about ${q.empty.at} at ${q.empty.horizon} pace`:q.empty.state==='flat'?', pool: no increase':''}${q.resetsAvailable===null?'':`, ${q.resetsAvailable} limit resets available`}`:''
  const own=e.relation&&e.relationGapHours!=null?` (empties ${spanH(e.relationGapHours)} ${e.relation==='before'?'before its own reset':e.relation==='after'?'after its own reset':'at its own reset'})`:''
  return`${kind==='claude'?'Claude':'Codex'} provider pace (configured plan multipliers; current table revalues history) — ${rates}${totals}; ${estimate}${own}${poolText}${p.unconfirmedPlanIds?.length?'; UNCONFIRMED multiplier assumption in use':''}`
}
