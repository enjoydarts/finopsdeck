import {createProviderHttp,instant,ProviderError,validateCredentials,type CollectionPage,type CollectionSource,type Manifest} from '../../plugin-sdk/src/index.ts'
import {segmentPageSize,segmentReportDay,segmentResourcePageLimit,type SegmentRead} from '../../plugin-sdk/src/saas-report-reads.ts'
import type {Adapter,RawMetric} from '../src/collectors.ts'
import {observations} from '../src/observations.ts'
import {countIds} from './definition.ts'
import {clean,eventRow,eventRows,invalid,pagination,usageList,usageRow,type Day,type SegmentKind} from './data.ts'

const paths:Record<SegmentRead,string>={
 'workspace-api-calls':'/usage/api-calls/daily','source-api-calls':'/usage/api-calls/sources/daily',
 'workspace-mtu':'/usage/mtu/daily','source-mtu':'/usage/mtu/sources/daily',
 'workspace-event-volume':'/events/volume','source-event-volume':'/events/volume'
}
function parsePage(body:unknown,day:Day,kind:SegmentKind,source:boolean,at:string){
 const envelope=clean(body,['data'])
 if(kind==='event-volume'){
  const d=clean(envelope.data,['path','query','result','pagination'])
  const {workspace,rows,limit}=eventRows(d,day,source)
  // The ungrouped query has a single possible output series; its pagination object is optional.
  const page=d.pagination===undefined&&!source?undefined:pagination(d.pagination)
  if(!source&&rows.length>1)invalid()
  return {workspace,limit,page,rows:rows.map(row=>({...eventRow(row,day,source),bounds:undefined}))}
 }
 const list=usageList(kind,source),d=clean(envelope.data,[list,'pagination']),rows=d[list]
 if(!Array.isArray(rows)||rows.length>segmentPageSize)invalid()
 return {page:pagination(d.pagination),rows:rows.map(row=>usageRow(row,day,kind,source,at)),workspace:undefined,limit:undefined}
}
export const segmentWorkspaceCalls:Adapter={
 path:paths['workspace-api-calls'],auth:'bearer',segmentRead:'workspace-api-calls',source:'segment-workspace-api-calls',allowEmpty:true,
 decode(data,ctx){
  const result=parsePage(data,segmentReportDay(ctx.asOf),'api-calls',false,ctx.collectedAt??ctx.asOf)
  const ids=new Set(result.rows.map(row=>row.identity))
  if(result.page?.next||result.page?.previous||ids.size!==result.rows.length||
    result.page?.total!==undefined&&result.page.total!==ids.size)invalid()
  return result.rows.flatMap(row=>row.items)
 }
}
type Success={points:RawMetric[];workspace?:string}
async function readReport(get:(cursor?:string)=>Promise<unknown>,day:Day,kind:SegmentKind,source:boolean,clock:()=>string):Promise<Success>{
 const points:RawMetric[]=[],seen=new Set<string>(),cursors=new Set<string>()
 let cursor:string|undefined,last:string|undefined,total:number|undefined,bounds:string|undefined,workspace:string|undefined,limit:number|undefined
 const pages=source?segmentResourcePageLimit:1
 for(let i=0;i<pages;i++){
  const body=await get(cursor),report=parsePage(body,day,kind,source,clock()),p=report.page
  if(report.rows.length>segmentPageSize||workspace!==undefined&&workspace!==report.workspace||
    i>0&&limit!==report.limit||p?.total!==undefined&&total!==undefined&&total!==p.total)invalid()
  workspace=report.workspace;limit=report.limit;total=p?.total??total
  if(p){
   if(cursors.has(p.current)||cursor!==undefined&&p.current!==cursor||p.previous!==undefined&&p.previous!==last)invalid()
   cursors.add(p.current)
  }
  for(const row of report.rows){
   if(seen.has(row.identity)||row.bounds!==undefined&&bounds!==undefined&&row.bounds!==bounds)invalid()
   seen.add(row.identity);points.push(...row.items);bounds=row.bounds??bounds
  }
  if(total!==undefined&&seen.size>total)invalid()
  if(!p?.next){
   if(total!==undefined&&seen.size!==total)invalid()
   // An echoed query-level cap can truncate source groups even on a terminal page.
   if(source&&limit!==undefined&&seen.size>=limit)throw new ProviderError('response_too_large')
   return {points,workspace}
  }
  if(!report.rows.length||cursors.has(p.next)||total!==undefined&&seen.size>=total)invalid()
  last=p.current;cursor=p.next
 }
 throw new ProviderError('response_too_large')
}
type Result=Success&{source:CollectionSource;error?:ProviderError;metrics:string[];grouped:boolean}
function failed(id:string,e:unknown):Result{
 const error=e instanceof ProviderError?e:new ProviderError('invalid_response')
 return {points:[],source:{id,status:'unavailable',error:error.code},error,metrics:[],grouped:false}
}
export async function collectSegmentPage(manifest:Manifest,credentials:Record<string,string>,at:string,fetcher:typeof fetch=fetch,
 cursor?:string,date?:string,receivedAt?:()=>string):Promise<CollectionPage>{
 if(cursor!==undefined)throw new ProviderError('unsupported_cursor')
 validateCredentials(manifest,credentials)
 at=instant(at,true)
 let asOf=at
 if(date!==undefined){
  const start=instant(date+'T00:00:00Z',true)
  asOf=new Date(Date.parse(start)+86400000).toISOString()
  if(asOf>at)throw new ProviderError('invalid_timestamp')
 }
 const day=segmentReportDay(asOf),clock=()=>instant(receivedAt?.()??at,true)
 async function collect(read:SegmentRead):Promise<Result>{
  const grouped=read.startsWith('source-'),kind=read.slice(grouped?7:10) as SegmentKind,id='segment-'+read
  try{
   const http=createProviderHttp(manifest,{auth:'bearer',path:paths[read],segmentRead:read,...(grouped?{pageParameter:'cursor' as const}:{})},credentials,fetcher,undefined,asOf)
   const data=await readReport(c=>http.get(c),day,kind,grouped,clock)
   const keys=kind==='mtu'?countIds:kind==='api-calls'?['month_api_calls']:['daily_valid_events']
   return {...data,source:{id,status:data.points.length?'available':'no_data'},metrics:keys.map(k=>'segment.'+(grouped?'source_':'')+k),grouped}
  }catch(e){return failed(id,e)}
 }
 const result=await Promise.all((Object.keys(paths) as SegmentRead[]).map(collect))
 const workspace=result.find(r=>r.source.id==='segment-workspace-event-volume')?.workspace
 const group=result.findIndex(r=>r.source.id==='segment-source-event-volume')
 if(workspace&&result[group]?.workspace&&workspace!==result[group].workspace)result[group]=failed(result[group].source.id,new ProviderError('invalid_response'))
 const errors=result.flatMap(r=>r.error?[r.error]:[])
 const error=['rate_limited','timeout','upstream_error','response_too_large','invalid_response'].map(code=>errors.find(e=>e.code===code)).find(Boolean)??errors[0]
 const retryAt=Math.max(0,...errors.map(e=>e.retryAt??0))||undefined
 const sources=result.map(r=>r.source)
 if(errors.length===result.length)throw new ProviderError(error?.code??'invalid_response',retryAt,error?.httpStatus,sources)
 const observedAt=clock()
 const points=result.flatMap(r=>r.points.length?observations({manifest,resourceId:'account',asOf:observedAt},r.points):[])
 const metrics=result.filter(r=>!r.error&&!r.grouped).flatMap(r=>r.metrics)
 const children=result.filter(r=>!r.error&&r.grouped).flatMap(r=>r.metrics)
 return {observations:points,sources,...(error?{error:error.code}:{}),...(retryAt?{retryAt}:{}),
  ...(date===undefined&&metrics.length?{refreshMetricIds:metrics}:{}),
  ...(date===undefined&&children.length?{refreshResourceMetrics:[{resourceId:'source',descendants:true,metricIds:children}]}:{})}
}
