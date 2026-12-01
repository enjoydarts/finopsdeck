import {createProviderHttp,instant,ProviderError,validateCredentials,type CollectionPage,type CollectionSource,type Manifest} from '../../plugin-sdk/src/index.ts'
import type {Adapter,RawMetric} from '../src/collectors.ts'
import {observations} from '../src/observations.ts'
import {convertapiAccount,convertapiActivity,convertapiFormats} from './data.ts'
import {accountKeys,activityKeys,formatKeys} from './definition.ts'

const accountSource='convertapi-account',activitySource='convertapi-statistics',formatSource='convertapi-statistics-formats'
export function convertapiReportingDate(asOf:string){
 return new Date(Date.parse(instant(asOf,true))-36*3600000).toISOString().slice(0,10)
}
// Public retention spans at most 12 calendar months. The boundary day may still have records.
export function convertapiHistoryFloor(nowMs:number){
 const day=new Date(convertapiReportingDate(new Date(nowMs).toISOString())+'T00:00:00Z')
 const last=new Date(Date.UTC(day.getUTCFullYear()-1,day.getUTCMonth()+1,0)).getUTCDate()
 return new Date(Date.UTC(day.getUTCFullYear()-1,day.getUTCMonth(),Math.min(last,day.getUTCDate()))).toISOString().slice(0,10)
}
export const convertapiAdapter:Adapter={path:'/user',auth:'convertapi-report-read',source:accountSource,decode:convertapiAccount}
export async function collectConvertapiPage(manifest:Manifest,credentials:Record<string,string>,asOf:string,fetcher:typeof fetch=fetch,
 date?:string,receivedAt?:()=>string):Promise<CollectionPage>{
 validateCredentials(manifest,credentials)
 asOf=instant(asOf,true)
 const latest=convertapiReportingDate(asOf),target=date??latest
 if(!/^\d{4}-\d{2}-\d{2}$/.test(target)||instant(target+'T00:00:00Z',true).slice(0,10)!==target||target>latest)
  throw new ProviderError('invalid_timestamp')
 if(target<convertapiHistoryFloor(Date.parse(asOf)))return {observations:[],sources:[{id:activitySource,status:'no_data'},{id:formatSource,status:'no_data'}]}
 const get=(path:string,day?:string)=>createProviderHttp(manifest,{path,auth:'convertapi-report-read',...(day?{convertapiDate:day}:{})},credentials,fetcher).get()
 const clock=()=>instant(receivedAt?.()??asOf,true)
 type Report={source:CollectionSource;points:RawMetric[];at:string;error?:ProviderError;keys:string[]}
 async function read(id:string,keys:string[],fn:()=>Promise<RawMetric[]>):Promise<Report>{
  try{const points=await fn();return {points,source:{id,status:points.length?'available':'no_data'},at:clock(),keys}}
  catch(cause){
   const error=cause instanceof ProviderError?cause:new ProviderError('invalid_response')
   return {points:[],source:{id,status:'unavailable',error:error.code},error,at:asOf,keys:[]}
  }
 }
 const activity=get('/user/statistic',target).then(raw=>convertapiActivity(raw,target))
 const reports=await Promise.all([
  ...(date===undefined?[read(accountSource,accountKeys,async()=>convertapiAccount(await get('/user')))]:[]),
  read(activitySource,activityKeys,async()=>(await activity).points),read(formatSource,formatKeys,async()=>convertapiFormats(await activity))
 ])
 const sources=reports.map(r=>r.source),errors=reports.flatMap(r=>r.error?[r.error]:[])
 const error=errors.find(e=>e.code==='rate_limited')??errors.find(e=>e.code==='timeout'||e.code==='upstream_error')??errors[0]
 const retryAt=Math.max(0,...errors.map(e=>e.retryAt??0))||undefined
 if(error&&sources.every(s=>s.status==='unavailable'))throw new ProviderError(error.code,retryAt,error.httpStatus,sources)
 return {sources,observations:reports.flatMap(r=>r.points.length?observations({manifest,asOf:r.at,resourceId:'account'},r.points):[]),
  ...(error?{error:error.code}:{}),...(retryAt?{retryAt}:{}),
  ...(date===undefined?{refreshMetricIds:reports.flatMap(r=>r.keys.map(key=>'convertapi.'+key))}:{})}
}
