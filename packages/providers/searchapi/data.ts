import {combineDecimals,decimal,instant,JsonNumber,object,ProviderError,type CollectionSource} from '../../plugin-sdk/src/index.ts'
import type {RawMetric} from '../src/collectors.ts'
import {searchApiMeasures,searchApiSources as sources} from './definition.ts'

export type SearchApiResult={points:RawMetric[];sources:CollectionSource[];retire:string[]}
const invalid=()=>new ProviderError('invalid_response')
function fail():never{throw invalid()}
function record(value:unknown,keys:readonly string[]){
 const r=object(value)
 if(Object.keys(r).some(k=>!keys.includes(k)))fail()
 return r
}
function numeric(value:unknown,integer=true){
 if(!(value instanceof JsonNumber))return fail()
 const n=decimal(value,integer)
 if(n.startsWith('-'))fail()
 return n
}
function timestamp(value:unknown){
 if(typeof value!=='string'||/[1-9]/.test(/\.(\d+)/.exec(value)?.[1]?.slice(3)??''))return fail()
 return instant(value)
}
function isolate(result:SearchApiResult,id:string,read:(markInvalid:()=>void)=>RawMetric[]){
 try{
  let partial=false
  const points=read(()=>{partial=true})
  result.points.push(...points)
  result.sources.push(partial?{id,status:'unavailable',error:'invalid_response'}:{id,status:points.length?'available':'no_data'})
 }catch(e){
  if(!(e instanceof ProviderError))throw e
  result.sources.push({id,status:'unavailable',error:e.code})
 }
}
function optionalCount(value:unknown,markInvalid:()=>void){
 if(value==null)return undefined
 try{return numeric(value)}catch(e){
  if(!(e instanceof ProviderError))throw e
  markInvalid()
  return undefined
 }
}

const monthlyKeys=['current_month_usage','monthly_allowance','remaining_credits','remaining_searches','has_automatic_early_renewal_enabled']
export function searchApiAccount(raw:unknown,at:string):SearchApiResult{
 const r=record(raw,['account','api_usage','subscription']),result:SearchApiResult={points:[],sources:[],retire:[]}
 const observed=instant(at,true)
 let cycle:{periodStart:string;periodEnd:string;resetAt:string}|undefined
 // Validate the subscription independently before linking the monthly meters to it.
 isolate(result,sources.subscription,()=>{
  if(r.subscription==null){
   if(Object.hasOwn(r,'subscription'))result.retire.push('subscription_period_active')
   return []
  }
  const sub=record(r.subscription,['period_start','period_end'])
  const start=timestamp(sub.period_start),end=timestamp(sub.period_end)
  if(start>observed||end<=observed||start>=end)fail()
  cycle={periodStart:start,periodEnd:end,resetAt:end}
  return [['subscription_period_active','1',{periodStart:start,periodEnd:end}]]
 })
 isolate(result,sources.account,markInvalid=>{
  const row=record(r.account,monthlyKeys),points:RawMetric[]=[]
  for(const [source,key] of [['current_month_usage','monthly_searches'],['monthly_allowance','monthly_search_limit'],
   ['remaining_credits','remaining_credits'],['remaining_searches','searches_left']] as const){
   const value=optionalCount(row[source],markInvalid)
   if(value!==undefined)points.push([key,value,source==='current_month_usage'||source==='monthly_allowance'?cycle:undefined])
  }
  const enabled=row.has_automatic_early_renewal_enabled
  if(typeof enabled==='boolean')points.push(['automatic_early_renewal_enabled',enabled?'1':'0'])
  else if(enabled!==undefined)markInvalid()
  else if(points.length===4)result.retire.push('automatic_early_renewal_enabled')
  if(!points.length)fail()
  return points
 })
 isolate(result,sources.hourly,markInvalid=>{
  if(r.api_usage==null)return []
  const h=record(r.api_usage,['searches_this_hour','hourly_rate_limit']),points:RawMetric[]=[]
  for(const [source,id] of [['searches_this_hour','hourly_searches'],['hourly_rate_limit','hourly_limit']] as const){
   const value=optionalCount(h[source],markInvalid)
   if(value!==undefined)points.push([id,value])
  }
  return points
 })
 return result
}

