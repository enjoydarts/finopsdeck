import {instant,previousUtcDay,ProviderError,validateCredentials,type CollectionPage,type Manifest,type ResourceMetricRefresh} from '../../plugin-sdk/src/index.ts'
import {birdDailyPaths,birdLegacyPaths,birdManual,birdWalletPath,type BirdRegion} from '../../plugin-sdk/src/bird.ts'
import {fetchBirdReport} from '../../plugin-sdk/src/http.ts'
import {observations} from '../src/observations.ts'
import type {RawMetric} from '../src/collectors.ts'
import {balance,dayScope,legacyDaily,modernDaily,wallets,workspaceIdentity} from './data.ts'
import {quotas,rates} from './limits.ts'
import {quotaUnits,walletFields} from './definition.ts'

type Credentials=Record<string,string>
function values(m:Manifest,raw:RawMetric[],at:string){
  return raw.length?observations({manifest:m,asOf:at,resourceId:'account'},raw):[]
}
export async function readBirdWallets(m:Manifest,region:BirdRegion,accessToken:string,asOf:string,fetcher:typeof fetch=fetch,receivedAt?:()=>string){
  instant(asOf,true)
  const data=await fetchBirdReport(m,{type:'delegated',key:accessToken,region},birdWalletPath,undefined,fetcher)
  const at=instant(receivedAt?.()??asOf,true)
  const {metrics,walletIds}=wallets(data,at)
  return {observations:values(m,metrics,at),walletIds,sources:[{id:'bird-wallets',status:walletIds.length?'available' as const:'no_data' as const}],
    refreshMetricIds:metricIds(walletFields.map(f=>'wallet_'+f))}
}
const metricIds=(keys:readonly string[])=>keys.map(k=>'bird.'+k)
function refresh(resourceId:string,keys:readonly string[]):ResourceMetricRefresh{
  return {resourceId,descendants:true,metricIds:metricIds(keys)}
}
function merge(pages:CollectionPage[]):CollectionPage{
  const failures=pages.filter(p=>p.error)
  const failure=failures.find(p=>p.error==='rate_limited')??failures.find(p=>p.error==='timeout'||p.error==='upstream_error')??failures[0]
  const sources=pages.flatMap(p=>p.sources??[])
  const retryAt=Math.max(0,...failures.map(p=>p.retryAt??0))||undefined
  if(failure&&sources.every(s=>s.status==='unavailable'))throw new ProviderError(failure.error!,retryAt,undefined,sources)
  return {observations:pages.flatMap(p=>p.observations),sources,error:failure?.error,retryAt,
    refreshMetricIds:pages.flatMap(p=>p.refreshMetricIds??[]),refreshResourceMetrics:pages.flatMap(p=>p.refreshResourceMetrics??[])}
}
export async function collectBirdPage(m:Manifest,c:Credentials,at:string,fetcher:typeof fetch=fetch,cursor?:string,date?:string,receivedAt?:()=>string):Promise<CollectionPage>{
  if(cursor!==undefined)throw new ProviderError('unsupported_cursor')
  at=instant(at,true)
  const day=date??previousUtcDay(at).periodStart.slice(0,10)
  if(dayScope(day).periodEnd>at)throw new ProviderError('invalid_timestamp')
  if(c.transport==='bird-oauth'){
    if(date!==undefined)return {observations:[]}
    if(c.region!=='us1'&&c.region!=='eu1')throw new ProviderError('invalid_credentials')
    const {observations,sources,refreshMetricIds}=await readBirdWallets(m,c.region,c.accessToken!,at,fetcher,receivedAt)
    return {observations,sources,refreshMetricIds}
  }
  validateCredentials(m,c)
  const auth=birdManual(c.apiKey!)
  async function report(source:string,path:string,requestDay:string|undefined,decode:(body:unknown,receipt:string)=>RawMetric[],
    refreshKeys:readonly string[]=[],scopes:readonly ResourceMetricRefresh[]=[]):Promise<CollectionPage>{
    try{
      const body=await fetchBirdReport(m,auth,path,requestDay,fetcher),receipt=instant(receivedAt?.()??at,true)
      const points=values(m,decode(body,receipt),receipt)
      return {observations:points,sources:[{id:source,status:points.length?'available':'no_data'}],
        ...(date===undefined?{refreshMetricIds:metricIds(refreshKeys),refreshResourceMetrics:scopes}:{})}
    }catch(cause){
      const e=cause instanceof ProviderError?cause:new ProviderError('upstream_error')
      return {observations:[],sources:[{id:source,status:'unavailable',error:e.code}],error:e.code,retryAt:e.retryAt}
    }
  }
  if(auth.type==='legacy'){
    const jobs=Object.entries(birdLegacyPaths).map(([name,route])=>report('bird-legacy-'+name,'/reporting/'+route,day,
      body=>legacyDaily(name as keyof typeof birdLegacyPaths,body,day),[],[refresh('legacy/'+name,['legacy_daily_count','legacy_daily_duration'])]))
    if(date===undefined)jobs.unshift(report('bird-legacy-balance','/balance',undefined,balance,['account_balance','account_credits']))
    return merge(await Promise.all(jobs))
  }
  let id:ReturnType<typeof workspaceIdentity>
  try{id=workspaceIdentity(await fetchBirdReport(m,auth,'/v1/workspace',undefined,fetcher))}
  catch(cause){
    const e=cause instanceof ProviderError?cause:new ProviderError('upstream_error')
    throw new ProviderError(e.code,e.retryAt,e.httpStatus,[{id:'bird-workspace-identity',status:'unavailable',error:e.code}])
  }
  const ws='workspace/'+id.ws
  const jobs=Object.entries(birdDailyPaths).map(([name,path])=>report('bird-workspace-'+name,'/v1/'+path,day,
    (body,receipt)=>modernDaily(name as keyof typeof birdDailyPaths,body,day,ws,receipt),[],[refresh(ws+'/'+name,['workspace_daily_count','workspace_daily_distinct'])]))
  if(date===undefined){
    const quotaKeys=quotaUnits.flatMap(u=>['limit','used','remaining'].map(k=>'quota_'+u+'_'+k))
    jobs.push(report('bird-workspace-quotas','/v1/workspace/quotas',undefined,(b,r)=>quotas(b,id,r),[...quotaKeys,'quota_switch']),
      report('bird-workspace-rates','/v1/workspace/rate-limits',undefined,(b,r)=>rates(b,id,r),['rate_window','rate_limit','rate_remaining']))
  }
  const page=merge(await Promise.all(jobs))
  return {...page,sources:[{id:'bird-workspace-identity',status:'available'},...page.sources??[]]}
}
