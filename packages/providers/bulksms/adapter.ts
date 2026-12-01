import {
  createProviderHttp,instant,object,previousUtcDay,ProviderError,validateCredentials,
  type CollectionPage,type CollectionSource,type Manifest,type ProviderErrorCode
} from '../../plugin-sdk/src/index.ts'
import {observations} from '../src/observations.ts'
import type {Adapter,RawMetric} from '../src/collectors.ts'
import {addMessagePage,bulkSmsProfile,dailyMetrics,messageTotals} from './data.ts'
import {bulkSmsRecentDayStart,bulkSmsMaxPages,bulkSmsSources,messageMetrics,profileMetrics} from './definition.ts'

export const bulkSmsAdapter:Adapter={
  path:'/v1/profile',auth:'bulksms-report-read',source:bulkSmsSources.profile,decode:bulkSmsProfile,refreshMetrics:profileMetrics
}

const families=['counts','parts','credits'] as const
type Report={source:string;keys:readonly string[];points:RawMetric[];at:string;error?:ProviderError}

export async function collectBulkSmsPage(manifest:Manifest,credentials:Record<string,string>,asOf:string,fetcher:typeof fetch=fetch,
  date?:string,receivedAt?:()=>string):Promise<CollectionPage>{
  validateCredentials(manifest,credentials)
  const now=instant(asOf,true)
  const selected=date??previousUtcDay(now).periodStart.slice(0,10)
  if(!/^\d{4}-\d\d-\d\d$/.test(selected)||selected>=now.slice(0,10))
    throw new ProviderError('invalid_timestamp')
  const periodStart=instant(selected+'T00:00:00Z',true)
  const periodEnd=new Date(Date.parse(periodStart)+86_400_000).toISOString()
  const receipt=()=>receivedAt?instant(receivedAt(),true):now
  const failed=(cause:unknown)=>cause instanceof ProviderError?cause:new ProviderError('invalid_response')
  async function profile():Promise<Report[]>{
    try{
      const http=createProviderHttp(manifest,bulkSmsAdapter,credentials,fetcher,undefined,now)
      const points=bulkSmsProfile(object(await http.get()))
      return [{source:bulkSmsSources.profile,keys:profileMetrics,points,at:receipt()}]
    }catch(cause){
      return [{source:bulkSmsSources.profile,keys:profileMetrics,points:[],at:now,error:failed(cause)}]
    }
  }
  async function messages():Promise<Report[]>{
    try{
      const totals=messageTotals()
      let before:string|undefined
      for(let page=0;page<bulkSmsMaxPages;page++){
        const client=createProviderHttp(manifest,{path:'/v1/messages',auth:'bulksms-report-read',bulkSmsDate:selected,
          ...(before?{bulkSmsBeforeId:before}:{})},credentials,fetcher,undefined,now)
        before=addMessagePage(await client.get(),totals,periodStart,periodEnd,before)
        if(before===undefined){
          const at=receipt(),data=dailyMetrics(totals,{periodStart,periodEnd},selected>=bulkSmsRecentDayStart(Date.parse(now)))
          return families.map(key=>{
            const invalid=key!=='counts'&&(totals.SENT[key].invalid||totals.RECEIVED[key].invalid)
            return {source:bulkSmsSources[key],keys:messageMetrics[key],points:data[key],at,
              ...(invalid?{error:new ProviderError('invalid_response')}:{})}
          })
        }
      }
      throw new ProviderError('response_too_large')
    }catch(cause){
      return families.map(key=>({source:bulkSmsSources[key],keys:messageMetrics[key],points:[],at:now,error:failed(cause)}))
    }
  }
  const reports=(await Promise.all(date===undefined?[profile(),messages()]:[messages()])).flat()
  const sources:CollectionSource[]=reports.map(({source,points,error})=>error?{id:source,status:'unavailable',error:error.code}:
    {id:source,status:points.length?'available':'no_data'})
  const errors=reports.flatMap(r=>r.error?[r.error]:[])
  const priority:ProviderErrorCode[]=['rate_limited','timeout','upstream_error','response_too_large','unauthorized','invalid_response']
  const error=priority.map(code=>errors.find(e=>e.code===code)).find(Boolean)??errors[0]
  const retryAt=Math.max(0,...errors.map(e=>e.retryAt??0))||undefined
  if(error&&reports.every(r=>r.error))throw new ProviderError(error.code,retryAt,error.httpStatus,sources)
  return {sources,observations:reports.flatMap(r=>r.points.length?observations({manifest,resourceId:'account',asOf:r.at},r.points):[]),
    ...(date===undefined?{refreshMetricIds:reports.filter(r=>!r.error).flatMap(r=>r.keys.map(k=>'bulksms.'+k))}:{}),
    ...(error?{error:error.code}:{}),...(retryAt?{retryAt}:{})}
}
