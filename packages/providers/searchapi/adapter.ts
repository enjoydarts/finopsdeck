import {createProviderHttp,instant,ProviderError,validateCredentials,type CollectionPage,type CollectionSource,type Manifest} from '../../plugin-sdk/src/index.ts'
import type {Adapter} from '../src/collectors.ts'
import {observations} from '../src/observations.ts'
import {searchApiAccount,searchApiAnalytics,type SearchApiResult} from './data.ts'
import {searchApiSources as sources} from './definition.ts'

const auth='searchapi-report-read',accountPath='/api/v1/me',analyticsPath='/api/v1/search_analytics'
export const searchApiAdapter:Adapter={auth,path:accountPath,source:sources.account,
 decode:(r,ctx)=>searchApiAccount(r,ctx.collectedAt??ctx.asOf).points}
export function searchApiLatestDate(nowMs:number){return new Date(nowMs-86400000).toISOString().slice(0,10)}
export function searchApiHistoryFloor(nowMs:number){
 const floor=new Date(nowMs)
 floor.setUTCFullYear(floor.getUTCFullYear()-1)
 const firstFullDay=Math.ceil(floor.getTime()/86400000)*86400000
 return new Date(firstFullDay).toISOString().slice(0,10)
}
export async function collectSearchApiPage(manifest:Manifest,credentials:Record<string,string>,asOf:string,fetcher:typeof fetch=fetch,
 date?:string,receivedAt?:()=>string):Promise<CollectionPage>{
 validateCredentials(manifest,credentials)
 if(credentials.zeroRetention!==undefined&&credentials.zeroRetention!=='true')throw new ProviderError('invalid_credentials')
 const now=Date.parse(instant(asOf,true)),latest=searchApiLatestDate(now),day=date??latest
 if(!/^\d{4}-\d\d-\d\d$/.test(day)||instant(day+'T00:00:00Z',true).slice(0,10)!==day||day>latest||day<searchApiHistoryFloor(now))
  throw new ProviderError('invalid_timestamp')
 const readings:CollectionPage['observations'][number][]=[],states:CollectionSource[]=[],errors:ProviderError[]=[],retire:string[]=[]
 let accountReadable=false
 async function read(path:string,ids:string[],decode:(raw:unknown,at:string)=>SearchApiResult|Promise<SearchApiResult>){
  try{
   const endpoint={auth,path,...(path===analyticsPath?{searchApiDate:day}:{})} as const
   const payload=await createProviderHttp(manifest,endpoint,credentials,fetcher,undefined,asOf).get()
   const at=instant(receivedAt?.()??asOf,true),result=await decode(payload,at)
   if(result.points.length)readings.push(...observations({manifest,asOf:at,resourceId:'account'},result.points))
   if(path===accountPath&&result.sources.some(s=>s.status==='available'))accountReadable=true
   states.push(...result.sources)
   retire.push(...result.retire)
   for(const s of result.sources)if(s.error)errors.push(new ProviderError(s.error))
  }catch(cause){
   const error=cause instanceof ProviderError?cause:new ProviderError('invalid_response')
   states.push(...ids.map(id=>({id,status:'unavailable' as const,error:error.code})))
   // Scale entitlement and Enterprise retention policy can independently restrict analytics.
   if(!(path===analyticsPath&&accountReadable&&error.httpStatus===403))errors.push(error)
  }
 }
 if(date===undefined)await read(accountPath,[sources.account,sources.hourly,sources.subscription],searchApiAccount)
 await read(analyticsPath,[sources.analytics,sources.engines],raw=>searchApiAnalytics(raw,day))
 const error=errors.find(e=>e.code==='rate_limited')??errors.find(e=>e.code==='upstream_error'||e.code==='timeout')??errors[0]
 const retryAt=Math.max(0,...errors.map(e=>e.retryAt??0))||undefined
 if(!readings.length&&!states.some(s=>s.id===sources.analytics&&s.status==='no_data')){
  throw new ProviderError(error?.code??'invalid_response',retryAt,error?.httpStatus,states)
 }
 return {sources:states,observations:readings,...(date===undefined?{refreshMetricIds:[],refreshResourceMetrics:retire.length?
  [{resourceId:'account',metricIds:retire.map(id=>'searchapi.'+id)}]:[]}:{}),...(error?{error:error.code}:{}),...(retryAt?{retryAt}:{})}
}
