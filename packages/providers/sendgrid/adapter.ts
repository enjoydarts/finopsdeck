import {createProviderHttp,instant,ProviderError,validateCredentials,type CollectionPage,type CollectionSource,type Endpoint,type Manifest,type ProviderErrorCode} from '../../plugin-sdk/src/index.ts'
import type {ResourceMetricRefresh} from '../../plugin-sdk/src/types.ts'
import type {Adapter,RawMetric} from '../src/collectors.ts'
import {observations} from '../src/observations.ts'
import {accountMetrics,childCreditMetrics,contactMetrics,creditMetrics,inventoryRows,statsMetrics,type Child} from './data.ts'
import {sendGridCounters,sendGridSources as source} from './definition.ts'

export const sendGridAdapter:Adapter={auth:'sendgrid-report-read',path:'/v3/user/credits',source:source.credits,decode:creditMetrics}
// At UTC−12 this is the first moment at which the preceding local date has closed everywhere.
export function sendGridLatestDate(now:number){return new Date(now-36*3_600_000).toISOString().slice(0,10)}
type Result={id:string;status?:'available'|'no_data';points:RawMetric[];at:string;error?:ProviderError;refresh?:ResourceMetricRefresh[]}
type Read=Pick<Endpoint,'path'|'sendGridDate'|'sendGridOffset'|'sendGridSubuser'|'sendGridSubusers'>
const accountCreditKeys=['emails_used','email_limit','emails_remaining','overdrawn_credits']
const accountDailyKeys=sendGridCounters.map(field=>'daily_'+field)
const childDailyKeys=sendGridCounters.map(field=>'subuser_daily_'+field)
const creditKeys=['subuser_credit_limit','subuser_credits_used','subuser_credits_remaining'] as const
const failure=(e:unknown)=>e instanceof ProviderError?e:new ProviderError('invalid_response')
function refresh(resourceId:string,keys:readonly string[],descendants?:true):ResourceMetricRefresh{
 return {resourceId,metricIds:keys.map(k=>'sendgrid.'+k),...(descendants?{descendants}:{})}
}
function join(manifest:Manifest,results:readonly Result[],history:boolean):CollectionPage{
 const byId=new Map<string,CollectionSource>()
 for(const r of results){
  const entry:CollectionSource=r.error?{id:r.id,status:'unavailable',error:r.error.code}:{id:r.id,status:r.status??(r.points.length?'available':'no_data')}
  const old=byId.get(r.id)
  if(!old||old.status==='no_data'||entry.status==='unavailable'&&old.error!=='rate_limited')byId.set(r.id,entry)
 }
 const sources=[...byId.values()]
 const coreAvailable=results.some(r=>!r.error&&[source.account,source.credits,source.stats].some(id=>id===r.id))
 const deniedInventory=results.some(r=>r.id===source.inventory&&r.error?.httpStatus===403)
 const errors=results.flatMap(r=>{
  if(!r.error)return []
  const optional=r.id===source.contacts&&r.error.code==='unauthorized'||deniedInventory&&r.error.httpStatus===403&&
   [source.inventory,source.childStats,source.childCredits].some(id=>id===r.id)
  return coreAvailable&&optional?[]:[r.error]
 })
 const priority:ProviderErrorCode[]=['rate_limited','timeout','upstream_error','response_too_large','unauthorized','invalid_response']
 const error=priority.map(code=>errors.find(e=>e.code===code)).find(Boolean)??errors[0]
 const retryAt=Math.max(0,...errors.map(e=>e.retryAt??0))||undefined
 if(error&&results.every(r=>r.error))throw new ProviderError(error.code,retryAt,error.httpStatus,sources)
 return {sources,observations:results.flatMap(r=>r.points.length?observations({manifest,resourceId:'account',asOf:r.at},r.points):[]),
  ...(history?{}:{refreshResourceMetrics:results.flatMap(r=>r.refresh??[])}),
  ...(!history&&results.some(r=>r.id===source.credits&&!r.error)?{refreshMetricIds:accountCreditKeys.map(k=>'sendgrid.'+k)}:{}),...(error?{error:error.code}:{}),...(retryAt?{retryAt}:{})}
}
export async function collectSendGridPage(manifest:Manifest,credentials:Record<string,string>,asOf:string,fetcher:typeof fetch=fetch,
 date?:string,receivedAt?:()=>string,cursor?:string):Promise<CollectionPage>{
 validateCredentials(manifest,credentials)
 const now=instant(asOf,true),latest=sendGridLatestDate(Date.parse(now)),history=date!==undefined
 const parts=cursor===undefined?undefined:/^v1:(\d{4}-\d\d-\d\d):([1-9]\d{0,2}):([a-f0-9]{64}):(s|h)$/.exec(cursor)
 if(cursor!==undefined&&(!parts||parts[4]!== (history?'h':'s')||date!==undefined&&date!==parts[1]))throw new ProviderError('unsupported_cursor')
 const day=date??parts?.[1]??latest
 if(!/^\d{4}-\d\d-\d\d$/.test(day)||day>latest)throw new ProviderError('invalid_timestamp')
 instant(day+'T00:00:00Z',true)
 const region=credentials.region||'global'
 if(region!=='global'&&region!=='eu')throw new ProviderError('invalid_credentials')
 let remaining=16
 function get(endpoint:Read){
  if(!remaining)throw new ProviderError('response_too_large')
  remaining--
  return createProviderHttp(manifest,{...endpoint,auth:'sendgrid-report-read'},credentials,fetcher,undefined,now).get()
 }
 function issue(id:string,error:ProviderError):Result{return {id,error,points:[],at:now}}
 const clock=()=>receivedAt?instant(receivedAt(),true):now
 async function report(id:string,read:Read,decode:(v:unknown)=>RawMetric[],replaced?:(v:unknown)=>ResourceMetricRefresh[]):Promise<Result>{
  try{const raw=await get(read);return {id,points:decode(raw),at:clock(),refresh:replaced?.(raw)}}catch(e){return issue(id,failure(e))}
 }
 const batch:Promise<Result>[]=[]
 if(!history&&!cursor){
  batch.push(report(source.credits,{path:'/v3/user/credits'},creditMetrics,()=>[refresh('account',accountCreditKeys)]),
   report(source.account,{path:'/v3/user/account'},accountMetrics,()=>[refresh('account',['account_paid','sender_reputation'])]))
  if(region==='global')batch.push(report(source.contacts,{path:'/v3/marketing/contacts/count'},contactMetrics,v=>{
   const raw=v as {billable_breakdown?:{breakdown?:unknown}}
   return [refresh('account',['contacts','billable_contacts','subusers_billable_contacts']),
    ...(raw.billable_breakdown?.breakdown===undefined?[]:[refresh('subuser',['subuser_billable_contacts'],true)])]
  }))
 }
 if(!cursor)batch.push(report(source.stats,{path:'/v3/stats',sendGridDate:day},v=>statsMetrics(v,day),()=>[refresh('account',accountDailyKeys)]))
 const results=await Promise.all(batch)
 const children=new Map<string,Child>(),ids=new Set<string>()
 try{
  for(let offset=0;offset<=200;offset+=100){
   const rows=inventoryRows(await get({path:'/v3/subusers',sendGridOffset:offset}))
   for(const child of rows){if(ids.has(child.id)||children.has(child.name))throw new ProviderError('invalid_response');ids.add(child.id);children.set(child.name,child)}
   if(rows.length<100)break
   if(offset===200)throw new ProviderError('response_too_large')
  }
 }catch(e){
  const error=failure(e)
  if(cursor)throw new ProviderError(error.code,error.retryAt,error.httpStatus,[{id:source.inventory,status:'unavailable',error:error.code}])
  results.push(issue(source.inventory,error),issue(source.childStats,error));if(!history)results.push(issue(source.childCredits,error))
  return join(manifest,results,history)
 }
 const ordered=[...children.values()].sort((a,b)=>a.id.length-b.id.length||a.id.localeCompare(b.id))
 const eligible=ordered.filter(child=>child.region===region),batchSize=history?80:8
 const from=Number(parts?.[2]??0)
 const digest=eligible.length>batchSize?await rosterDigest(ordered,region,day,history):undefined
 if(parts&&(from%batchSize||from>=eligible.length||parts[3]!==digest))throw new ProviderError('unsupported_cursor')
 const eligibleBatch=eligible.slice(from,from+batchSize),next=from+eligibleBatch.length
 const first=!cursor,inventoryComplete=first&&!history
 const inventory:RawMetric[]=inventoryComplete?[['visible_subusers',String(children.size)],...ordered.flatMap((child):RawMetric[]=>child.disabled===undefined?[]:
  [['subuser_disabled',child.disabled?'1':'0',{resourceId:'subuser/'+child.id}]])]:[]
 results.push({id:source.inventory,points:inventory,status:ordered.length?'available':'no_data',at:clock()})
 const crossRegion=eligible.length<ordered.length
 const stats:Result[]=[],credits:Result[]=[]
 for(let offset=0;offset<eligibleBatch.length;offset+=40){
  const pending:Promise<Result>[]=[]
  for(let j=offset;j<Math.min(offset+40,eligibleBatch.length);j+=10){
   const byName=new Map(eligibleBatch.slice(j,j+10).map(child=>[child.name,child]))
   const batchId='subuser-batch/'+eligibleBatch[j]!.id+'/'+source.childStats
   pending.push(report(batchId,{path:'/v3/subusers/stats',sendGridDate:day,sendGridSubusers:[...byName.keys()]},v=>statsMetrics(v,day,byName),v=>{
    const rows=(v as {stats:{name:string}[]}[])[0]?.stats??[]
    return rows.map(row=>refresh('subuser/'+byName.get(row.name)!.id,childDailyKeys))
   }))
  }
  stats.push(...await Promise.all(pending))
 }
 results.push(...stats)
 function familyStatus(id:string,reads:Result[]):Result{
  const errors=reads.flatMap(r=>r.error?[r.error]:[])
  const error=errors.find(e=>e.code==='rate_limited')??errors[0]??(crossRegion?new ProviderError('unauthorized'):undefined)
  return error?issue(id,error):{id,points:[],at:now,status:reads.some(r=>r.points.length)?'available':'no_data'}
 }
 if(first)results.push(familyStatus(source.childStats,stats))
 if(!history){
  for(let i=0;i<eligibleBatch.length;i+=4){
   const pending=eligibleBatch.slice(i,i+4).map(child=>{
    const resourceId='subuser/'+child.id
    return report(resourceId+'/'+source.childCredits,{path:'/v3/subusers/credits',sendGridSubuser:child.name},v=>childCreditMetrics(v,resourceId),v=>{
     const row=v as Record<string,unknown>
     const keys=creditKeys.filter((_,i)=>row[['total','used','remain'][i]!]!==undefined||row.type==='unlimited'||row.type==='nonrecurring'&&i<2)
     return keys.length?[refresh(resourceId,keys)]:[]
    })
   })
   credits.push(...await Promise.all(pending))
  }
  results.push(...credits)
  if(first)results.push(familyStatus(source.childCredits,credits))
 }
 return {...join(manifest,results,history),...(next<eligible.length?{nextCursor:`v1:${day}:${next}:${digest}:${history?'h':'s'}`} : {}),
  ...(inventoryComplete?{resources:ordered.map(child=>({id:'subuser/'+child.id,name:child.id})),completedResourcePrefixes:['subuser/']}: {})}
}
async function rosterDigest(ordered:readonly Child[],region:string,day:string,history:boolean){
 const data=JSON.stringify([region,day,history,ordered.map(child=>[child.id,child.name,child.region])])
 const hash=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(data))
 return Array.from(new Uint8Array(hash),byte=>byte.toString(16).padStart(2,'0')).join('')
}
