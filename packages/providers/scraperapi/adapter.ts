import {createProviderHttp,instant,object,ProviderError,validateCredentials,type CollectionPage,type CollectionSource,type Manifest} from '../../plugin-sdk/src/index.ts'
import type {ResourceMetricRefresh} from '../../plugin-sdk/src/types.ts'
import type {Adapter,RawMetric} from '../src/collectors.ts'
import {observations} from '../src/observations.ts'
import {account,jobs,parsers,projects,type Inventory} from './data.ts'

const auth='scraperapi-report-read'
export const scraperapiAdapter:Adapter={auth,path:'/account',source:'scraperapi-account',decode:(value,ctx)=>account(value,ctx.asOf)}
type Result={points:RawMetric[];ids?:string[];prefix?:string;stateMetric?:string;refresh?:ResourceMetricRefresh[]}
type Report={id:string;at:string;result?:Result;error?:ProviderError}
const ids=(keys:readonly string[])=>keys.map(k=>'scraperapi.'+k)
const transient=(e:ProviderError)=>['timeout','upstream_error','rate_limited'].includes(e.code)
function inventory(prefix:string,data:Inventory):Result{
 const key=data.stateMetric
 return {...data,prefix,refresh:key?[{resourceId:prefix.slice(0,-1),descendants:true,metricIds:ids([key])}]:[]}
}
async function digest(roster:readonly string[]){
 const bytes=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(roster.join(',')))
 return Array.from(new Uint8Array(bytes),b=>b.toString(16).padStart(2,'0')).join('')
}
export async function collectScraperapiPage(manifest:Manifest,credentials:Record<string,string>,asOf:string,fetcher:typeof fetch=fetch,receivedAt?:()=>string,cursor?:string):Promise<CollectionPage>{
 validateCredentials(manifest,credentials)
 const now=instant(asOf,true),clock=()=>instant(receivedAt?.()??now,true)
 const continuation=cursor===undefined?undefined:/^sa1:([a-f0-9]{64}):([1-9]\d{0,2})$/.exec(cursor)
 if(cursor!==undefined&&(!continuation||Number(continuation[2])%6!==0))throw new ProviderError('unsupported_cursor')
 async function read(id:string,path:string,decode:(raw:unknown,at:string)=>Result,project?:string):Promise<Report>{
  try{
   const http=createProviderHttp(manifest,{auth,path,...(project===undefined?{}:{scraperApiProject:project})},credentials,fetcher,undefined,now)
   const data=await http.get(),at=clock()
   return {id,at,result:decode(data,at)}
  }catch(e){return {id,at:clock(),error:e instanceof ProviderError?e:new ProviderError('invalid_response')}}
 }
 const list=read('scraperapi-projects','/api/projects',(raw,at)=>inventory('project/',projects(raw,at)))
 const reports:Report[]=[]
 if(!continuation){
  reports.push(...await Promise.all([
   read('scraperapi-account','/account',(raw,at)=>{
    const points=account(raw,at),tier=object(raw).plan
    return {points,refresh:typeof tier==='string'&&tier.trim()?[{resourceId:'plan',descendants:true,metricIds:ids(['plan_selected'])}]:[]}
   }),
   read('scraperapi-parsers','/parsers',(raw,at)=>inventory('parser/',parsers(raw,at)))
  ]))
 }
 const roster=await list
 if(!continuation||roster.error)reports.push(roster)
 let nextCursor:string|undefined
 if(roster.result?.ids){
  const projectIds=roster.result.ids,offset=continuation?Number(continuation[2]):0
  const hash=await digest(projectIds)
  if(continuation&&(continuation[1]!==hash||offset>=projectIds.length))throw new ProviderError('unsupported_cursor')
  const selected=projectIds.slice(offset,offset+6)
  for(let i=0;i<selected.length;i+=2){
   reports.push(...await Promise.all(selected.slice(i,i+2).map(project=>
    read('scraperapi-jobs/'+project,'/api/projects/{id}/jobs',(raw,at)=>inventory('project/'+project+'/job/',jobs(raw,project,at)),project))))
  }
  if(offset+selected.length<projectIds.length)nextCursor='sa1:'+hash+':'+(offset+selected.length)
 }
 const sources:CollectionSource[]=reports.map(r=>r.error?{id:r.id,status:'unavailable',error:r.error.code}:{id:r.id,status:'available'})
 const available=reports.some(r=>r.result)
 const errors=reports.flatMap(r=>r.error?[r.error]:[])
 const important=reports.flatMap(r=>r.error&&!(available&&r.id!=='scraperapi-account'&&r.error.httpStatus===403)?[r.error]:[])
 const error=important.find(e=>e.code==='rate_limited')??important.find(transient)??important[0]
 const retryAt=Math.max(0,...errors.map(e=>e.retryAt??0))||undefined
 if(error&&(!available||transient(error)))throw new ProviderError(error.code,retryAt,error.httpStatus,sources)
 const ok=reports.filter(r=>r.result)
 const inventories=ok.flatMap(r=>r.result?.ids&&r.result.prefix?[{ids:r.result.ids,prefix:r.result.prefix}]:[])
 return {observations:ok.flatMap(r=>observations({manifest,asOf:r.at,resourceId:'account'},r.result!.points)),sources,
  ...(inventories.length?{resources:inventories.flatMap(r=>r.ids.map(id=>({id:r.prefix+id,name:r.prefix+id})))}:{}),
  completedResourcePrefixes:inventories.map(r=>r.prefix),refreshMetricIds:[],
  refreshResourceMetrics:ok.flatMap(r=>r.result!.refresh??[]),...(nextCursor?{nextCursor}:{}),...(error?{error:error.code}:{}),...(retryAt?{retryAt}:{})}
}
