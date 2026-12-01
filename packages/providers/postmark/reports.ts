import {createProviderHttp,instant,ProviderError,type CollectionPage,type Manifest,type ProviderErrorCode} from '../../plugin-sdk/src/index.ts'
import {observations,type RawMetric} from '../src/collectors.ts'
import {bad,count,delivery,idFromResource,overview,sent,streams,type MessageStream} from './data.ts'
import {statsFields} from './definition.ts'

export const streamPath='/message-streams?MessageStreamType=all&IncludeArchivedStreams=true'
const streamKeys=statsFields.map(([,key])=>'stream_'+key)
const overviewKeys=statsFields.filter(([f])=>f!=='Sent').map(([,key])=>key)
export function serverManifest(manifest:Manifest):Manifest{
 return {...manifest,fields:[{id:'apiKey',labelKey:'apiKey',kind:'secret',required:true}]}
}
export function failed(id:string,cause:unknown):CollectionPage{
 const e=cause instanceof ProviderError?cause:bad()
 return {observations:[],sources:[{id,status:'unavailable',error:e.code}],error:e.code,...(e.retryAt?{retryAt:e.retryAt}:{})}
}
export function joined(pages:CollectionPage[]):CollectionPage{
 const priority:ProviderErrorCode[]=['rate_limited','timeout','upstream_error','response_too_large','unauthorized','invalid_response']
 const error=priority.find(e=>pages.some(p=>p.error===e))??pages.find(p=>p.error)?.error
 const retryAt=Math.max(0,...pages.map(p=>p.retryAt??0))
 const refresh=pages.flatMap(p=>p.refreshResourceMetrics??[])
 return {observations:pages.flatMap(p=>p.observations),sources:pages.flatMap(p=>p.sources??[]),...(refresh.length?{refreshResourceMetrics:refresh}:{}),
  ...(error?{error}:{}),...(retryAt?{retryAt}:{})}
}
export function dateClock(now:string,date?:string):string|undefined{
 const reference=instant(now,true)
 if(date===undefined)return reference
 if(!/^\d{4}-\d\d-\d\d$/.test(date))throw new ProviderError('invalid_timestamp')
 const end=new Date(Date.parse(instant(date+'T05:00:00Z',true))+86_400_000).toISOString()
 return end<=reference?end:undefined
}
function scopeOf(server:string,s:MessageStream){return server+'/stream/'+s.type.toLowerCase()+'/'+s.id}
export async function serverReports(manifest:Manifest,token:string,server:string,asOf:string,snapshot:boolean,
 fetcher:typeof fetch,clock:()=>string):Promise<CollectionPage>{
 const serverView=serverManifest(manifest),creds={apiKey:token},expected=server==='server'?undefined:idFromResource(server)
 function get(path:string,dated=false){
  return createProviderHttp(serverView,{auth:'postmark',path,...(dated?{window:'previous_est_day_dates' as const}:{})},creds,fetcher,undefined,asOf).get()
 }
 async function capture(source:string,resourceId:string,metricIds:readonly string[],read:()=>Promise<RawMetric[]>,descendants=false,explicitOnly=false):Promise<CollectionPage>{
  const id=resourceId+'/postmark-'+source
  try{
   const raw=await read()
   const refreshed=explicitOnly?[...new Set(raw.map(([key])=>key))]:metricIds
   return {observations:raw.length?observations({manifest,resourceId,asOf:clock()},raw):[],
    sources:[{id,status:raw.length?'available':'no_data'}],...(snapshot&&refreshed.length?{refreshResourceMetrics:[{resourceId,metricIds:refreshed.map(k=>'postmark.'+k),...(descendants?{descendants:true as const}:{})}]}:{})}
  }catch(e){return failed(id,e)}
 }
 // Four concurrent aggregate reads at most. Each stream breakdown has its own error and scope.
 const scoped=server+'/stream'
 let discovered:MessageStream[]|undefined
 const sends=get('/stats/outbound/sends',true).then(r=>sent(r,{asOf}))
 const pages=await Promise.all([
  capture('sends',server,['daily_emails_sent'],()=>sends),
  capture('overview',server,overviewKeys,async()=>{
   const payload=await get('/stats/outbound',true),rows=overview(payload,asOf)
   const confirmed=await sends.catch(()=>undefined),reported=payload&&typeof payload==='object'?'Sent' in payload?payload.Sent:undefined:undefined
   if(confirmed&&reported!==undefined&&count(reported)!==confirmed[0]?.[1])throw bad()
   return rows
  },false,true),
  capture('streams',scoped,['stream_archived'],async()=>{
   discovered=streams(await get(streamPath),expected)
   return snapshot?discovered.map(s=>['stream_archived',s.archived?'1':'0',{resourceId:scopeOf(server,s)}] as const):[]
  },true),
  ...(snapshot?[capture('delivery',server,['inactive_addresses','bounce_total','bounce_type_total'],async()=>delivery(await get('/deliverystats'),server),true)]:[])
 ])
 if(discovered){
  const eligible=discovered.filter(s=>s.type!=='Inbound')
  if(eligible.length>10){
   pages.push(failed(scoped+'/postmark-stream-overview',new ProviderError('response_too_large')))
  }else{
   const details:CollectionPage[]=[]
   for(let i=0;i<eligible.length;i+=4){
    const group=await Promise.all(eligible.slice(i,i+4).map(stream=>capture('stream-overview',scopeOf(server,stream),streamKeys,
      async()=>overview(await get('/stats/outbound?messagestream='+encodeURIComponent(stream.id),true),asOf,true),false,true)))
    details.push(...group)
   }
   pages.push(...details)
   if(snapshot&&details.every(p=>!p.error)){
    const common=streamKeys.map(key=>'postmark.'+key).filter(key=>details.every(p=>p.observations.some(o=>o.metricId===key)))
    if(common.length)pages.push({observations:[],refreshResourceMetrics:[{resourceId:scoped,descendants:true,metricIds:common}]})
   }
  }
 }
 return joined(pages)
}
