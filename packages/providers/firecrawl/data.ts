import {decimal,instant,JsonNumber,object,ProviderError} from '../../plugin-sdk/src/index.ts'
import type {RawMetric} from '../src/collectors.ts'

const dayMs=86_400_000
export const firecrawlHistoryFloor=(now:number)=>new Date((Math.ceil(now/dayMs)-90)*dayMs).toISOString().slice(0,10)
export const firecrawlLatestDate=(now:number)=>new Date((Math.floor(now/dayMs)-1)*dayMs).toISOString().slice(0,10)
export const invalid=():never=>{throw new ProviderError('invalid_response')}
function fields(raw:unknown,keys:readonly string[]){
 const row=object(raw)
 if(Object.keys(row).some(key=>!keys.includes(key)))invalid()
 return row
}
function envelope(raw:unknown,keys:readonly string[]){
 const r=fields(raw,['success',...keys])
 if(r.success!==true)invalid()
 return r
}
function quantity(value:unknown,signed=false,integral=false){
 if(!(value instanceof JsonNumber))invalid()
 const n=decimal(value)
 if((!signed&&n.startsWith('-'))||(integral&&n.includes('.')))invalid()
 return n
}
function timestamp(value:unknown){
 if(typeof value!=='string'||/[1-9]/.test((/\.(\d+)/.exec(value)?.[1]??'').slice(3)))invalid()
 return instant(value)
}
export function balance(raw:unknown,meter:'tokens'|'credits',at:string):RawMetric[]{
 const suffix=meter==='credits'?'Credits':'Tokens',stock='remaining'+suffix,grant='plan'+suffix
 const r=fields(envelope(raw,['data']).data,[stock,grant,'billingPeriodStart','billingPeriodEnd'])
 const start=r.billingPeriodStart==null?undefined:timestamp(r.billingPeriodStart)
 const end=r.billingPeriodEnd==null?undefined:timestamp(r.billingPeriodEnd)
 if((start&&start>at)||(end&&end<at)||(start&&end&&start>=end))invalid()
 const window={...(start?{periodStart:start}:{}),...(end?{periodEnd:end}:{})}
 const out:RawMetric[]=[]
 if(r[stock]!=null){
  const value=quantity(r[stock],true)
  // The service can encode an unlimited balance without a finite remaining value as zero.
  out.push(['remaining_'+meter,value,{...window,...(value==='0'?{completeness:'unknown' as const}:{})}])
 }
 if(r[grant]!=null)out.push(['plan_'+meter,quantity(r[grant]),window])
 if(!out.length)invalid()
 return out
}
export function queue(raw:unknown,at:string):RawMetric[]{
 const r=envelope(raw,['jobsInQueue','activeJobsInQueue','waitingJobsInQueue','maxConcurrency','mostRecentSuccess'])
 const keys=[['jobsInQueue','queue_jobs'],['activeJobsInQueue','active_queue_jobs'],['waitingJobsInQueue','waiting_queue_jobs'],['maxConcurrency','queue_concurrency_limit']] as const
 const out:RawMetric[]=[]
 for(const [field,key] of keys)if(r[field]!=null)out.push([key,quantity(r[field],false,true)])
 if(r.jobsInQueue!=null&&r.activeJobsInQueue!=null&&r.waitingJobsInQueue!=null&&
   BigInt(quantity(r.jobsInQueue))!==BigInt(quantity(r.activeJobsInQueue))+BigInt(quantity(r.waitingJobsInQueue)))invalid()
 if(r.mostRecentSuccess!=null){
  const last=timestamp(r.mostRecentSuccess)
  if(last>at)invalid()
  out.push(['seconds_since_queue_success',String((Date.parse(at)-Date.parse(last))/1000)])
 }
 if(!out.length)invalid()
 return out
}
export function concurrency(raw:unknown):RawMetric[]{
 const r=envelope(raw,['concurrency','maxConcurrency']),out:RawMetric[]=[]
 if(r.concurrency!=null)out.push(['concurrent_jobs',quantity(r.concurrency,false,true)])
 if(r.maxConcurrency!=null)out.push(['concurrency_limit',quantity(r.maxConcurrency,false,true)])
 if(!out.length)invalid()
 return out
}
export type HistorySource='monthly'|'monthly_tokens'|'daily'|'endpoints'
const publishedEndpoints=new Set(['alexandria','scrape','crawl','batch_scrape','search','extract','llmstxt','deep_research','map','agent','browser','interact','monitor','parse','unknown','other'])
export function closedPeriods(raw:unknown,source:HistorySource,at:string):RawMetric[]{
 const daily=source==='daily'||source==='endpoints',token=source==='monthly_tokens'
 const r=envelope(raw,daily?['bin','periods']:['periods'])
 if((daily&&r.bin!=='day')||!Array.isArray(r.periods))return invalid()
 if(r.periods.length>3000)throw new ProviderError('response_too_large')
 const field=token?'tokensUsed':'creditsUsed',alias=token?'totalTokens':'totalCredits'
 const metric={monthly:'period_usage',monthly_tokens:'period_token_equivalent',daily:'daily_credits',endpoints:'daily_endpoint_credits'}[source]
 const floor=firecrawlHistoryFloor(Date.parse(at)),seen=new Set<string>(),out:RawMetric[]=[]
 for(const item of r.periods){
  const p=fields(item,['startDate','endDate','apiKey',field,alias,...(source==='endpoints'?['endpoint']:[])])
  if(p.apiKey!=null)invalid()
  let resourceId='account'
  if(source==='endpoints'){
   if(typeof p.endpoint!=='string'||!publishedEndpoints.has(p.endpoint.toLowerCase()))invalid()
   resourceId='endpoint/'+String(p.endpoint).toLowerCase()
  }
  const value=quantity(p[field]??p[alias])
  if(p[field]!=null&&p[alias]!=null&&value!==quantity(p[alias]))invalid()
  if(p.startDate===null||p.endDate===null)continue
  const start=timestamp(p.startDate),nativeEnd=timestamp(p.endDate),s=Date.parse(start)
  if(s%dayMs!==0||(!daily&&start.slice(8,10)!=='01'))invalid()
  const next=new Date(start)
  if(daily)next.setUTCDate(next.getUTCDate()+1)
  else next.setUTCMonth(next.getUTCMonth()+1)
  const end=next.toISOString(),distance=next.valueOf()-Date.parse(nativeEnd)
  if(![0,1,1000].includes(distance))invalid()
  const identity=resourceId+'@'+start
  if(seen.has(identity))invalid()
  seen.add(identity)
  if(start.slice(0,10)<floor||end>at)continue
  const reportedDate=new Date(next.valueOf()-1).toISOString().slice(0,10)
  out.push([metric,value,{resourceId,periodStart:start,periodEnd:source==='monthly'?nativeEnd:end,reportedDate}])
 }
 return out
}
export class Activity{
 readonly seen=new Set<string>()
 readonly counts=new Map<string,number>()
 private previous=''
 append(raw:unknown,requestedAt:string,at:string){
  const r=envelope(raw,['data','cursor','has_more'])
  if(!Array.isArray(r.data)||r.data.length>100||typeof r.has_more!=='boolean')return invalid()
  if(r.has_more&&r.data.length!==100)invalid()
  let expected=''
  for(const item of r.data){
   const p=fields(item,['id','endpoint','api_version','created_at','target'])
   const id=p.id,endpoint=p.endpoint,created=p.created_at
   if(typeof id!=='string'||!/^[a-f\d]{8}(-[a-f\d]{4}){3}-[a-f\d]{12}$/.test(id)||this.seen.has(id)||
      typeof endpoint!=='string'||!publishedEndpoints.has(endpoint)||typeof created!=='string')return invalid()
   // ClickHouse also renders the server's UTC cutoff as a space-separated DateTime64.
   const utc=timestamp(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d(?:\.\d{1,3})?$/.test(created)?created.replace(' ','T')+'Z':created)
   if(utc>at||Date.parse(utc)<Date.parse(requestedAt)-dayMs)invalid()
   // The underlying ClickHouse UUID column orders the second 64-bit half first.
   const sort=utc+'/'+id.slice(19)+id.slice(0,18)
   if(this.previous&&sort>=this.previous)invalid()
   this.previous=sort
   this.seen.add(id);this.counts.set(endpoint,(this.counts.get(endpoint)??0)+1)
   expected=btoa(created+':'+id).replaceAll('+','-').replaceAll('/','_').replace(/=+$/,'')
  }
  if(r.has_more){if(r.cursor!==expected)invalid();return expected}
  if(r.cursor!==null)invalid()
  return undefined
 }
 finish():RawMetric[]{
  return [['recent_activity_jobs',String(this.seen.size)],
   ...Array.from(this.counts,([endpoint,n]):RawMetric=>['recent_endpoint_jobs',String(n),{resourceId:'endpoint/'+endpoint}])]
 }
}
