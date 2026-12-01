import {createProviderHttp,instant,ProviderError,validateCredentials,type CollectionPage,type Manifest} from '../../plugin-sdk/src/index.ts'
import type {Adapter} from '../src/collectors.ts'
import {observations} from '../src/observations.ts'
import {serpapiAccount,serpapiSources} from './data.ts'

export const serpapiAdapter:Adapter={auth:'serpapi-report-read',path:'/account.json',source:'serpapi-monthly-searches',
 decode:raw=>serpapiAccount(raw).points}

export async function collectSerpapiPage(manifest:Manifest,credentials:Record<string,string>,asOf:string,
 fetcher:typeof fetch=fetch,receivedAt?:()=>string):Promise<CollectionPage>{
 instant(asOf,true)
 validateCredentials(manifest,credentials)
 try{
  const {auth,path}=serpapiAdapter
  const payload=await createProviderHttp(manifest,{auth,path},credentials,fetcher).get()
  const receipt=instant(receivedAt?.()??asOf,true)
  const {points,sources,resources,completedResourcePrefixes,refreshResourceMetrics}=serpapiAccount(payload)
  return {observations:observations({manifest,asOf:receipt,resourceId:'account'},points),sources,refreshMetricIds:[],refreshResourceMetrics,
   ...(completedResourcePrefixes.length?{resources,completedResourcePrefixes}:{}),...(sources.some(s=>s.error)?{error:'invalid_response' as const}:{})}
 }catch(cause){
  const e=cause instanceof ProviderError?cause:new ProviderError('invalid_response')
  throw new ProviderError(e.code,e.retryAt,e.httpStatus,e.sources??serpapiSources.map(id=>({id,status:'unavailable',error:e.code})))
 }
}
