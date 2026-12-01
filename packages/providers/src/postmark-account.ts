import {createProviderHttp,instant,ProviderError,validateCredentials,type CollectionPage,type Manifest} from '../../plugin-sdk/src/index.ts'
import {bad,clean,count,idFromResource,serverId} from '../postmark/data.ts'
import {dateClock,failed,joined,serverManifest,serverReports} from '../postmark/reports.ts'
import {observations} from './observations.ts'

type Credentials=Record<string,string>
export const postmarkPageSize=1
export const postmarkServerManifest=serverManifest
const origin='https://api.postmarkapp.com'
function account(manifest:Manifest,credentials:Credentials){
 if(manifest.id!=='postmark'||manifest.allowedOrigins.length!==1||manifest.allowedOrigins[0]!==origin)throw new ProviderError('invalid_manifest')
 validateCredentials(manifest,credentials)
}
export async function listPostmarkResources(manifest:Manifest,credentials:Credentials,observedAt:string,fetcher:typeof fetch=fetch,cursor?:string,receivedAt?:()=>string):Promise<CollectionPage & {resources:{id:string;name:string}[]}>{
 account(manifest,credentials)
 const now=instant(observedAt,true)
 const parts=cursor===undefined?undefined:/^v1:([1-9]\d{0,8}):([1-9]\d{0,8})$/.exec(cursor)
 if(cursor!==undefined&&(!parts||Number(parts[1])>=Number(parts[2])))throw new ProviderError('unsupported_cursor')
 const offset=Number(parts?.[1]??0),path='/servers?count='+postmarkPageSize+'&offset='+offset
 const r=clean(await createProviderHttp(manifest,{auth:'postmark-account',path},credentials,fetcher,undefined,now).get(),['TotalCount','Servers'])
 const total=Number(count(r.TotalCount))
 if(total>999999999||parts&&Number(parts[2])!==total||!Array.isArray(r.Servers)||r.Servers.length!==Math.min(postmarkPageSize,total-offset))throw bad()
 const resources=r.Servers.map(v=>{
  const row=clean(v),id=serverId(row.ID)
  if(typeof row.Name!=='string'||!row.Name.trim()||row.Name.length>256)throw bad()
  return {id:'server/'+id,name:row.Name}
 })
 const next=offset+resources.length
 return {resources,observations:[],sources:[{id:'postmark-servers',status:'available' as const}],...(next<total?{nextCursor:'v1:'+next+':'+total}:
  {observations:observations({manifest,resourceId:'account',asOf:receivedAt?instant(receivedAt(),true):now},[['servers_visible',String(total)]])})}
}
export async function collectPostmarkServerPage(manifest:Manifest,credentials:Credentials,now:string,fetcher:typeof fetch=fetch,
 date?:string,receivedAt?:()=>string):Promise<CollectionPage>{
 validateCredentials(serverManifest(manifest),credentials)
 const asOf=dateClock(now,date)
 if(!asOf)return {observations:[]}
 const page=await serverReports(manifest,credentials.apiKey!,'server',asOf,date===undefined,fetcher,()=>instant(receivedAt?.()??now,true))
 if(page.sources?.every(s=>s.status==='unavailable'))throw new ProviderError(page.error??'invalid_response',page.retryAt,undefined,page.sources)
 return page
}
export async function collectPostmarkResourcePage(manifest:Manifest,credentials:Credentials,ids:readonly string[],observedAt:string,
 options:{date?:string;fetcher?:typeof fetch;receivedAt?:()=>string}={}):Promise<CollectionPage>{
 account(manifest,credentials)
 const asOf=dateClock(observedAt,options.date),fetcher=options.fetcher??fetch,clock=()=>instant(options.receivedAt?.()??observedAt,true)
 if(ids.length>postmarkPageSize)throw bad()
 if(!ids.length||!asOf)return {observations:[]}
 const resourceId=ids[0]!,id=idFromResource(resourceId),source=resourceId+'/postmark-server'
 let token:string
 let profile:CollectionPage
 try{
  const row=clean(await createProviderHttp(manifest,{auth:'postmark-account',path:'/servers/'+id},credentials,fetcher,undefined,asOf).get())
  if(serverId(row.ID)!==id)throw bad()
  const mode=row.DeliveryType
  if(mode!==undefined&&mode!=='Live'&&mode!=='Sandbox')throw bad()
  profile={observations:mode!==undefined&&options.date===undefined?
   observations({manifest,resourceId,asOf:clock()},[['server_sandbox',mode==='Sandbox'?'1':'0']]):[],
   sources:[{id:source,status:'available'}]}
  if(!Array.isArray(row.ApiTokens)||!row.ApiTokens.length)throw new ProviderError('unauthorized')
  const candidate=row.ApiTokens[0]
  if(typeof candidate!=='string'||!/^[!-~]{1,4096}$/.test(candidate))throw bad()
  token=candidate
 }catch(e){return failed(source,e)}
 const stats=await serverReports(manifest,token,resourceId,asOf,options.date===undefined,fetcher,clock)
 return joined([profile,stats])
}
export async function collectPostmarkAccountPage(manifest:Manifest,credentials:Credentials,now:string,fetcher:typeof fetch=fetch,cursor?:string,
 date?:string,receivedAt?:()=>string):Promise<CollectionPage>{
 const inventory=await listPostmarkResources(manifest,credentials,now,fetcher,cursor,receivedAt)
 const page=await collectPostmarkResourcePage(manifest,credentials,inventory.resources.map(r=>r.id),now,{date,fetcher,receivedAt})
 return {...joined([date===undefined?{...inventory,observations:inventory.observations??[]}:{observations:[],sources:inventory.sources},page]),
  resources:inventory.resources,...(inventory.nextCursor?{nextCursor:inventory.nextCursor}:{})}
}
