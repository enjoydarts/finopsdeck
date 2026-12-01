import {createProviderHttp,instant,ProviderError,validateCredentials,type CollectionPage,type CollectionSource,type Manifest} from '../../plugin-sdk/src/index.ts'
import type {Adapter,RawMetric} from '../src/collectors.ts'
import {observations} from '../src/observations.ts'
import {computeBalance,computeModels} from './data.ts'
import {computeModelKeys,computeSources} from './definition.ts'

const auth='compute-network-report-read',balancePath='/v1/balance',modelsPath='/v1/models'
export const computeNetworkAdapter:Adapter={path:balancePath,auth,source:computeSources.balance,decode:computeBalance}
type Report={source:CollectionSource;at:string;points:RawMetric[];error?:ProviderError}
export async function collectComputeNetworkPage(manifest:Manifest,credentials:Record<string,string>,asOf:string,fetcher:typeof fetch=fetch,
 receivedAt?:()=>string):Promise<CollectionPage>{
 validateCredentials(manifest,credentials)
 asOf=instant(asOf,true)
 async function read(id:string,path:string,decode:(raw:unknown)=>RawMetric[]):Promise<Report>{
  try{
   const raw=await createProviderHttp(manifest,{auth,path},credentials,fetcher).get(),points=decode(raw)
   return {source:{id,status:'available'},at:instant(receivedAt?.()??asOf,true),points}
  }catch(cause){
   const error=cause instanceof ProviderError?cause:new ProviderError('invalid_response')
   return {source:{id,status:'unavailable',error:error.code},at:asOf,points:[],error}
  }
 }
 const [balance,models]=await Promise.all([read(computeSources.balance,balancePath,computeBalance),read(computeSources.models,modelsPath,computeModels)])
 const reports=[balance,models],sources=reports.map(r=>r.source)
 const errors=reports.flatMap(r=>r.error?[r.error]:[]),error=errors.find(e=>e.code==='rate_limited')??errors.find(e=>e.code==='timeout'||e.code==='upstream_error')??errors[0]
 const retryAt=Math.max(0,...errors.map(e=>e.retryAt??0))||undefined
 if(balance.error?.httpStatus===401)throw new ProviderError('unauthorized',retryAt,401,sources)
 if(error&&reports.every(r=>r.error))throw new ProviderError(error.code,retryAt,error.httpStatus,sources)
 return {sources,observations:reports.flatMap(r=>r.points.length?observations({manifest,asOf:r.at,resourceId:'account'},r.points):[]),
  refreshMetricIds:[],...(!models.error?{refreshResourceMetrics:[{resourceId:'model',descendants:true,
   metricIds:computeModelKeys.map(k=>'compute_network.'+k)}]}:{}),...(error?{error:error.code}:{}),...(retryAt?{retryAt}:{})}
}
