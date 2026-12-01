import {createProviderHttp,instant,object,ProviderError,validateCredentials,type CollectionPage,type CollectionSource,type Manifest,type ResourceMetricRefresh} from '../../plugin-sdk/src/index.ts'
import type {Adapter,RawMetric} from '../src/collectors.ts'
import {observations} from '../src/observations.ts'
import {accountUsage,keyUsage,logDay,organizationDay,tavilyHash,usageEnvelope} from './data.ts'

const auth='tavily-report-read',usage='tavily-account-usage',key='tavily-key-usage',logs='tavily-logs',org='tavily-org',segments='tavily-org-breakdown'
export const tavilyAdapter:Adapter={auth,path:'/usage',source:usage,decode:raw=>accountUsage(usageEnvelope(raw).account)}
export const tavilyLatestDate=(nowMs:number)=>new Date(nowMs-36*3600000).toISOString().slice(0,10)
export async function collectTavilyPage(manifest:Manifest,credentials:Record<string,string>,asOf:string,fetcher:typeof fetch=fetch,date?:string,receivedAt?:()=>string):Promise<CollectionPage>{
 validateCredentials(manifest,credentials)
 asOf=instant(asOf,true)
 const latest=tavilyLatestDate(Date.parse(asOf)),target=date??latest,history=date!==undefined,name=credentials.organizationName
 if(instant(target+'T00:00:00Z',true).slice(0,10)!==target||target>latest)throw new ProviderError('invalid_timestamp')
 const clock=()=>instant(receivedAt?.()??asOf,true),sources:CollectionSource[]=[],errors:ProviderError[]=[]
 const points:RawMetric[][]=[],stamps:string[]=[],refresh:ResourceMetricRefresh[]=[]
 const fetchReport=(path:string,dated=false)=>createProviderHttp(manifest,{path,auth,...(dated?{tavilyDate:target}:{})},credentials,fetcher,undefined,asOf).get()
 function fail(id:string,cause:unknown){
  const e=cause instanceof ProviderError?cause:new ProviderError('invalid_response')
  sources.push({id,status:'unavailable',error:e.code,...(id===logs&&e.httpStatus===403?{restriction:'plan_required' as const}:{})});errors.push(e)
 }
 function record(id:string,raw:RawMetric[],at:string){
  sources.push({id,status:raw.length?'available':'no_data'})
  if(raw.length){points.push(raw);stamps.push(at)}
 }
 const ids=(keys:string[])=>keys.map(k=>'tavily.'+k)
 if(!history){
  try{
   const r=usageEnvelope(await fetchReport('/usage')),at=clock()
   try{
    const native=accountUsage(r.account);record(usage,native,at)
    if(native.some(([id])=>id==='plan_tier'))refresh.push({resourceId:'plan',descendants:true,metricIds:ids(['plan_tier'])})
   }catch(e){fail(usage,e)}
   if(r.key===undefined)sources.push({id:key,status:'no_data'})
   else try{
    const scope='key/'+await tavilyHash('credential',credentials.apiKey!),native=keyUsage(r.key,scope)
    record(key,native,at)
    if(object(r.key).limit===null)refresh.push({resourceId:scope,metricIds:ids(['key_limit'])})
   }catch(e){fail(key,e)}
  }catch(e){fail(usage,e);fail(key,e)}
 }
 try{
  const raw=await fetchReport('/logs',true);record(logs,logDay(raw,target),clock())
 }catch(e){fail(logs,e)}
 if(name){
  try{
   const raw=await fetchReport('/org-usage',true),at=clock(),r=await organizationDay(raw,name,target)
   record(org,r.summary,at)
   if(r.breakdownError)fail(segments,r.breakdownError)
   else sources.push({id:segments,status:r.details.length?'available':'no_data'})
   if(r.details.length){points.push(r.details);stamps.push(at)}
  }catch(e){fail(org,e);fail(segments,e)}
 }
 const good=sources.some(s=>s.status==='available'||s.status==='no_data'&&s.id===logs)
 const errorsToReport=errors.filter(e=>!(good&&!history&&e.httpStatus===403))
 const error=errorsToReport.find(e=>e.code==='rate_limited')??errorsToReport.find(e=>e.code==='upstream_error'||e.code==='timeout')??errorsToReport[0]
 const retryAt=Math.max(0,...errors.map(e=>e.retryAt??0))||undefined
 if(!good)throw new ProviderError(error?.code??'invalid_response',retryAt,error?.httpStatus,sources)
 const readings=points.flatMap((raw,i)=>observations({manifest,resourceId:'account',asOf:stamps[i]!},raw))
 const resources=[...new Set(readings.map(p=>p.resourceId).filter(id=>id!=='account'))].map(id=>({id,name:id}))
 return {observations:readings,sources,...(error?{error:error.code}:{}),...(retryAt?{retryAt}:{}),...(history?{}:{refreshMetricIds:[],refreshResourceMetrics:refresh,resources})}
}
