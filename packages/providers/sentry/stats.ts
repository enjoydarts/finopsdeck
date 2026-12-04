import {createProviderHttp,decimal,instant,JsonNumber,object,previousUtcDay,ProviderError,validateCredentials,
  type CollectionPage,type CollectionSource,type Manifest} from '../../plugin-sdk/src/index.ts'
import {sentryInventoryPath,sentryPageSize,sentryProjectId,sentryQueries,sentryStatsPath} from '../../plugin-sdk/src/sentry.ts'
import type {Adapter,RawMetric} from '../src/collectors.ts'
import {observations} from '../src/observations.ts'
import {sentryOutcomes} from '../src/platform-metrics.ts'

type Query=typeof sentryQueries[number]
type Options={date?:string;fetcher?:typeof fetch;receivedAt?:()=>string}
type Credentials=Record<string,string>
const invalid=():never=>{throw new ProviderError('invalid_response')}
function checked(value:unknown){
  const row=object(value)
  for(const [name,v] of Object.entries(row)){
    const k=name.toLowerCase().replaceAll('_','')
    if(['success','complete','iscomplete'].includes(k) && v!==true) invalid()
    if(['detail','error','errors','partial','ispartial','incomplete','isincomplete','truncated','istruncated','hasmore','hasnextpage',
      'next','nextpage','nextcursor','nextpagetoken','pagination','continuationtoken'].includes(k) && v!==null && v!==false &&
      v!=='' && !(Array.isArray(v)&&v.length===0)) invalid()
    if(['meta','links'].includes(k) && v!=null) checked(v)
  }
  return row
}
function quantity(value:unknown){
  if(!(value instanceof JsonNumber)) return invalid()
  const parsed=decimal(value,true)
  if(parsed.startsWith('-')) invalid()
  return parsed
}
const metric=(q:Query,category:string,outcome:string)=>outcome+'_'+(q.categories[0]==='attachment'?q.suffix:category+'_'+q.suffix)
const [requestLimit,requestsRemaining,concurrentLimit,concurrentRemaining]=[
  'api_stats_request_limit','api_stats_requests_remaining','api_stats_concurrent_limit','api_stats_concurrent_remaining'
] as const
const apiRateMetricIds=[requestLimit,requestsRemaining,concurrentLimit,concurrentRemaining].map(id=>'sentry.'+id)
const apiRateSource='sentry-api-stats-rate'
const latestResetSecond=253_402_300_799 // 9999-12-31T23:59:59Z

function rateHeader(headers:Headers,name:string):number|undefined{
  const value=headers.get('X-Sentry-Rate-Limit-'+name)
  if(value===null||!/^\d{1,16}$/.test(value))return undefined
  const count=Number(value)
  return Number.isSafeInteger(count)?count:undefined
}
function apiRateMetrics(headers:Headers,receivedAt:string):RawMetric[]{
  const points:RawMetric[]=[],scope={coverage:'resource',completeness:'unknown'} as const
  const limit=rateHeader(headers,'Limit'),remaining=rateHeader(headers,'Remaining'),reset=rateHeader(headers,'Reset')
  if(limit!==undefined && remaining!==undefined && remaining<=limit && reset!==undefined &&
    reset<=latestResetSecond && reset*1000>Date.parse(receivedAt)){
    const details={...scope,resetAt:new Date(reset*1000).toISOString()}
    points.push([requestLimit,String(limit),details],[requestsRemaining,String(remaining),details])
  }
  const concurrent=rateHeader(headers,'ConcurrentLimit'),slots=rateHeader(headers,'ConcurrentRemaining')
  if(concurrent!==undefined && slots!==undefined && slots<=concurrent){
    points.push([concurrentLimit,String(concurrent),scope],[concurrentRemaining,String(slots),scope])
  }
  return points
}
function boundary(value:unknown){
  if(typeof value!=='string'||/\.\d*[1-9]/.test(value))return invalid()
  return instant(value)
}
export function sentryReport(q:Query,project=true):Adapter{
  return {path:sentryStatsPath(q,project),auth:'bearer',history:'day',source:q.id,window:'previous_utc_day_start_end',
    decode(payload,ctx){
      const data=checked(payload),period=previousUtcDay(ctx.asOf),intervals=data.intervals
      if(boundary(data.start)!==period.periodStart || boundary(data.end)!==period.periodEnd || !Array.isArray(intervals) ||
        intervals.length<1 || intervals.length>2 || boundary(intervals[0])!==period.periodStart ||
        intervals.length===2 && boundary(intervals[1])!==period.periodEnd || !Array.isArray(data.groups)) return invalid()
      const seen=new Set<string>(),points:RawMetric[]=[]
      for(const raw of data.groups){
        const group=checked(raw),by=checked(group.by)
        if(Object.keys(by).length!==2 || !q.categories.some(k=>k===by.category) || !sentryOutcomes.some(k=>k===by.outcome)) invalid()
        const id=metric(q,by.category as string,by.outcome as string)
        const series=checked(group.series),totals=checked(group.totals),samples=series[q.field]
        if(seen.has(id) || Object.keys(series).length!==1 || Object.keys(totals).length!==1 || !Array.isArray(samples) ||
          samples.length!==intervals.length) return invalid()
        seen.add(id)
        const amounts=samples.map(quantity)
        if(amounts.reduce((sum,v)=>sum+BigInt(v),0n)!==BigInt(quantity(totals[q.field]))) invalid()
        points.push([id,amounts[0]!,{...period,coverage:'resource',completeness:project?'complete':'unknown'}])
      }
      return points
    }}
}
export const sentryPrimary=sentryReport(sentryQueries[0])
export const sentryExtraReports=sentryQueries.slice(1).map(q=>sentryReport(q))