const summaryFields=['total_searches','total_success','total_errors','avg_speed_time_s','success_rate','error_rate'] as const
const detailFields=['total_searches','success_count','error_count','avg_speed_time_s','success_rate','error_rate'] as const
type Measures=(string|undefined)[]
function measures(row:Record<string,unknown>,fields:readonly string[]):Measures{
 const values=fields.map((field,i)=>{
  if(row[field]==null)return undefined
  const n=numeric(row[field],i<3)
  if(i>=4&&combineDecimals('100',n,'subtract').startsWith('-'))fail()
  return n
 })
 const [total,success,errors]=values
 if(total!==undefined&&BigInt(success??'0')+BigInt(errors??'0')>BigInt(total))fail()
 return values
}
function checkEnd(value:unknown,day:string){
 const x=timestamp(value)
 if(x!==day+'T23:59:59.000Z'&&x!==day+'T23:59:59.999Z')fail()
}
const publicEngines=new Set(['google','bing','amazon','google_maps','google_news','google_jobs','google_shopping','google_images',
 'google_scholar','google_flights','google_trends','google_videos','google_light','bing_images','bing_news','youtube','yahoo','baidu','duckduckgo','brave','yandex','naver'])
async function engineScope(slug:string){
 if(publicEngines.has(slug))return 'engine/'+slug
 const hash=await crypto.subtle.digest('SHA-256',new TextEncoder().encode('searchapi/engine/v1/'+slug))
 return 'engine/hash-'+Array.from(new Uint8Array(hash),b=>b.toString(16).padStart(2,'0')).join('')
}

export async function searchApiAnalytics(raw:unknown,day:string):Promise<SearchApiResult>{
 const r=record(raw,['search_parameters','summary','performance_by_engine','buckets'])
 const params=record(r.search_parameters,['engine','bucket','time_period_min','time_period_max'])
 const periodStart=instant(day+'T00:00:00Z',true),periodEnd=new Date(Date.parse(periodStart)+86400000).toISOString()
 if(params.engine!=='all'||params.bucket!=='daily'||timestamp(params.time_period_min)!==periodStart)fail()
 checkEnd(params.time_period_max,day)
 if(!Array.isArray(r.buckets)||r.buckets.length>1)fail()
 const account:Measures=r.summary==null?[]:measures(record(r.summary,summaryFields),summaryFields)
 if(r.buckets.length){
  const bucket=record(r.buckets[0],[...detailFields,'start_datetime','end_datetime'])
  if(timestamp(bucket.start_datetime)!==periodStart)fail()
  checkEnd(bucket.end_datetime,day)
  const values=measures(bucket,detailFields)
  for(const [i,value] of values.entries()){
   if(value===undefined)continue
   if(account[i]!==undefined&&value!==account[i])fail()
   account[i]=value
  }
 }else if(account[0]!==undefined&&account[0]!=='0')fail()
 const result:SearchApiResult={points:[],sources:[],retire:[]}
 function emit(values:Measures,resourceId:string){
  const accountScope=resourceId==='account'
  const points:RawMetric[]=[]
  for(const [i,value] of values.entries())if(value!==undefined){
   points.push(['daily_'+(accountScope?'':'engine_')+searchApiMeasures[i]![0],value,
    {periodStart,periodEnd,reportedDate:day,resourceId,coverage:accountScope?'account':'resource'}])
  }
  return points
 }
 isolate(result,sources.analytics,()=>emit(account,'account'))
 try{
  if(!Array.isArray(r.performance_by_engine))fail()
  if(r.performance_by_engine.length>512)throw new ProviderError('response_too_large')
  const seen=new Set<string>(),detail:RawMetric[]=[],totals=[0n,0n,0n],complete=[true,true,true]
  for(const item of r.performance_by_engine){
   const row=record(item,['engine',...detailFields])
   if(typeof row.engine!=='string'||!/^[a-z][a-z0-9_]{0,79}$/.test(row.engine)||row.engine==='all'||seen.has(row.engine))fail()
   seen.add(row.engine)
   const values=measures(row,detailFields)
   for(let i=0;i<3;i++){
    if(values[i]===undefined)complete[i]=false
    else totals[i]=totals[i]!+BigInt(values[i]!)
   }
   detail.push(...emit(values,await engineScope(row.engine)))
  }
  if(totals.some((v,i)=>account[i]!==undefined&&v>BigInt(account[i]!))){
   return {points:[],retire:[],sources:[sources.analytics,sources.engines].map(id=>({id,status:'unavailable',error:'invalid_response'}))}
  }
  if(totals.some((v,i)=>complete[i]&&account[i]!==undefined&&v<BigInt(account[i]!)))fail()
  result.points.push(...detail)
  result.sources.push({id:sources.engines,status:detail.length?'available':'no_data'})
 }catch(e){
  if(!(e instanceof ProviderError))throw e
  result.sources.push({id:sources.engines,status:'unavailable',error:e.code})
 }
 return result
}
