import {createProviderHttp,instant,ProviderError,SerpexRateLimitError,validateCredentials,type CollectionPage,type CollectionSource,type Manifest} from '../../plugin-sdk/src/index.ts'
import type {Adapter,RawMetric} from '../src/collectors.ts'
import {observations} from '../src/observations.ts'
import {serpexCountsSection,serpexCredits,serpexEnvelope,serpexProducts,serpexSample,type SerpexSection} from './data.ts'
import {serpexSampleKeys,serpexSources as sources,serpexWindows} from './definition.ts'

const auth='serpex-report-read',path='/api/usage'
export const serpexAdapter:Adapter={
 auth,path,serpexDays:7,source:sources.usage(7),
 decode(raw){
  const r=serpexEnvelope(raw,7)
  return [...serpexCredits(r.credits).points,...serpexCountsSection(r.statistics,7).points]
 }
}
type TimedSection=SerpexSection & {at:string}
const unavailable=(id:string,e:ProviderError):CollectionSource=>({id,status:'unavailable',error:e.code})

export async function collectSerpexPage(manifest:Manifest,credentials:Record<string,string>,asOf:string,fetcher:typeof fetch=fetch,receivedAt?:()=>string):Promise<CollectionPage>{
 validateCredentials(manifest,credentials)
 instant(asOf,true)
 const points:CollectionPage['observations'][number][]=[],states:CollectionSource[]=[],errors:ProviderError[]=[]
 const refresh:NonNullable<CollectionPage['refreshResourceMetrics']>[number][]=[]
 let org:string|undefined, mismatch=false, stop:ProviderError|undefined
 let credits:TimedSection|undefined,sample:TimedSection|undefined,rate:TimedSection|undefined
 const samples:(TimedSection & {sampleOrg?:string})[]=[]
 function publish(part:TimedSection){
  states.push(part.source)
  if(part.source.error)errors.push(new ProviderError(part.source.error))
  if(part.points.length)points.push(...observations({manifest,asOf:part.at,resourceId:'account'},part.points))
 }
 for(const days of serpexWindows){
  const ids=[sources.usage(days),sources.products(days)]
  if(stop){states.push(...ids.map(id=>unavailable(id,stop!)));continue}
  try{
   const raw=await createProviderHttp(manifest,{auth,path,serpexDays:days},credentials,fetcher).get()
   const at=instant(receivedAt?.()??asOf,true)
   const r=serpexEnvelope(raw,days)
   if(r.org!==undefined){
    if(org!==undefined&&org!==r.org){mismatch=true;break}
    org=r.org
   }
   const funds=serpexCredits(r.credits)
   // A later wallet supersedes an earlier one when it has at least as many valid fields.
   if(!credits||funds.points.length>=credits.points.length)credits={...funds,at}
   const usage=serpexCountsSection(r.statistics,days),products=await serpexProducts(r.statistics,days)
   publish({...usage,at});publish({...products,at})
   if(products.source.status!=='unavailable'){
    refresh.push({resourceId:'product',descendants:true,metricIds:['serpex.product_requests_'+days+'d']})
   }
   const total=usage.points.find(p=>p[0]==='requests_'+days+'d')?.[1]
   const recent=serpexSample(r.recent,r.org,typeof total==='string'?total:undefined,days,asOf,at)
   if(r.org===undefined&&recent.source.status==='available'&&recent.sampleOrg!==undefined){
    if(org!==undefined&&org!==recent.sampleOrg){mismatch=true;break}
    org=recent.sampleOrg
   }
   samples.push({...recent,at})
  }catch(cause){
   const error=cause instanceof ProviderError?cause:new ProviderError('invalid_response')
   states.push(...ids.map(id=>unavailable(id,error)));errors.push(error)
   if(error instanceof SerpexRateLimitError){
    const at=instant(receivedAt?.()??asOf,true),measurements:RawMetric[]=[]
    if(error.limit!==undefined)measurements.push(['requests_per_second_limit',error.limit])
    if(error.remaining!==undefined)measurements.push(['requests_per_second_remaining',error.remaining])
    rate={source:measurements.length?{id:sources.rate,status:'available'}:unavailable(sources.rate,error),points:measurements,at}
   }
   if(error.httpStatus===401||error.httpStatus===503||error.code==='rate_limited')stop=error
  }
 }
 const ids=[sources.credits,sources.sample,sources.rate,...serpexWindows.flatMap(days=>[sources.usage(days),sources.products(days)])]
 if(mismatch){
  const e=new ProviderError('invalid_response')
  throw new ProviderError(e.code,undefined,undefined,ids.map(id=>unavailable(id,e)))
 }
 for(const entry of samples){
  const latest=org!==undefined&&entry.sampleOrg!==undefined&&entry.sampleOrg!==org?
   {points:[],source:unavailable(sources.sample,new ProviderError('invalid_response')),at:entry.at}:entry
  // Longer rolling windows include older requests when a short window has fewer than ten.
  if(!sample||latest.source.status!=='unavailable'||sample.source.status==='unavailable'&&latest.points.length>=sample.points.length){
   sample=latest
  }
 }
 if(!stop&&(credits?.points.length||states.some(s=>s.status==='available'))){
  refresh.push({resourceId:'account',metricIds:['serpex.requests_per_second_remaining']})
 }
 for(const [id,part] of [[sources.credits,credits],[sources.sample,sample],[sources.rate,rate]] as const){
  if(part)publish(part)
  else if(id===sources.rate&&!stop)states.push({id,status:'no_data'})
  else states.push(unavailable(id,stop??errors[0]??new ProviderError('invalid_response')))
 }
 if(sample?.source.status==='available'){
  refresh.push({resourceId:'sample/recent-requests',metricIds:serpexSampleKeys.map(key=>'serpex.'+key)})
 }
 const error=errors.find(e=>e.code==='rate_limited')??errors.find(e=>e.code==='timeout'||e.code==='upstream_error')??errors[0]
 const retryAt=Math.max(0,...errors.map(e=>e.retryAt??0))||undefined
 if(!points.length)throw new ProviderError(error?.code??'invalid_response',retryAt,error?.httpStatus,states)
 return {observations:points,sources:states,refreshMetricIds:[],refreshResourceMetrics:refresh,...(error?{error:error.code}:{}),...(retryAt?{retryAt}:{})}
}
