import {createProviderHttp,instant,ProviderError,validateCredentials,type CollectionPage,type CollectionSource,type Manifest} from '../../plugin-sdk/src/index.ts'
import {observations} from '../src/observations.ts'
import type {Adapter,RawMetric} from '../src/collectors.ts'
import {billingUsage,inventory,marketing,sending} from './data.ts'
import {cycleKeys,dailyKeys} from './definition.ts'

const inventorySource='mailtrap-accounts',billingSource='mailtrap-billing-usage',marketingSource='mailtrap-marketing-stats'
const sendingSource='mailtrap-sending-stats',batchSize=8,inventoryLimit=1024
function accountIds(payload:unknown){
 if(Array.isArray(payload)&&payload.length>inventoryLimit)throw new ProviderError('response_too_large')
 return inventory(payload)
}
export const mailtrapAdapter:Adapter={
 path:'/api/accounts',auth:'mailtrap-report-read',source:inventorySource,
 decode:()=>{throw new ProviderError('invalid_response')},
 decodeResponse:raw=>[['accessible_accounts',String(accountIds(raw).length)]]
}
export function mailtrapReportingDate(asOf:string){
 // The API accepts calendar dates and does not specify the timezone of its daily buckets.
 return new Date(Date.parse(instant(asOf,true))-36*3600000).toISOString().slice(0,10)
}
async function fingerprint(ids:string[],pin:string|undefined,day:string,history:boolean){
 const bytes=new TextEncoder().encode(JSON.stringify([ids,pin??'',day,history]))
 const hash=await crypto.subtle.digest('SHA-256',bytes)
 return Array.from(new Uint8Array(hash),b=>b.toString(16).padStart(2,'0')).join('')
}
type Report={source:CollectionSource;points:RawMetric[];failure?:ProviderError;refresh?:{resourceId:string;metricIds:string[]}}
function failed(id:string,e:unknown):Report{
 const failure=e instanceof ProviderError?e:new ProviderError('invalid_response')
 return {source:{id,status:'unavailable',error:failure.code},points:[],failure}
}
function deferred(id:string):Report{
 return {source:{id,status:'unavailable',error:'invalid_credentials'},points:[]}
}
export async function collectMailtrapPage(manifest:Manifest,credentials:Record<string,string>,at:string,fetcher:typeof fetch=fetch,
 date?:string,receivedAt?:()=>string,cursor?:string):Promise<CollectionPage>{
 validateCredentials(manifest,credentials)
 at=instant(at,true)
 const clock=()=>instant(receivedAt?.()??at,true),latest=mailtrapReportingDate(at)
 const cursorParts=cursor===undefined?undefined:/^mailtrap:(\d{4}-\d{2}-\d{2}):([a-f0-9]{64}):([1-9]\d{0,3})$/.exec(cursor)
 if(cursor!==undefined&&!cursorParts)throw new ProviderError('unsupported_cursor')
 const day=date??cursorParts?.[1]??latest
 if(!/^\d{4}-\d{2}-\d{2}$/.test(day)||instant(day+'T00:00:00Z',true).slice(0,10)!==day||day>latest)
  throw new ProviderError('invalid_timestamp')
 if(cursorParts&&day!==cursorParts[1])throw new ProviderError('unsupported_cursor')
 const get=(path:string,asDate?:string,id?:string)=>createProviderHttp(manifest,{path,auth:'mailtrap-report-read',
  ...(asDate?{mailtrapDate:asDate}:{})},id?{...credentials,accountId:id}:credentials,fetcher).get()
 const reports:Report[]=[]
 let ids:string[]|undefined
 try{
  ids=accountIds(await get('/api/accounts'))
  reports.push({source:{id:inventorySource,status:ids.length?'available':'no_data'},
   points:date===undefined&&!cursor?[['accessible_accounts',String(ids.length)]]:[]})
 }catch(e){
  const failure=failed(inventorySource,e)
  // An explicit ID can still use the SDK's account-scoped route on an inventory-only refusal.
  if(cursor||!credentials.accountId||failure.failure?.httpStatus!==403)throw new ProviderError(failure.failure!.code,
   failure.failure!.retryAt,failure.failure!.httpStatus,[failure.source])
  reports.push(failure)
 }
 const pin=ids===undefined?credentials.accountId:undefined
 const singleton=ids?.length===1,selected=ids??(pin?[pin]:[])
 const digest=selected.length>batchSize?await fingerprint(selected,pin,day,date!==undefined):undefined
 const from=cursorParts?Number(cursorParts[3]):0
 if(cursorParts&&(cursorParts[2]!==digest||from%batchSize||from>=selected.length))throw new ProviderError('unsupported_cursor')
 const batch=selected.slice(from,from+batchSize),more=from+batch.length<selected.length
 async function read(id:string,resourceId:string,keys:string[],fn:()=>Promise<RawMetric[]>):Promise<Report>{
  try{
   const points=await fn()
   return {points,source:{id,status:points.length?'available':'no_data'},
    refresh:{resourceId,metricIds:keys.map(key=>'mailtrap.'+key)}}
  }catch(e){return failed(id,e)}
 }
 const jobs=batch.map(id=>read('account/'+id+'/'+sendingSource,'account/'+id+'/sending',dailyKeys('sending'),
  async()=>sending(await get(singleton?'/api/stats/date':'/api/accounts/{accountId}/stats/date',day,singleton?undefined:id),day,id)))
 if(!from){
  if(singleton){
   const id=ids![0]!
   if(date===undefined)jobs.push(read(billingSource,'billing/subscription',cycleKeys,
    async()=>billingUsage(await get('/api/billing/usage'),clock())))
   jobs.push(read(marketingSource,'account/'+id+'/marketing',dailyKeys('marketing'),
    async()=>marketing(await get('/api/marketing/stats',day),day,id)))
  }else{
   if(date===undefined)reports.push(deferred(billingSource))
   reports.push(deferred(marketingSource))
  }
 }
 reports.push(...await Promise.all(jobs))
 const failures=reports.flatMap(r=>r.failure?[r.failure]:[])
 const error=['rate_limited','timeout','upstream_error','response_too_large','invalid_response'].map(code=>failures.find(e=>e.code===code)).find(Boolean)??failures[0]
 const sources=reports.map(r=>r.source),retryAt=Math.max(0,...failures.map(f=>f.retryAt??0))||undefined
 if(error&&sources.every(s=>s.status==='unavailable'))throw new ProviderError(error.code,retryAt,error.httpStatus,sources)
 const timestamp=clock()
 const points=reports.flatMap(r=>r.points.length?observations({manifest,resourceId:'account',asOf:timestamp},r.points):[])
 const refresh:NonNullable<CollectionPage['refreshResourceMetrics']>[number][]=reports.flatMap(r=>r.refresh?[r.refresh]:[])
 const inventoryComplete=date===undefined&&!from&&ids!==undefined
 const unbound=inventoryComplete&&!singleton
 if(unbound){
  refresh.push({resourceId:'billing/subscription',metricIds:cycleKeys.map(key=>'mailtrap.'+key)},
   {resourceId:'account',descendants:true,metricIds:dailyKeys('marketing').map(key=>'mailtrap.'+key)})
 }
 return {observations:points,sources,...(error?{error:error.code}:{}),...(retryAt?{retryAt}:{}),
  ...(more?{nextCursor:'mailtrap:'+day+':'+digest+':'+(from+batch.length)}:{}),
  ...(inventoryComplete?{resources:ids!.map(id=>({id:'account/'+id,name:id})),completedResourcePrefixes:['account/']}:{}),
  ...(date===undefined&&refresh.length?{refreshResourceMetrics:refresh}:{}),
  ...(date===undefined&&(unbound||reports.some(r=>r.source.id===billingSource&&r.refresh))?{refreshMetricIds:cycleKeys.map(k=>'mailtrap.'+k)}:{})}
}
