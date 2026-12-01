import {createProviderHttp,instant,previousUtcDay,ProviderError,validateCredentials,
  type CollectionPage,type Manifest,type ProviderErrorCode} from '../../plugin-sdk/src/index.ts'
import {observations} from '../src/observations.ts'
import type {Adapter,RawMetric} from '../src/collectors.ts'
import {current,daily,invalid,master,organization,plans,report,verticals} from './data.ts'
import {brevoSources as sources,masterFeatures} from './definition.ts'
import {collectSubaccounts,initialSubaccountCursor} from './subaccounts.ts'

type Credentials=Record<string,string>
type Mode={expectedOrg:string}
type Source=Exclude<keyof typeof sources,'inventory'|'child'>
export const brevoToday:Adapter={auth:'brevo',path:'/v3/smtp/statistics/aggregatedReport?days=1',source:sources.today,
  decode:(payload,ctx)=>current(payload,ctx.asOf)}
const metrics:Record<Source,readonly string[]>={
  plans:['account_plan_credits'],verticals:['vertical_active','vertical_allocated_credits','vertical_purchased_seats','vertical_used_seats'],
  today:['today_requests','today_delivered','today_event_count'],email:['daily_event_count'],sms:['daily_sms_event_count'],
  master:['master_subaccounts',...masterFeatures.map(([,key])=>key)]
}
function accountRead(manifest:Manifest,credentials:Credentials,fetcher:typeof fetch,bearer:boolean){
  return createProviderHttp(manifest,{path:'/v3/account',auth:bearer?'bearer':'brevo'},credentials,fetcher).get()
}
export async function readBrevoOrg(manifest:Manifest,accessToken:string,fetcher:typeof fetch=fetch){
  return organization(await accountRead(manifest,{apiKey:accessToken},fetcher,true))
}
export async function collectBrevoPage(manifest:Manifest,credentials:Credentials,observedAt:string,fetcher:typeof fetch=fetch,
  date?:string,receivedAt?:()=>string,oauth?:Mode,cursor?:string):Promise<CollectionPage>{
  validateCredentials(manifest,credentials)
  const at=instant(observedAt,true),clock=()=>instant(receivedAt?.()??at,true)
  // The native date has no zone. At UTC-12 the day closes last.
  const lastClosed=previousUtcDay(new Date(Date.parse(at)-12*3_600_000).toISOString()).periodStart.slice(0,10)
  const day=date??lastClosed
  if(!/^\d{4}-\d\d-\d\d$/.test(day)||instant(day+'T00:00:00Z',true).slice(0,10)!==day||day>lastClosed)throw new ProviderError('invalid_timestamp')
  const read=(path:string)=>createProviderHttp(manifest,{path,auth:oauth?'bearer':'brevo'},credentials,fetcher,undefined,at).get()
  if(cursor!==undefined){
    if(date!==undefined||oauth)throw new ProviderError('unsupported_cursor')
    return collectSubaccounts(manifest,cursor,read,clock)
  }
  let nextCursor:string|undefined
  let noChildren=false
  let account:Promise<unknown>|undefined
  if(oauth||!date){
    account=accountRead(manifest,credentials,fetcher,!!oauth)
    if(oauth&&organization(await account)!==oauth.expectedOrg)throw new ProviderError('unauthorized')
  }
  async function capture(name:Source,decode:()=>Promise<RawMetric[]>):Promise<CollectionPage>{
    try{
      const raw=await decode()
      return {observations:raw.length?observations({manifest,resourceId:'account',asOf:clock()},raw):[],
        sources:[{id:sources[name],status:raw.length?'available':'no_data'}],
        ...(!date?{refreshMetricIds:metrics[name].map(key=>'brevo.'+key)}:{})}
    }catch(cause){
      const err=cause instanceof ProviderError?cause:invalid()
      return {observations:[],sources:[{id:sources[name],status:'unavailable',error:err.code}],error:err.code,retryAt:err.retryAt}
    }
  }
  const range='startDate='+day+'&endDate='+day
  const channels=[
    capture('email',async()=>daily(await read('/v3/smtp/statistics/reports?limit=2&'+range),day,false)),
    capture('sms',async()=>daily(await read('/v3/transactionalSMS/statistics/reports?'+range),day,true))
  ]
  if(!date){
    channels.push(capture('plans',async()=>plans(await account!)),capture('verticals',async()=>verticals(await account!)),
      capture('today',async()=>current(await read(brevoToday.path),clock())))
    if(!oauth){
      // The provider's enterprise flag identifies accounts eligible for the corporate route.
      const enterprise=await account!.then(value=>report(value).enterprise).catch(()=>undefined)
      if(enterprise===true)channels.push(capture('master',async()=>{
        const body=await read('/v3/corporate/masterAccount'),values=master(body)
        nextCursor=initialSubaccountCursor(body)
        return values
      }))
      else if(enterprise===false){
        noChildren=true
        channels.push(Promise.resolve({observations:[],refreshMetricIds:metrics.master.map(key=>'brevo.'+key)}))
      }
    }
  }
  const results=await Promise.all(channels)
  const priority:ProviderErrorCode[]=['rate_limited','timeout','upstream_error','response_too_large','invalid_response','unauthorized']
  const error=priority.find(code=>results.some(r=>r.error===code))??results.find(r=>r.error)?.error
  const retryAt=Math.max(0,...results.map(r=>r.retryAt??0))||undefined
  const evidence=results.flatMap(r=>r.sources??[])
  if(evidence.every(s=>s.status==='unavailable'))throw new ProviderError(error??'invalid_response',retryAt,undefined,evidence)
  return {observations:results.flatMap(r=>r.observations),sources:evidence,...(nextCursor?{nextCursor}:{}),
    ...(noChildren?{resources:[],completedResourcePrefixes:['subaccount/']}:{}),...(!date?{refreshMetricIds:results.flatMap(r=>r.refreshMetricIds??[])}:{}),
    ...(error?{error}:{}),...(retryAt?{retryAt}:{})}
}