function failure(id:string,cause:unknown):CollectionPage{
  const error=cause instanceof ProviderError?cause:new ProviderError('upstream_error')
  return {observations:[],sources:[{id,status:'unavailable',error:error.code}],error:error.code,retryAt:error.retryAt}
}
const severity=(code:CollectionPage['error'])=>code==='rate_limited'?4:code==='upstream_error'||code==='timeout'?3:code==='invalid_response'?2:code?1:0
function join(parts:CollectionPage[]):CollectionPage{
  const error=parts.map(p=>p.error).sort((a,b)=>severity(b)-severity(a))[0]
  const retryAt=Math.max(0,...parts.map(p=>p.retryAt??0))
  return {observations:parts.flatMap(p=>p.observations),sources:parts.flatMap(p=>p.sources??[]),
    refreshResourceMetrics:parts.flatMap(p=>p.refreshResourceMetrics??[]),...(error?{error}:{}),...(retryAt?{retryAt}:{})}
}
function accountOnly(manifest:Manifest,credentials:Credentials){
  if(manifest.id!=='sentry') throw new ProviderError('invalid_manifest')
  validateCredentials(manifest,credentials)
  const {projectId:_,...org}=credentials
  return org
}
function readAt(now:string,date?:string){
  if(date===undefined)return instant(now,true)
  const midnight=instant(date+'T00:00:00Z',true)
  const end=new Date(Date.parse(midnight)+86_400_000).toISOString()
  if(end>instant(now,true))throw new ProviderError('invalid_timestamp')
  return end
}
async function reportSet(manifest:Manifest,values:Credentials,resourceId:string,now:string,options:Options){
  const asOf=readAt(now,options.date),project=values.projectId!==undefined
  const parts:CollectionPage[]=[]
  const read=async(query:Query):Promise<CollectionPage>=>{
    const adapter=sentryReport(query,project),id=resourceId+'/'+query.id
    const fetcher=options.fetcher??fetch
    // The combined event-count response is the one current sample for this caller and endpoint.
    const captureRate=!project && options.date===undefined && query.id==='sentry-event-count'
    let receipt:{headers:Headers;observedAt:string}|undefined
    const readResponse:typeof fetch=async(input,init)=>{
      const response=await fetcher(input,init)
      if(response.status===200)receipt={headers:response.headers,observedAt:instant(options.receivedAt?.()??now,true)}
      return response
    }
    try{
      const data=await createProviderHttp(manifest,adapter,values,captureRate?readResponse:fetcher,undefined,asOf).get()
      const raw=adapter.decode(checked(data),{manifest,asOf,resourceId})
      const observedAt=instant(options.receivedAt?.()??now,true)
      const points=raw.length?observations({manifest,asOf:observedAt,resourceId},raw):[]
      const sources:CollectionSource[]=[{id,status:points.length?'available':'no_data'}]
      const metricIds=query.categories.flatMap(category=>sentryOutcomes.map(outcome=>'sentry.'+metric(query,category,outcome)))
      const refreshResourceMetrics=options.date?[]:[{resourceId,metricIds}]
      if(receipt){
        const rate=apiRateMetrics(receipt.headers,receipt.observedAt)
        if(rate.length)points.push(...observations({manifest,asOf:receipt.observedAt,resourceId},rate))
        sources.push({id:apiRateSource,status:rate.length?'available':'no_data'})
        refreshResourceMetrics.push({resourceId,metricIds:apiRateMetricIds})
      }
      return {observations:points,sources,refreshResourceMetrics}
    }catch(cause){return failure(id,cause)}
  }
  for(let i=0;i<sentryQueries.length;i+=2){
    parts.push(...await Promise.all(sentryQueries.slice(i,i+2).map(read)))
  }
  return join(parts)
}

