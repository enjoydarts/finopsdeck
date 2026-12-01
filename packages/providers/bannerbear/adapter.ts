import {createProviderHttp,instant,ProviderError,validateCredentials,type CollectionPage,type CollectionSource,type Manifest,type ProviderErrorCode} from '../../plugin-sdk/src/index.ts'
import type {Adapter,RawMetric} from '../src/collectors.ts'
import {observations} from '../src/observations.ts'
import {bannerbearV5Account,InventoryScan,legacyAccount,legacyCredits,legacyCurrent,readQuota,readScopes} from './data.ts'
import {inventories,inventoryKeys,inventorySource,type Inventory} from './definition.ts'

export {bannerbearWorkspaceId,bannerbearV5Account} from './data.ts'
export const bannerbearAdapter:Adapter={auth:'bannerbear-report-read',path:'/v5/account',source:'bannerbear-v5-account',decode:raw=>readQuota(bannerbearV5Account(raw).regular)}
interface Report {id:string;points:RawMetric[];at:string;refresh:readonly string[];error?:ProviderError}
const v5Account='bannerbear-v5-account',v5Ai='bannerbear-v5-ai-quota',v2Account='bannerbear-v2-account',v2Current='bannerbear-v2-current-project'

export async function collectBannerbearPage(manifest:Manifest,credentials:Record<string,string>,asOf:string,fetcher:typeof fetch=fetch,receivedAt?:()=>string):Promise<CollectionPage>{
 validateCredentials(manifest,credentials)
 const now=instant(asOf,true),clock=()=>instant(receivedAt?.()??now,true)
 const denied=new ProviderError('unauthorized',undefined,403)
 function get(path:string,page?:number){
  return createProviderHttp(manifest,{auth:'bannerbear-report-read',path,...(page===undefined?{}:{bannerbearPage:page})},credentials,fetcher,undefined,now).get()
 }
 function success(id:string,points:RawMetric[],refresh:readonly string[]=points.map(([key])=>key)):Report{return {id,at:clock(),points,refresh}}
 function failed(id:string,cause:unknown):Report{
  return {id,at:now,points:[],refresh:[],error:cause instanceof ProviderError?cause:new ProviderError('invalid_response')}
 }
 function decode(id:string,fn:()=>RawMetric[]):Report{
  try{return success(id,fn())}catch(e){return failed(id,e)}
 }
 async function inventory(kind:Inventory,workspaceId?:string):Promise<Report>{
  const id=inventorySource(kind),legacy=kind==='projects',scan=new InventoryScan()
  try{
   for(let page=1;page<=(legacy?4:3);page++){
    const raw=await get((legacy?'/v2/':'/v5/')+kind,page)
    if(scan.append(kind,raw,workspaceId,clock()))return success(id,scan.finish(kind,workspaceId),inventoryKeys[kind].filter(k=>!scan.incomplete.has(k)))
   }
   throw new ProviderError('response_too_large')
  }catch(e){return failed(id,e)}
 }
 async function legacy():Promise<Report[]>{
  async function account(){
   try{
    const row=legacyAccount(await get('/v2/account'))
    return [decode(v2Account,()=>legacyCredits(row)),decode(v2Current,()=>legacyCurrent(row.current_project))]
   }catch(e){return [failed(v2Account,e),failed(v2Current,e)]}
  }
  const [wallet,projects]=await Promise.all([account(),inventory('projects')])
  return [...wallet,projects]
 }
 async function reports():Promise<Report[]>{
  let account:ReturnType<typeof bannerbearV5Account>,payload:unknown
  try{payload=await get('/v5/account')}
  catch(e){
   if(e instanceof ProviderError&&e.httpStatus===401)return legacy()
   return [failed(v5Account,e)]
  }
  try{account=bannerbearV5Account(payload)}
  catch(e){return [failed(v5Account,e)]}
  const wallet=decode(v5Account,()=>readQuota(account.regular)),ai=decode(v5Ai,()=>account.ai==null?[]:readQuota(account.ai,true))
  let scopes:readonly string[]
  try{scopes=readScopes(account.apiKey)}
  catch(e){return [wallet,ai,...inventories.map(k=>failed(inventorySource(k),e))]}
  const lists=await Promise.all(inventories.map(kind=>{
   const scope=kind+':read'
   if(scopes.length&&!scopes.includes(scope))return failed(inventorySource(kind),denied)
   return inventory(kind,account.workspaceId)
  }))
  return [wallet,ai,...lists]
 }
 const result=await reports()
 const sources:CollectionSource[]=result.map(r=>r.error?{id:r.id,status:'unavailable',error:r.error.code}:{id:r.id,status:r.points.length?'available':'no_data'})
 const usable=result.some(r=>r.points.length)
 const errors=result.flatMap(r=>r.error&&!(usable&&(r.error.httpStatus===403||(r.id.startsWith('bannerbear-v2-')&&r.error.httpStatus===401)))?[r.error]:[])
 const priority:ProviderErrorCode[]=['rate_limited','timeout','upstream_error','response_too_large','invalid_response','unauthorized']
 const error=priority.map(c=>errors.find(e=>e.code===c)).find(Boolean)??errors[0],retryAt=Math.max(0,...errors.map(e=>e.retryAt??0))||undefined
 if(error&&!usable)throw new ProviderError(error.code,retryAt,error.httpStatus,sources)
 return {observations:result.flatMap(r=>r.points.length?observations({manifest,resourceId:'account',asOf:r.at},r.points):[]),sources,
  refreshMetricIds:result.flatMap(r=>r.refresh.map(k=>'bannerbear.'+k)),...(error?{error:error.code}:{}),...(retryAt?{retryAt}:{})}
}
