import {createProviderHttp,instant,object,ProviderError,validateCredentials,type CollectionPage,type CollectionSource,type Endpoint,type Manifest} from '../../plugin-sdk/src/index.ts'
import type {ResourceMetricRefresh} from '../../plugin-sdk/src/types.ts'
import type {Adapter,RawMetric} from '../src/collectors.ts'
import {observations} from '../src/observations.ts'
import {balance,cu,invalid,plan,prepaid,webhookLimits,webhookStats} from './data.ts'
import {families,source,type Family} from './definition.ts'
import {cursorPage,InventoryScan,over,page,rosterHash,type CursorKind,type OffsetKind} from './inventory.ts'

const auth='getblock-report-read',base='/api/v1/'
export const getblockAdapter:Adapter={auth,path:base+'balance',source:source('prepaid'),decode:balance}
const metricIds=(keys:readonly string[])=>keys.map(k=>'getblock.'+k)
type Report={id:string;points:RawMetric[];at:string;refresh:ResourceMetricRefresh[];resources?:string[];completed?:string;error?:ProviderError}
type Options=Pick<Endpoint,'getblockOffset'|'getblockCursor'|'getblockWebhook'>
const ownPrefix={tokens:'tokens',dedicated:'dedicated',limitless:'limitless',subscriptions:'subscription',pricing:'offer',webhooks:'webhook',address_lists:'address-list'} as const
const transient=(e:ProviderError)=>['rate_limited','timeout','upstream_error'].includes(e.code)
const normalize=(e:unknown)=>e instanceof ProviderError?e:new ProviderError('invalid_response')
function refresh(resourceId:string,keys:readonly string[],descendants=false):ResourceMetricRefresh{return {resourceId,metricIds:metricIds(keys),...(descendants?{descendants:true}:{})}}
export async function collectGetblockPage(manifest:Manifest,credentials:Record<string,string>,asOf:string,fetcher:typeof fetch=fetch,receivedAt?:()=>string,cursor?:string):Promise<CollectionPage>{
 validateCredentials(manifest,credentials)
 const now=instant(asOf,true),clock=()=>instant(receivedAt?.()??now,true)
 const nextGroup='gb1:webhooks',position=cursor&&cursor!==nextGroup?/^gb1:([0-9a-f]{64}):([1-9]\d{0,2})$/.exec(cursor):undefined
 if(cursor!==undefined&&cursor!==nextGroup&&!position)throw new ProviderError('unsupported_cursor')
 function get(path:string,options:Options={}){return createProviderHttp(manifest,{auth,path:base+path,...options},credentials,fetcher,undefined,now).get()}
 function ok(family:string,points:RawMetric[],replace:ResourceMetricRefresh[]=[]):Report{return {id:source(family),points,at:clock(),refresh:replace}}
 function failed(family:string,e:unknown):Report{return {...ok(family,[]),error:normalize(e)}}
 async function read(family:Family,fn:()=>Promise<Report>){try{return await fn()}catch(e){return failed(family,e)}}
 function decoded(family:Family,fn:()=>RawMetric[]){try{const points=fn();return ok(family,points)}catch(e){return failed(family,e)}}
 async function wallets(){
  try{
   const raw=await get('balance')
   return [decoded('prepaid',()=>prepaid(raw)),decoded('cu',()=>cu(raw))]
  }catch(e){return [failed('prepaid',e),failed('cu',e)]}
 }
 async function currentPlan(){
  const raw=await get('subscription'),p=plan(raw,clock()),r=object(raw),out:ResourceMetricRefresh[]=[]
  const desc=['plan_selected','cu_replenishment']
  if(r.has_plan===false){
   out.push(refresh('account',families.plan),refresh('plan',desc,true))
  }else{
   const row=object(r.plan),limits=row.limits===undefined?{}:object(row.limits)
   const keys=['plan_selected']
   if(limits.cu_replenishment!==undefined)keys.push('cu_replenishment')
   out.push(refresh('plan',keys,true))
   const confirmed=[['rps','plan_rps_limit'],['max_tokens','plan_token_limit'],['cu_amount','plan_cu_allowance']].filter(([k])=>limits[k!]!==undefined).map(([,id])=>id!)
   if(confirmed.length)out.push(refresh('account',confirmed))
  }
  return ok('plan',p,out)
 }
 async function limits(){
  const raw=await get('webhooks/limits'),points=webhookLimits(raw),row=object(raw),caps=row.caps===undefined?{}:object(row.caps)
  const present=points.map(([key])=>key)
  for(const [k,name] of [['addresses_per_account','webhook_addresses_limit'],['events_per_second','webhook_event_rate'],['events_burst','webhook_burst_limit']] as const)if(caps[k]!==undefined)present.push(name)
  return ok('limits',points,[refresh('account',present)])
 }
 async function offsetInventory(kind:OffsetKind):Promise<Report>{
  const scan=new InventoryScan(kind)
  let total:bigint|undefined
  for(let offset=0;offset<=200;offset+=100){
   const p=page(await get(kind,{getblockOffset:offset}),kind,offset)
   if(total!==undefined&&total!==p.total)invalid()
   total=p.total
   for(const row of p.list)scan.add(row)
   if(BigInt(scan.seen.size)===total)return inventory(scan)
   if(total>300n){
    // These routes explicitly define total as the matching entity count before pagination.
    const metric=kind==='tokens'?'endpoint_tokens':kind==='dedicated'?'dedicated_nodes':kind==='subscriptions'?'subscriptions':undefined
    if(!metric)throw over()
    return {...ok(kind,[[metric,String(total)]]),error:over()}
   }
  }
  throw over()
 }
 async function listScan(kind:CursorKind){
  const scan=new InventoryScan(kind),cursors=new Set<string>()
  let next:string|undefined
  for(let n=0;n<3;n++){
   const p=cursorPage(await get(kind==='address_lists'?'address-lists':'webhooks',next?{getblockCursor:next}:{}))
   for(const item of p.list)scan.add(item)
   if(!p.next)return scan
   if(cursors.has(p.next))invalid()
   cursors.add(p.next);next=p.next
  }
  throw over()
 }
 function inventory(scan:InventoryScan){
  const kind=scan.kind,prefix=ownPrefix[kind],confirmed=families[kind].filter(k=>!scan.unknown.has(k))
  const report=ok(kind,scan.finish(),[refresh(prefix,confirmed,true)])
  if(['dedicated','limitless','subscriptions','webhooks','address_lists'].includes(kind)){
   report.resources=scan.resourceIds;report.completed=prefix+'/'
  }
  return report
 }
 let reports:Report[],nextCursor:string|undefined
 if(!cursor){
  const [money,current,capacity]=await Promise.all([wallets(),read('plan',currentPlan),read('limits',limits)])
  reports=[...money,current,capacity]
  for(const batch of [['tokens','dedicated'],['limitless','subscriptions']] as const){
   reports.push(...await Promise.all(batch.map(k=>read(k,()=>offsetInventory(k)))))
  }
  nextCursor=nextGroup
 }else{
  const first=cursor===nextGroup
  let roster:InventoryScan|undefined
  const getRoster=read('webhooks',async()=>{
   roster=await listScan('webhooks')
   return first?inventory(roster):ok('webhooks',[])
  })
  reports=await Promise.all([getRoster,...(first?[read('address_lists',async()=>inventory(await listScan('address_lists'))),read('pricing',()=>offsetInventory('pricing'))]:[])])
  if(roster){
   const ids=roster.hooks.sort(),hash=await rosterHash(ids),offset=position?Number(position[2]):0
   if(position&&(position[1]!==hash||offset>=ids.length))throw new ProviderError('unsupported_cursor')
   const end=Math.min(ids.length,offset+(first?7:10))
   const selected=ids.slice(offset,end)
   for(let i=0;i<selected.length;i+=3){
    const chunks=await Promise.all(selected.slice(i,i+3).map(async id=>{
     const family='stats/'+id
     try{
      const raw=await get('webhooks/{id}/stats',{getblockWebhook:id}),at=clock(),values=webhookStats(raw,id,at)
      const rates=object(raw).rates_available===false?['webhook_window_delivered','webhook_window_failed']:[]
      return ok(family,values,rates.length?[refresh('webhook/'+id,rates,true)]:[])
     }catch(e){return failed(family,e)}
    }))
    reports.push(...chunks)
   }
   if(end<ids.length)nextCursor='gb1:'+hash+':'+end
  }
 }
 const sources:CollectionSource[]=reports.flatMap((r):CollectionSource[]=>{
  if(!r.error)return [{id:r.id,status:r.points.length||r.id===source('webhooks')&&position?'available':'no_data'}]
  const unavailable:CollectionSource={id:r.id,status:'unavailable',error:r.error.code}
  return r.points.length?[{id:r.id+'-total',status:'available'},unavailable]:[unavailable]
 })
 const errors=reports.flatMap(r=>r.error?[r.error]:[]),some=reports.some(r=>!r.error||r.points.length>0)
 const relevant=errors.filter(e=>!(some&&e.httpStatus===403)),error=relevant.find(e=>e.code==='rate_limited')??relevant.find(transient)??relevant[0]
 const retryAt=Math.max(0,...errors.map(e=>e.retryAt??0))||undefined
 if(error&&(!some||transient(error)))throw new ProviderError(error.code,retryAt,error.httpStatus,sources)
 return {observations:reports.flatMap(r=>r.points.length?observations({manifest,asOf:r.at,resourceId:'account'},r.points):[]),sources,
  resources:reports.flatMap(r=>(r.resources??[]).map(id=>({id,name:id}))),completedResourcePrefixes:reports.flatMap(r=>r.completed?[r.completed]:[]),
  refreshMetricIds:[],refreshResourceMetrics:reports.flatMap(r=>r.refresh),...(nextCursor?{nextCursor}:{}),...(error?{error:error.code}:{}),...(retryAt?{retryAt}:{})}
}
