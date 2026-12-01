import {createProviderHttp,instant,ProviderError,validateCredentials,type CollectionPage,type CollectionSource,type Manifest,type ProviderErrorCode} from '../../plugin-sdk/src/index.ts'
import {observations} from '../src/observations.ts'
import type {Adapter,RawMetric} from '../src/collectors.ts'
import {families,paths,sourceIds} from './definition.ts'
import {invalid,readJs,readPlan,readPool,readTeams,teamPage} from './data.ts'

export const browserStackAdapter:Adapter={path:paths.automate,auth:'browserstack-report-read',source:sourceIds.automate,decode:row=>readPlan(row)}
type Family=keyof typeof paths
interface Report{family:Family;at:string;points:RawMetric[];refresh:string[];error?:ProviderError}
export async function collectBrowserStackPage(manifest:Manifest,credentials:Record<string,string>,asOf:string,fetcher:typeof fetch=fetch,receivedAt?:()=>string):Promise<CollectionPage>{
 validateCredentials(manifest,credentials)
 const now=instant(asOf,true),clock=()=>instant(receivedAt?.()??now,true)
 function get(family:Family,page?:number){
  return createProviderHttp(manifest,{auth:'browserstack-report-read',path:paths[family],...(page===undefined?{}:{browserStackPage:page})},credentials,fetcher,undefined,now).get()
 }
 async function allocations(){
  const rows:unknown[]=[]
  let first:ReturnType<typeof teamPage>|undefined
  for(let n=1;n<=4;n++){
   const page=teamPage(await get('teams',n),n)
   if(first&&(page.size!==first.size||page.total!==first.total||page.pages!==first.pages))invalid()
   first??=page
   if(page.pages>4)throw new ProviderError('response_too_large')
   rows.push(...page.rows)
   if(n>=page.pages){if(rows.length!==page.total)invalid();return readTeams(rows)}
  }
  throw new ProviderError('response_too_large')
 }
 async function run(family:Family):Promise<Report>{
  try{
   const start=clock()
   let points:RawMetric[]
   if(family==='teams')points=await allocations()
   else{
    const raw=await get(family)
    if(family==='pool')points=await readPool(raw,start,clock())
    else points=family==='js'?readJs(raw):readPlan(raw,family==='app')
   }
   const refresh=family==='teams'||family==='pool'?[...families[family]]:points.map(([key])=>key)
   if(family==='js'&&points.some(([key,v])=>key==='js_time_unlimited'&&v==='1'))refresh.push('js_time_limit_seconds')
   return {family,at:clock(),points,refresh}
  }catch(cause){return {family,at:now,points:[],refresh:[],error:cause instanceof ProviderError?cause:new ProviderError('invalid_response')}}
 }
 const names:Family[]=['automate','app','pool','js','teams']
 const reports=await Promise.all(names.map(run)),someValid=reports.some(r=>!r.error)
 const sources:CollectionSource[]=reports.map(({family,error})=>error?{id:sourceIds[family],status:'unavailable',error:error.code}:{id:sourceIds[family],status:'available'})
 const errors=reports.flatMap(r=>r.error&&!(someValid&&r.error.httpStatus===403)?[r.error]:[])
 const priority:ProviderErrorCode[]=['rate_limited','timeout','upstream_error','response_too_large','invalid_response','unauthorized']
 const error=priority.map(code=>errors.find(e=>e.code===code)).find(Boolean)??errors[0],retryAt=Math.max(0,...errors.map(e=>e.retryAt??0))||undefined
 if(error&&!someValid)throw new ProviderError(error.code,retryAt,error.httpStatus,sources)
 return {observations:reports.flatMap(r=>r.points.length?observations({manifest,asOf:r.at,resourceId:'account'},r.points):[]),sources,
  refreshMetricIds:reports.flatMap(r=>r.refresh.map(k=>'browserstack.'+k)),...(error?{error:error.code}:{}),...(retryAt?{retryAt}:{})}
}
