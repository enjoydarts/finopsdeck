import {createProviderHttp,instant,ProviderError,validateCredentials,type CollectionPage,type Manifest} from '../../plugin-sdk/src/index.ts'
import type {Adapter} from '../src/collectors.ts'
import {observations} from '../src/observations.ts'
import {scrapingAntUsage} from './data.ts'
import {scrapingAntSource} from './definition.ts'

export const scrapingAntAdapter:Adapter={
 auth:'scrapingant-report-read',path:'/v2/usage',source:scrapingAntSource,
 decode:(row,ctx)=>scrapingAntUsage(row,ctx.collectedAt??ctx.asOf)
}

export async function collectScrapingAntPage(manifest:Manifest,credentials:Record<string,string>,asOf:string,
 fetcher:typeof fetch=fetch,receivedAt?:()=>string):Promise<CollectionPage>{
 instant(asOf,true)
 validateCredentials(manifest,credentials)
 try{
  const {auth,path}=scrapingAntAdapter
  const report=await createProviderHttp(manifest,{auth,path},credentials,fetcher).get()
  const receipt=receivedAt?.()??asOf
  const at=instant(receipt,true)
  const points=observations({manifest,resourceId:'account',asOf:at},scrapingAntUsage(report,receipt))
  return {sources:[{id:scrapingAntSource,status:'available'}],observations:points,refreshMetricIds:[],
   refreshResourceMetrics:[
    {resourceId:'plan',descendants:true,metricIds:['scrapingant.plan_tier']},
    {resourceId:'subscription-period',descendants:true,metricIds:['scrapingant.subscription_period']}
   ]}
 }catch(cause){
  const e=cause instanceof ProviderError?cause:new ProviderError('invalid_response')
  throw new ProviderError(e.code,e.retryAt,e.httpStatus,[{id:scrapingAntSource,status:'unavailable',error:e.code}])
 }
}