export async function listSentryResources(manifest:Manifest,credentials:Credentials,observedAt:string,fetcher:typeof fetch=fetch,cursor?:string){
  try{
    const values=accountOnly(manifest,credentials)
    const result=object(await createProviderHttp(manifest,{path:sentryInventoryPath,auth:'bearer',pageParameter:'cursor_only'},
      values,fetcher,undefined,instant(observedAt,true)).get(cursor))
    const rows=result.items
    if(!Array.isArray(rows) || rows.length>sentryPageSize || result.next!==undefined && rows.length!==sentryPageSize) return invalid()
    const seen=new Set<string>()
    const resources=rows.map(raw=>{
      const row=checked(raw)
      if(typeof row.id!=='string'||!sentryProjectId.test(row.id)||seen.has(row.id)||typeof row.name!=='string'||
        !row.name.trim()||row.name.length>256)return invalid()
      if(row.organization!=null){
        const org=checked(row.organization)
        if(/^\d+$/.test(values.organization!) ? org.id!==values.organization : org.slug!==values.organization) invalid()
      }
      seen.add(row.id)
      return {id:'project/'+row.id,name:row.name}
    })
    return {resources,sources:[{id:'sentry-inventory',status:resources.length?'available':'no_data'} as CollectionSource],
      ...(typeof result.next==='string'?{nextCursor:result.next}:{})}
  }catch(cause){
    const error=cause instanceof ProviderError?cause:new ProviderError('upstream_error')
    throw new ProviderError(error.code,error.retryAt,error.httpStatus,[{id:'sentry-inventory',status:'unavailable',error:error.code}])
  }
}
export async function collectSentryAccountReports(manifest:Manifest,credentials:Credentials,observedAt:string,options:Options={}){
  const values=accountOnly(manifest,credentials)
  return reportSet(manifest,values,'organization/'+values.organization+'/accessible-projects',observedAt,options)
}
export async function collectSentryResourcePage(manifest:Manifest,credentials:Credentials,ids:readonly string[],observedAt:string,options:Options={}):Promise<CollectionPage>{
  const org=accountOnly(manifest,credentials)
  if(ids.length>sentryPageSize||new Set(ids).size!==ids.length||ids.some(id=>!id.startsWith('project/')||!sentryProjectId.test(id.slice(8)))) invalid()
  return join(await Promise.all(ids.map(id=>reportSet(manifest,{...org,projectId:id.slice(8)},id,observedAt,options))))
}
export async function collectSentryPage(manifest:Manifest,credentials:Credentials,now:string,fetcher:typeof fetch=fetch,cursor?:string,date?:string,receivedAt?:()=>string):Promise<CollectionPage>{
  const options={fetcher,date,receivedAt}
  const pages:CollectionPage[]=cursor?[]:[await collectSentryAccountReports(manifest,credentials,now,options)]
  let inventory
  try {inventory=await listSentryResources(manifest,credentials,now,fetcher,cursor)}
  catch(cause){
    if(cause instanceof ProviderError && cause.code==='unsupported_cursor')throw cause
    return join([...pages,failure('sentry-inventory',cause)])
  }
  const projectPage=await collectSentryResourcePage(manifest,credentials,inventory.resources.map(r=>r.id),now,options)
  const result=join([...pages,{observations:[],sources:inventory.sources},projectPage])
  return {...result,resources:inventory.resources,nextCursor:inventory.nextCursor}
}
