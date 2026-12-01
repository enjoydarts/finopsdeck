import {createProviderHttp,instant,ProviderError,validateCredentials,type CollectionPage,type CollectionSource,type Manifest,type ProviderErrorCode} from '../../plugin-sdk/src/index.ts'
import type {ResourceMetricRefresh} from '../../plugin-sdk/src/types.ts'
import type {Adapter,RawMetric} from '../src/collectors.ts'
import {observations} from '../src/observations.ts'
import {cloudConvertUserId,invalid,listPage,userCredits,VisibleList} from './data.ts'
import {cloudConvertSources as source,countKeys} from './definition.ts'

export const cloudConvertAdapter:Adapter={auth:'cloudconvert-report-read',path:'/v2/users/me',source:source.user,decode:userCredits}
type Report={id:string;points:RawMetric[];at:string;replace?:string[];refresh?:ResourceMetricRefresh[];error?:ProviderError;unknown?:boolean}
export async function collectCloudConvertPage(manifest:Manifest,credentials:Record<string,string>,asOf:string,fetcher:typeof fetch=fetch,receivedAt?:()=>string,grant?:{expectedUserId?:string;taskAccess?:boolean}):Promise<CollectionPage>{
 validateCredentials(manifest,credentials)
 const now=instant(asOf,true),clock=()=>instant(receivedAt?.()??now,true)
 function read(path:string,page?:number){
  return createProviderHttp(manifest,{auth:'cloudconvert-report-read',path,...(page===undefined?{}:{cloudConvertPage:page})},credentials,fetcher,undefined,now).get()
 }
 function failure(id:string,cause:unknown):Report{return {id,at:now,points:[],error:cause instanceof ProviderError?cause:new ProviderError('invalid_response')}}
 function wallet(raw:unknown):Report[]{
  try{return [{id:source.user,points:userCredits(raw),at:clock(),replace:['remaining_credits']}]}
  catch(e){return [failure(source.user,e)]}
 }
 async function user():Promise<Report[]>{
  try{return wallet(await read('/v2/users/me'))}catch(e){return [failure(source.user,e)]}
 }
 async function list(type:'jobs'|'tasks'):Promise<Report[]>{
  try{
   const list=new VisibleList();let previousLast:number|null=null,previousTotal:string|null=null
   for(let page=1;page<=6;page++){
    const parsed=listPage(await read('/v2/'+type,page),type,page),at=clock()
    if(page>1&&(previousLast!==parsed.last||previousTotal!==parsed.total))invalid()
    previousLast=parsed.last;previousTotal=parsed.total
    for(const row of parsed.rows)list.append(row,type,at)
    if(parsed.more)continue
    const keys=countKeys(type);if(type==='tasks')keys.push('operation_tasks')
    const out:Report[]=[{id:source[type],at,points:list.counts(type),replace:keys}]
    if(type==='tasks')for(const family of ['credits','duration'] as const){
     const result=list.quantity(family);out.push({id:source[family],at,points:result.points,refresh:result.refresh,
      unknown:result.missing,...(result.invalid?{error:new ProviderError('invalid_response')}:{})})
    }
    return out
   }
   throw new ProviderError('response_too_large')
  }catch(e){return (type==='jobs'?[source.jobs]:[source.tasks,source.credits,source.duration]).map(id=>failure(id,e))}
 }
 async function authorized():Promise<Report[]>{
  if(!grant)return (await Promise.all([user(),list('jobs'),list('tasks')])).flat()
  const denied=new ProviderError('unauthorized',undefined,403)
  let profile:unknown
  try{
   profile=await read('/v2/users/me')
   let account:string
   try{account=cloudConvertUserId(profile)}catch{throw denied}
   if(account!==grant.expectedUserId)throw denied
  }catch(cause){
   const error=failure(source.user,cause).error!
   throw new ProviderError(error.code,error.retryAt,error.httpStatus,Object.values(source).map(id=>({id,status:'unavailable',error:error.code})))
  }
  const balance=wallet(profile)
  if(grant.taskAccess!==true)return [...balance,...[source.jobs,source.tasks,source.credits,source.duration].map(id=>failure(id,denied))]
  return [...balance,...(await Promise.all([list('jobs'),list('tasks')])).flat()]
 }
 const reports=await authorized()
 const sources:CollectionSource[]=reports.map(r=>r.error?{id:r.id,status:'unavailable',error:r.error.code}:{id:r.id,status:r.points.length&&!r.unknown?'available':'no_data'})
 const validBalance=reports.some(r=>r.id===source.user&&!r.error)
 const errors=reports.flatMap(r=>r.error&&!(validBalance&&r.id!==source.user&&r.error.httpStatus===403)?[r.error]:[])
 const priority:ProviderErrorCode[]=['rate_limited','timeout','upstream_error','response_too_large','invalid_response','unauthorized']
 const error=priority.map(code=>errors.find(e=>e.code===code)).find(Boolean)??errors[0],retryAt=Math.max(0,...errors.map(e=>e.retryAt??0))||undefined
 if(error&&reports.every(r=>r.error&&!r.points.length))throw new ProviderError(error.code,retryAt,error.httpStatus,sources)
 return {sources,observations:reports.flatMap(r=>r.points.length?observations({manifest,resourceId:'account',asOf:r.at},r.points):[]),
  refreshMetricIds:reports.flatMap(r=>(r.replace??[]).map(k=>'cloudconvert.'+k)),refreshResourceMetrics:reports.flatMap(r=>r.refresh??[]),
  ...(error?{error:error.code}:{}),...(retryAt?{retryAt}:{})}
}
