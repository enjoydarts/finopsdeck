import {combineDecimals,createProviderHttp,decimal,instant,JsonNumber,object,ProviderError,validateCredentials,
 type CollectionPage,type CollectionSource,type Manifest} from '../../plugin-sdk/src/index.ts'
import type {Adapter,RawMetric} from '../src/collectors.ts'
import {observations} from '../src/observations.ts'

const auth='scrapingbee-report-read',path='/api/v1/usage'
const credits='scrapingbee-credit-usage',concurrency='scrapingbee-concurrency',renewal='scrapingbee-renewal'
const creditFields=[['max_api_credit','credit_limit'],['used_api_credit','credits_used']] as const
const concurrencyFields=[['max_concurrency','concurrency_limit'],['current_concurrency','concurrent_requests']] as const
const schema=new Set<string>([...creditFields,...concurrencyFields].map(([field])=>field))
schema.add('renewal_subscription_date')
const invalid=()=>new ProviderError('invalid_response')
function renewalDate(v:unknown){
 if(typeof v!=='string')throw invalid()
 const m=/^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d{1,9}))?(Z|[+\-]\d\d:\d\d)?$/.exec(v)
 if(!m)throw invalid()
 // ScrapingBee's CLI displays its offset-free renewal timestamp as UTC. An explicit offset takes precedence.
 const utcSecond=instant(m[1]+(m[3]??'Z')).slice(0,19)
 const fraction=(m[2]??'').replace(/0+$/,'').padEnd(3,'0')
 return utcSecond+'.'+fraction+'Z'
}
function decode(payload:unknown){
 const r=object(payload),points:RawMetric[]=[],sources:CollectionSource[]=[],retire:string[]=[]
 let renewalId:string|undefined,renewalKnown=false
 if(Object.keys(r).some(k=>!schema.has(k)))throw invalid()
 function counters(source:string,fields:readonly (readonly [string,string])[]){
  const values=new Map<string,string>()
  let malformed=false
  for(const [field,id] of fields){
   if(r[field]==null)continue
   try{
    if(!(r[field] instanceof JsonNumber))throw invalid()
    const value=decimal(r[field],true);values.set(id,value);points.push([id,value])
   }catch{malformed=true}
  }
  sources.push(malformed?{id:source,status:'unavailable',error:'invalid_response'}:{id:source,status:values.size?'available':'no_data'})
  return values
 }
 const c=counters(credits,creditFields),limit=c.get('credit_limit'),used=c.get('credits_used')
 if(limit!==undefined&&used!==undefined){
  const remaining=combineDecimals(limit,used,'subtract')
  if(remaining.startsWith('-'))retire.push('scrapingbee.remaining_credits')
  else points.push(['remaining_credits',remaining])
 }
 counters(concurrency,concurrencyFields)
 if(!points.length)throw new ProviderError('invalid_response',undefined,undefined,sources)
 if(r.renewal_subscription_date==null||r.renewal_subscription_date===''){
  renewalKnown=Object.hasOwn(r,'renewal_subscription_date')
  sources.push({id:renewal,status:'no_data'})
 }else{
  try{renewalId='renewal/'+renewalDate(r.renewal_subscription_date);points.push(['renewal_scheduled','1',{resourceId:renewalId,coverage:'resource'}]);renewalKnown=true;sources.push({id:renewal,status:'available'})}
  catch{sources.push({id:renewal,status:'unavailable',error:'invalid_response'})}
 }
 return {points,sources,retire,renewalId,renewalKnown}
}
export const scrapingBeeAdapter:Adapter={auth,path,source:credits,decode:raw=>decode(raw).points}
export function scrapingBeeUsagePage(payload:unknown,manifest:Manifest,asOf:string,receivedAt?:()=>string):CollectionPage{
 instant(asOf,true)
 const at=instant(receivedAt?.()??asOf,true),r=decode(payload)
 return {observations:observations({manifest,asOf:at,resourceId:'account'},r.points),sources:r.sources,refreshMetricIds:[],
  refreshResourceMetrics:[...(r.retire.length?[{resourceId:'account',metricIds:r.retire}]:[]),
   ...(r.renewalKnown?[{resourceId:'renewal',descendants:true as const,metricIds:['scrapingbee.renewal_scheduled']}]:[])],
  ...(r.renewalKnown?{completedResourcePrefixes:['renewal/'],resources:r.renewalId?[{id:r.renewalId,name:r.renewalId.slice(8).replace('T',' ').replace(/Z$/,' UTC')}]:[]}:{}),
  ...(r.sources.some(s=>s.error)?{error:'invalid_response' as const}:{})}
}
export async function collectScrapingBeePage(manifest:Manifest,credentials:Record<string,string>,asOf:string,
 fetcher:typeof fetch=fetch,receivedAt?:()=>string):Promise<CollectionPage>{
 validateCredentials(manifest,credentials)
 asOf=instant(asOf,true)
 try{
  const raw=await createProviderHttp(manifest,{auth,path},credentials,fetcher,undefined,asOf).get()
  return scrapingBeeUsagePage(raw,manifest,asOf,receivedAt)
 }catch(cause){
  if(cause instanceof ProviderError&&!cause.sources)throw new ProviderError(cause.code,cause.retryAt,cause.httpStatus,
   [credits,concurrency,renewal].map(id=>({id,status:'unavailable',error:cause.code})))
  throw cause
 }
}
