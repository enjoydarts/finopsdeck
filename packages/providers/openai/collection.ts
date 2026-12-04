import {createProviderHttp,decimal,instant,object,previousUtcDay,ProviderError,validateCredentials,
  type CollectionPage,type CollectionSource,type Manifest,type ProviderObservation} from '../../plugin-sdk/src/index.ts'
import {observations,type ReadContext} from '../src/collectors.ts'
import {openaiSpendAlerts} from '../src/budget-reports.ts'
import {openaiUsageFields} from '../src/priority-metrics.ts'
import {openaiDailyMetrics,openaiSpendLimit,openaiUsagePath} from '../src/report-adapters.ts'
import {checkedOpenAiCostOrganizationId} from './cost-breakdown.ts'

const secondsPerDay = 86_400
export const openaiSnapshotDays = 31
const maxNativePages = 3
const maxPassMilliseconds = 35_000
const costPath = '/v1/organization/costs'
const spendLimitPath = '/v1/organization/spend_limit'
const spendAlertsPath = '/v1/organization/spend_alerts'
interface Source {path:string;keys:string[];report?:string}
const usageSources:Source[]=Object.entries(openaiUsageFields).map(([report,fields])=>({
 path:openaiUsagePath(report),report,keys:fields.map(([,key])=>key)
}))
const settings:Source[]=[
 {path:spendLimitPath,keys:['monthly_spend_limit']},
 {path:spendAlertsPath,keys:['monthly_spend_alert']}
]
const costs:Source={path:costPath,report:'costs',keys:['daily_cost']}
class YieldSource extends Error {}

type Read = (path:string) => Promise<Record<string,unknown>>

async function dailySeries(read:Read,ctx:ReadContext,report:string,path:string,start:number,end:number) {
  const days=(end-start)/secondsPerDay
  const params = new URLSearchParams({bucket_width:'1d',limit:String(days),start_time:String(start),end_time:String(end)})
  const points:ProviderObservation[] = []
  const buckets = new Set<number>()
  const cursors = new Set<string>()
  let organizationId: string | undefined
  for (;;) {
    if(cursors.size>=maxNativePages)throw new ProviderError('response_too_large')
    const page = await read(path + '?' + params)
    if (page.object !== 'page' || !Array.isArray(page.data) || page.data.length > days ||
      typeof page.has_more !== 'boolean') throw new ProviderError('invalid_response')
    for (const raw of page.data) {
      const bucket = object(raw)
      const timestamp = Number(decimal(bucket.start_time,true))
      if (!Number.isSafeInteger(timestamp) || timestamp < start || timestamp >= end ||
        timestamp % secondsPerDay || buckets.has(timestamp)) throw new ProviderError('invalid_response')
      buckets.add(timestamp)
      const period = {periodStart:new Date(timestamp * 1000).toISOString(),periodEnd:new Date((timestamp + secondsPerDay) * 1000).toISOString()}
      const values = openaiDailyMetrics(report,bucket,period)
      if (report === 'costs' && Array.isArray(bucket.results) && bucket.results.length) {
        const row = object(bucket.results[0])
        organizationId = checkedOpenAiCostOrganizationId(row.organization_id,organizationId)
      }
      if (values.length) points.push(...observations(ctx,values))
    }
    if (!page.has_more) {
      if (page.next_page !== null || (report !== 'costs' && days === 1 && buckets.size !== 1)) throw new ProviderError('invalid_response')
      return points
    }
    const cursor = page.next_page
    if (!page.data.length || typeof cursor !== 'string' || !cursor.length || cursor.length > 2048 ||
      /[\x00-\x1f\x7f]/.test(cursor) || cursors.has(cursor)) throw new ProviderError('invalid_response')
    cursors.add(cursor)
    params.set('page',cursor)
  }
}

function reportingWindow(asOf:string,cursor:string|undefined,date:string|undefined,sources:number){
 const latest=previousUtcDay(asOf).periodStart.slice(0,10)
 const mode=date===undefined?'snapshot':'history'
 let day=date??latest,index=0
 if(cursor!==undefined){
  const match=/^oa1:(snapshot|history):(\d{4}-\d\d-\d\d):(0|[1-9]\d?)$/.exec(cursor)
  if(!match||match[1]!==mode||date!==undefined&&date!==match[2]||Number(match[3])>=sources)throw new ProviderError('unsupported_cursor')
  day=match[2]!
  index=Number(match[3])
 }
 let midnight:number
 try{midnight=Date.parse(instant(day+'T00:00:00Z',true))/1000}
 catch{throw new ProviderError(cursor===undefined?'invalid_timestamp':'unsupported_cursor')}
 if(day>latest)throw new ProviderError(cursor===undefined?'invalid_timestamp':'unsupported_cursor')
 const end=midnight+secondsPerDay
 return {index,end,start:end-(date===undefined?openaiSnapshotDays:1)*secondsPerDay,cursor:(index:number)=>'oa1:'+mode+':'+day+':'+index}
}

