import {createProviderHttp,instant,ProviderError,validateCredentials,type CollectionPage,type CollectionResource,type CollectionSource,type Manifest} from '../../plugin-sdk/src/index.ts'
import type {Adapter,RawMetric} from '../src/collectors.ts'
import {observations} from '../src/observations.ts'
import {aiKeys,incidentKeys,licenseKeys} from './definition.ts'
import {pagerdutyAdvance,pagerdutyIncidents,pagerdutyLicenseReport,pagerdutyLicenses} from './data.ts'

const licenseSource='pagerduty-licenses',aiSource='pagerduty-advance-usage',incidentSource='pagerduty-incident-usage'
export const pagerdutyAdapter:Adapter={path:'/licenses',auth:'pagerduty-report-read',source:licenseSource,decode:pagerdutyLicenses}
export const pagerdutyLatestDate=(nowMs:number)=>new Date(nowMs-2*86400000).toISOString().slice(0,10)
export async function collectPagerdutyPage(manifest:Manifest,credentials:Record<string,string>,asOf:string,fetcher:typeof fetch=fetch,
 date?:string,receivedAt?:()=>string,mode:'manual'|'oauth'='manual'):Promise<CollectionPage>{
 validateCredentials(manifest,credentials)
 asOf=instant(asOf,true)
 const latest=pagerdutyLatestDate(Date.parse(asOf)),day=date??latest,history=date!==undefined
 if(instant(day+'T00:00:00Z',true).slice(0,10)!==day||day>latest)throw new ProviderError('invalid_timestamp')
 const auth=mode==='oauth'?'pagerduty-oauth-read':'pagerduty-report-read'
 type Report={source:CollectionSource;points:RawMetric[];at:string;keys:string[];error?:ProviderError}
 async function read(id:string,path:string,keys:string[],decode:(raw:unknown)=>RawMetric[],dated:boolean):Promise<Report>{
  try{
   const raw=await createProviderHttp(manifest,{path,auth,...(dated?{pagerdutyDate:day}:{})},credentials,fetcher,undefined,asOf).get()
   const at=instant(receivedAt?.()??asOf,true),points=decode(raw)
   return {source:{id,status:points.length||id===licenseSource?'available':'no_data'},points,at,
    keys:points.length||id===licenseSource?keys:[]}
  }catch(cause){
   const error=cause instanceof ProviderError?cause:new ProviderError('invalid_response')
   return {source:{id,status:'unavailable',error:error.code},points:[],at:asOf,keys:[],error}
  }
 }
 let listed:CollectionResource[]=[]
 const licenses=(raw:unknown)=>{const result=pagerdutyLicenseReport(raw);listed=result.resources;return result.points}
 const reports=await Promise.all([
  ...(history?[]:[read(licenseSource,'/licenses',licenseKeys,licenses,false)]),
  ...(mode==='oauth'?[]:[read(aiSource,'/analytics/metrics/pd_advance_usage/features',aiKeys,v=>pagerdutyAdvance(v,day),true),
    read(incidentSource,'/analytics/metrics/incidents/all',incidentKeys,v=>pagerdutyIncidents(v,day),true)])
 ])
 // This unfiltered incident endpoint requires an account API key. The AI report alone may include only the caller's visible teams.
 const unfiltered=reports.some(r=>r.source.id===incidentSource&&!r.error)
 const ai=reports.find(r=>r.source.id===aiSource)
 if(ai&&!unfiltered){
  ai.keys=ai.keys.filter(key=>key.startsWith('daily_feature_'))
  ai.points=ai.points.filter(([, ,details])=>details?.resourceId!=='account').map(([key,value,details])=>[
   key,value,{...details,completeness:'unknown'}])
 }
 const sources=reports.map(r=>r.source)
 if(mode==='oauth')sources.push(...[aiSource,incidentSource].map((id):CollectionSource=>({id,status:'unavailable',error:'unauthorized'})))
 const available=reports.some(r=>!r.error)
 const errors=reports.flatMap(r=>r.error&&!(available&&!history&&r.source.id!==licenseSource&&r.error.httpStatus===403)?[r.error]:[])
 const error=errors.find(e=>e.code==='rate_limited')??errors.find(e=>e.code==='upstream_error'||e.code==='timeout')??errors[0]
 const retryAt=Math.max(0,...errors.map(e=>e.retryAt??0))||undefined
 if(!available)throw new ProviderError(error?.code??'unauthorized',retryAt,error?.httpStatus,sources)
 const points=reports.flatMap(r=>r.points.length?observations({manifest,resourceId:'account',asOf:r.at},r.points):[])
 const licenseOK=reports.some(r=>r.source.id===licenseSource&&!r.error)
 const ids=new Set(points.map(p=>p.resourceId).filter(id=>id.startsWith('feature/')))
 return {observations:points,sources,...(error?{error:error.code}:{}),...(retryAt?{retryAt}:{}),
  ...(history?{}:{refreshMetricIds:reports.flatMap(r=>r.keys.map(k=>'pagerduty.'+k)),resources:[...listed,...[...ids].map(id=>({id,name:id.slice('feature/'.length)}))],
   ...(licenseOK?{completedResourcePrefixes:['license/','role/']}:{})})}
}
