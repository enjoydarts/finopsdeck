import {createProviderHttp,instant,previousUtcDay,ProviderError,validateCredentials,type CollectionPage,type CollectionSource,type Manifest} from '../../plugin-sdk/src/index.ts'
import type {Adapter,RawMetric} from '../src/collectors.ts'
import {observations} from '../src/observations.ts'
import {liveKeys} from './definition.ts'
import {sauceActivity,sauceDay,sauceIdentity,sauceLive,sauceUsage,type SauceCloud} from './data.ts'

const auth='saucelabs-report-read',livePath='/rest/v1.2/users/{keyId}/concurrency',usagePath='/usage-analytics/v1/concurrency/org'
export const sauceLabsAdapter:Adapter={path:livePath,auth,source:'saucelabs-live-concurrency',decode:(raw,ctx)=>sauceLive(raw,ctx.collectedAt??ctx.asOf).points}
interface Report {source:CollectionSource;points:RawMetric[];at:string;error?:ProviderError}
export async function collectSauceLabsPage(manifest:Manifest,credentials:Record<string,string>,asOf:string,fetcher:typeof fetch=fetch,
 date?:string,receivedAt?:()=>string):Promise<CollectionPage>{
 validateCredentials(manifest,credentials)
 asOf=instant(asOf,true)
 const latest=previousUtcDay(asOf).periodStart.slice(0,10),target=date??latest
 if(!/^\d{4}-\d{2}-\d{2}$/.test(target)||target>latest)throw new ProviderError('invalid_timestamp')
 sauceDay(target)
 const region=credentials.site!.split('.')[1]!,clock=()=>instant(receivedAt?.()??asOf,true)
 const get=(path:string,options:{sauceDate?:string;sauceOrganization?:string;sauceSource?:SauceCloud}={})=>
  createProviderHttp(manifest,{path,auth,...options},credentials,fetcher).get()
 const failed=(id:string,cause:unknown):Report=>{
  const error=cause instanceof ProviderError?cause:new ProviderError('invalid_response')
  return {source:{id,status:'unavailable',error:error.code},points:[],at:asOf,error}
 }
 async function read(id:string,fn:()=>Promise<RawMetric[]>,identity=false):Promise<Report>{
  try{const points=await fn();return {source:{id,status:identity||points.length?'available':'no_data'},points,at:clock()}}
  catch(cause){return failed(id,cause)}
 }
 let verifiedOrg:string|undefined,liveOrg:string|undefined
 const [identity,live,activity]=await Promise.all([
  read('saucelabs-identity',async()=>{verifiedOrg=sauceIdentity(await get('/auth/v1/identity'),credentials.keyId!);return []},true),
  date===undefined?read('saucelabs-live-concurrency',async()=>{const r=sauceLive(await get(livePath),clock());liveOrg=r.organization;return r.points}):undefined,
  read('saucelabs-org-activity',async()=>sauceActivity(await get('/rest/v1/activity/organization',{sauceDate:target}),region,target))
 ])
 const liveReport=live&&verifiedOrg&&liveOrg&&verifiedOrg!==liveOrg?failed(live.source.id,new ProviderError('invalid_response')):live
 // The authenticated live response independently identifies its organization when identity lookup is unavailable.
 const org=verifiedOrg??(identity.error?.httpStatus===403||identity.error?.httpStatus===404?liveOrg:undefined)
 const clouds=['vdc','rdc'] as const
 const usage=await Promise.all(clouds.map(cloud=>{
  const id='saucelabs-'+cloud+'-usage'
  if(!org)return failed(id,identity.error??new ProviderError('invalid_response'))
  return read(id,async()=>sauceUsage(await get(usagePath,{sauceOrganization:org,sauceDate:target,sauceSource:cloud}),org,region,cloud,target,date===undefined))
 }))
 const metricReports=[...(liveReport?[liveReport]:[]),...usage,activity],reports=[identity,...metricReports],sources=reports.map(r=>r.source)
 const errors=reports.flatMap(r=>r.error?[r.error]:[]),error=errors.find(e=>e.code==='rate_limited')??errors.find(e=>e.code==='timeout'||e.code==='upstream_error')??errors[0]
 const retryAt=Math.max(0,...errors.map(e=>e.retryAt??0))||undefined
 if(error&&metricReports.every(r=>r.error))throw new ProviderError(error.code,retryAt,error.httpStatus,sources)
 const ids=(keys:readonly string[])=>keys.map(k=>'saucelabs.'+k)
 const refreshResourceMetrics:NonNullable<CollectionPage['refreshResourceMetrics']>[number][]=[]
 if(date===undefined){
  if(liveReport&&!liveReport.error){
   refreshResourceMetrics.push({resourceId:'account',metricIds:ids(liveReport.points.filter(p=>p[2]?.resourceId==='account').map(p=>p[0]))})
   if(liveReport.points.some(p=>p[0].startsWith('team_')))
    refreshResourceMetrics.push({resourceId:'team',descendants:true,metricIds:ids(liveKeys.map(k=>'team_'+k))})
  }
  // A day without usage is silent about current capacity. Update only the individual
  // readings supplied by each day report, including its explicitly supplied limits.
 }
 return {observations:metricReports.flatMap(r=>r.points.length?observations({manifest,asOf:r.at,resourceId:'account'},r.points):[]),
  sources,...(date===undefined?{refreshMetricIds:[],refreshResourceMetrics}:{}),...(error?{error:error.code}:{}),...(retryAt?{retryAt}:{})}
}