async function readSource(source:Source,read:Read,ctx:ReadContext,start:number,end:number){
 if(source.report)return dailySeries(read,ctx,source.report,source.path,start,end)
 const values=source.path===spendLimitPath?openaiSpendLimit(await read(source.path)):openaiSpendAlerts(await read(source.path+'?limit=100'))
 return values.length?observations(ctx,values):[]
}

/** Sequential, independently complete reports; a cursor retries the whole uncommitted source. */
export async function collectOpenAIPage(manifest:Manifest,credentials:Record<string,string>,observedAt:string,
 fetcher:typeof fetch=fetch,cursor?:string,date?:string):Promise<CollectionPage>{
 const sources=date===undefined?[...usageSources,...settings,costs]:[...usageSources,costs]
 const budget=manifest.jobs[0]?.maxRequests
 if(manifest.id!=='openai'||manifest.allowedOrigins.length!==1||manifest.allowedOrigins[0]!=='https://api.openai.com'||
  !budget||budget<sources.length)throw new ProviderError('invalid_manifest')
 validateCredentials(manifest,credentials)
 const now=instant(observedAt,true),window=reportingWindow(now,cursor,date,sources.length)
 const ctx={manifest,resourceId:'account',asOf:now},deadline=Date.now()+maxPassMilliseconds
 const fetchCosts:typeof fetch=async (input,init)=>{
  const response=await fetcher(input,init)
  if(response.ok&&(response.status!==200||response.headers.has('content-range'))){
   void response.body?.cancel().catch(()=>{})
   throw new ProviderError('invalid_response')
  }
  return response
 }
 let requests=0
 const read:Read=async path=>{
  if(requests>=budget||requests>0&&Date.now()>=deadline)throw new YieldSource()
  requests++
  const transport=path.startsWith(costPath+'?')?fetchCosts:fetcher
  return object(await createProviderHttp(manifest,{auth:'bearer',path},credentials,transport,undefined,now).get())
 }
 const latest=new Map<string,ProviderObservation>()
 const historicalObservations:ProviderObservation[]=[],outcomes:CollectionSource[]=[],refreshMetricIds:string[]=[]
 let failure:ProviderError|undefined,nextCursor:string|undefined
 for(let i=window.index;i<sources.length;i++){
  const source=sources[i]!
  try{
   const points=await readSource(source,read,ctx,window.start,window.end)
   outcomes.push({id:source.path,status:points.length?'available':'no_data'})
   if(!date)refreshMetricIds.push(...source.keys.map(key=>'openai.'+key))
   for(const p of points){
    const key=JSON.stringify([p.metricId,p.resourceId,p.currency]),previous=latest.get(key)
    if(!previous||(p.periodStart??'')>(previous.periodStart??'')){
     if(previous)historicalObservations.push(previous)
     latest.set(key,p)
    }else historicalObservations.push(p)
   }
  }catch(cause){
   if(cause instanceof YieldSource){nextCursor=window.cursor(i);break}
   const error=cause instanceof ProviderError?cause:new ProviderError('upstream_error')
   outcomes.push({id:source.path,status:'unavailable',error:error.code})
   console.warn('provider_report_failed','openai',source.path,error.code,error.httpStatus??null,error.retryAt??null)
   if(source.path===spendLimitPath&&error.httpStatus===404)continue
   if(error.code==='rate_limited'||error.httpStatus===503){
    failure=error
    nextCursor=window.cursor(i)
    break
   }
   if(!failure||error.code==='billing_limit')failure=error
   if(error.httpStatus===401||error.code==='billing_limit')break
  }
 }
 if(failure&&!nextCursor&&outcomes.every(s=>s.status==='unavailable')){
  throw new ProviderError(failure.code,failure.retryAt,failure.httpStatus,outcomes)
 }
 const costsComplete=outcomes.some(source=>source.id===costPath&&source.status!=='unavailable')
 return {observations:[...latest.values()],historicalObservations,sources:outcomes,refreshMetricIds,
  ...(costsComplete?{completedDailyCostWindow:{start:new Date(window.start*1000).toISOString().slice(0,10),
   end:new Date(window.end*1000).toISOString().slice(0,10)}}:{}),
  ...(nextCursor?{nextCursor}:{}),...(failure?{error:failure.code}:{}),...(failure?.retryAt?{retryAt:failure.retryAt}:{})}
}

export const collectOpenAISnapshot=collectOpenAIPage
