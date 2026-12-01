import {createProviderHttp,instant,ProviderError,validateCredentials,type CollectionPage,type CollectionSource,type Manifest,type ProviderErrorCode} from '../../plugin-sdk/src/index.ts'
import {plivoCursor,plivoDayPages,plivoPaths,plivoWindow,type PlivoRead} from '../../plugin-sdk/src/plivo.ts'
import {observations,type Adapter,type RawMetric} from '../src/collectors.ts'
import {bad,childRows,otherKeys,otherRows,profile,profileKeys,spend,summary,trafficKeys,trafficRows} from './data.ts'

export const plivoAccount:Adapter={path:plivoPaths.account,auth:'basic',plivoRead:'account',source:'plivo-account',
  resourceId:credentials=>'organization/'+credentials.authId,refreshMetrics:profileKeys,
  decode:(body,ctx)=>profile(body,ctx.resourceId.slice('organization/'.length))}
export async function collectPlivoPage(manifest:Manifest,credentials:Record<string,string>,now:string,fetcher:typeof fetch=fetch,
  date?:string,receivedAt?:()=>string):Promise<CollectionPage>{
  validateCredentials(manifest,credentials)
  const id=credentials.authId!,resourceId='organization/'+id
  const reference=instant(now,true)
  let windowAsOf=reference
  if(date!==undefined){
    if(!/^\d{4}-\d\d-\d\d$/.test(date))throw new ProviderError('invalid_timestamp')
    windowAsOf=new Date(Date.parse(instant(date+'T00:00:00Z',true))+86_400_000).toISOString()
    if(windowAsOf>reference)throw new ProviderError('invalid_timestamp')
  }
  const tasks:Promise<CollectionPage>[]=[]
  const clock=()=>receivedAt?instant(receivedAt(),true):reference
  function capture(source:string,keys:string[],task:()=>Promise<RawMetric[]>){
    tasks.push((async():Promise<CollectionPage>=>{
      try{
        const raw=await task()
        return {observations:raw.length?observations({manifest,asOf:clock(),resourceId},raw):[],
          sources:[{id:source,status:raw.length?'available':'no_data'}],
          ...(date===undefined?{refreshMetricIds:keys.map(key=>'plivo.'+key)}:{})}
      }catch(cause){
        const error=cause instanceof ProviderError?cause:new ProviderError('invalid_response')
        return {observations:[],sources:[{id:source,status:'unavailable',error:error.code}],error:error.code,retryAt:error.retryAt}
      }
    })())
  }
  const client=(read:PlivoRead)=>createProviderHttp(manifest,{auth:'basic',plivoRead:read,
    path:read==='account'?plivoPaths.account:plivoPaths.summary},credentials,fetcher,undefined,windowAsOf)
  if(date===undefined)capture('plivo-account',profileKeys,async()=>profile(await client('account').get(),id))
  const dayClient=client('day')
  const first=dayClient.get().then(value=>summary(value,id,'day',windowAsOf,true))
  capture('plivo-day-total',['daily_reported_spend'],async()=>{
    const page=await first
    return [['daily_reported_spend',spend(page),{...page.period,currency:page.currency,coverage:'account',costEvidence:{billingAccountId:id}}]]
  })
  capture('plivo-day-subaccounts',['daily_subaccount_spend'],async()=>childRows(await first))
  capture('plivo-day-other-charges',otherKeys,async()=>otherRows(await first))
  capture('plivo-day-traffic',trafficKeys,async()=>{
    const pages=[await first],seen=new Set<string>()
    while(pages.at(-1)!.ref!==undefined){
      const last=pages.at(-1)!
      const cursor=plivoCursor(last.ref)
      if(!last.usage.length||seen.has(cursor)||pages.length>=plivoDayPages)throw bad()
      seen.add(cursor)
      pages.push(summary(await dayClient.get(cursor),id,'day',windowAsOf,false))
    }
    return trafficRows(pages)
  })
  const month=(read:'closed-month'|'month-to-date',source:string,metric:string)=>capture(source,[metric],async()=>{
    const period=plivoWindow(read,windowAsOf)
    if(period.periodStart===period.periodEnd)return []
    const page=summary(await client(read).get(),id,read,windowAsOf,true)
    return [[metric,spend(page),{...period,currency:page.currency,coverage:'account'}]]
  })
  if(date===undefined||windowAsOf.slice(8,10)==='01')month('closed-month','plivo-closed-month-total','closed_month_reported_spend')
  if(date===undefined)month('month-to-date','plivo-month-to-date-total','month_to_date_reported_spend')
  const results=await Promise.all(tasks)
  const sources=results.flatMap(r=>r.sources??[]) as CollectionSource[]
  const priority:ProviderErrorCode[]=['rate_limited','timeout','upstream_error','response_too_large','unauthorized','invalid_response']
  const error=priority.find(code=>results.some(r=>r.error===code))??results.find(r=>r.error)?.error
  const retryAt=Math.max(0,...results.map(r=>r.retryAt??0))||undefined
  if(sources.every(s=>s.status==='unavailable'))throw new ProviderError(error??'invalid_response',retryAt,undefined,sources)
  return {observations:results.flatMap(r=>r.observations),sources,...(date===undefined?{refreshMetricIds:results.flatMap(r=>r.refreshMetricIds??[])}:{}),
    ...(error?{error}:{}),...(retryAt?{retryAt}:{})}
}
