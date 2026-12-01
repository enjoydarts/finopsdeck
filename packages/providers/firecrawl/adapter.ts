import {createProviderHttp,instant,ProviderError,validateCredentials,type CollectionPage,type CollectionSource,type Endpoint,type Manifest} from '../../plugin-sdk/src/index.ts'
import type {Adapter,RawMetric} from '../src/collectors.ts'
import {observations} from '../src/observations.ts'
import {Activity,balance,closedPeriods,concurrency,firecrawlHistoryFloor,firecrawlLatestDate,queue,type HistorySource} from './data.ts'
export {firecrawlHistoryFloor,firecrawlLatestDate} from './data.ts'

const auth='firecrawl-report-read'
const creditPath='/v2/team/credit-usage',tokenPath='/v2/team/token-usage'
export const firecrawlAdapter:Adapter={auth,path:creditPath,source:'firecrawl-credits',decode:(raw,ctx)=>balance(raw,'credits',ctx.asOf)}
type Read={id:string;endpoint:Endpoint;decode:(raw:unknown,at:string)=>RawMetric[];history?:HistorySource}
type Report={id:string;at:string;points?:RawMetric[];history?:HistorySource;error?:ProviderError}
const current:Read[]=[
 {id:'firecrawl-credits',endpoint:{auth,path:creditPath},decode:(r,at)=>balance(r,'credits',at)},
 {id:'firecrawl-tokens',endpoint:{auth,path:tokenPath},decode:(r,at)=>balance(r,'tokens',at)},
 {id:'firecrawl-concurrency',endpoint:{auth,path:'/v2/concurrency-check'},decode:concurrency},
 {id:'firecrawl-queue',endpoint:{auth,path:'/v2/team/queue-status'},decode:queue}
]
const historical:Read[]=([
 ['monthly','firecrawl-monthly-credits',creditPath],
 ['monthly_tokens','firecrawl-monthly-tokens',tokenPath],
 ['daily','firecrawl-daily-credits',creditPath],
 ['endpoints','firecrawl-daily-endpoints',creditPath]
] as const).map(([history,id,base])=>({id,history,
 endpoint:{auth,path:base+'/historical',...(history==='daily'?{firecrawlRead:'daily'}:history==='endpoints'?{firecrawlRead:'daily_endpoint'}:{})},
 decode:(raw,at)=>closedPeriods(raw,history,at)}))
function previousMonthEnd(at:string){
 return new Date(Date.parse(at.slice(0,7)+'-01T00:00:00Z')-1).toISOString().slice(0,10)
}
export async function collectFirecrawlPage(manifest:Manifest,credentials:Record<string,string>,asOf:string,fetcher:typeof fetch=fetch,date?:string,receivedAt?:()=>string):Promise<CollectionPage>{
 validateCredentials(manifest,credentials)
 const now=instant(asOf,true),clock=()=>instant(receivedAt?.()??now,true),started=clock()
 const ms=Date.parse(started)
 if(date!==undefined&&(!/^\d{4}-\d\d-\d\d$/.test(date)||instant(date+'T00:00:00Z',true).slice(0,10)!==date||
  date<firecrawlHistoryFloor(ms)||date>firecrawlLatestDate(ms)))throw new ProviderError('invalid_timestamp')
 const read=(endpoint:Endpoint)=>createProviderHttp(manifest,endpoint,credentials,fetcher,undefined,now).get()
 const failure=(id:string,e:unknown):Report=>({id,at:clock(),error:e instanceof ProviderError?e:new ProviderError('invalid_response')})
 async function report(source:Read):Promise<Report>{
  try{
   const raw=await read(source.endpoint),at=clock()
   return {id:source.id,at,points:source.decode(raw,at),history:source.history}
  }catch(e){return failure(source.id,e)}
 }
 async function recent():Promise<Report>{
  const id='firecrawl-activity',activity=new Activity()
  let firecrawlCursor:string|undefined
  try{
   for(let i=0;i<4;i++){
    const requestedAt=clock()
    const raw=await read({auth,path:'/v2/team/activity',...(firecrawlCursor?{firecrawlCursor}:{})}),at=clock()
    firecrawlCursor=activity.append(raw,requestedAt,at)
    if(!firecrawlCursor)return {id,at,points:activity.finish()}
   }
   throw new ProviderError('response_too_large')
  }catch(e){return failure(id,e)}
 }
 const isMonthEnd=date&&new Date(Date.parse(date+'T00:00:00Z')+86_400_000).getUTCDate()===1
 const reads=date?historical.filter(r=>isMonthEnd||r.history==='daily'||r.history==='endpoints'):[...current,...historical]
 const first=await report(reads[0]!)
 if(first.error?.httpStatus===401)throw new ProviderError(first.error.code,undefined,401,[{id:first.id,status:'unavailable',error:first.error.code}])
 const activity=date?undefined:recent(),reports:Report[]=[first]
 for(let i=1;i<reads.length;i+=2)reports.push(...await Promise.all(reads.slice(i,i+2).map(report)))
 if(activity)reports.push(await activity)

 const sources:CollectionSource[]=[],errors:ProviderError[]=[]
 const live:ReturnType<typeof observations>=[],archive:ReturnType<typeof observations>=[]
 const refresh=new Set<string>()
 for(const r of reports){
  if(r.error){
   errors.push(r.error)
   sources.push({id:r.id,status:'unavailable',error:r.error.code})
   continue
  }
  const rows=r.points??[],matches=date?rows.filter(p=>p[2]?.reportedDate===date):rows
  sources.push({id:r.id,status:matches.length?'available':'no_data'})
  if(!matches.length)continue
  const ctx={manifest,asOf:r.at,resourceId:'account'}
  const convert=(rows:RawMetric[])=>observations(ctx,rows).map(p=>{
   if(r.history!=='monthly')return p
   // Keep the existing monthly credit series identity, including the original provider end.
   const {reportedDate,...original}=p
   return original
  })
  if(date||!r.history){
   live.push(...convert(matches))
   if(!date){
    for(const [id] of matches)refresh.add(manifest.id+'.'+id)
    if(r.id==='firecrawl-activity')refresh.add('firecrawl.recent_endpoint_jobs')
   }
   continue
  }
  const latest=r.history==='daily'||r.history==='endpoints'?firecrawlLatestDate(Date.parse(r.at)):previousMonthEnd(r.at)
  const latestRows=matches.filter(p=>p[2]?.reportedDate===latest),older=matches.filter(p=>p[2]?.reportedDate!==latest)
  if(latestRows.length)live.push(...convert(latestRows))
  if(older.length)archive.push(...convert(older))
 }
 const available=sources.some(s=>s.status!=='unavailable')
 const important=errors.filter(e=>!(available&&e.httpStatus===403))
 const error=important.find(e=>e.code==='rate_limited')??important[0]
 const retryAt=Math.max(0,...errors.map(e=>e.retryAt??0))||undefined
 if(error&&!available)throw new ProviderError(error.code,retryAt,error.httpStatus,sources)
 return {observations:live,historicalObservations:archive,sources,refreshMetricIds:[...refresh],
  ...(error?{error:error.code}:{}),...(retryAt?{retryAt}:{})}
}
