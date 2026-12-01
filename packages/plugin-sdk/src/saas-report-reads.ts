import type {Endpoint} from './http.ts'
import {algoliaRead,algoliaUsageOrigin} from './algolia-reads.ts'
import {previousUtcDay} from './time.ts'
import {type Manifest,ProviderError} from './types.ts'
import {instant,object} from './validation.ts'

export const sumologicOrigins=['https://api.sumologic.com',...['au','ca','ch','de','esc','eu','fed','jp','kr','us2']
  .map(region=>'https://api.'+region+'.sumologic.com')]
const segmentOrigins=['https://api.segmentapis.com','https://eu1.api.segmentapis.com']
export const sumoPageSize=100
export const sumoPageLimit=3
export const segmentPageSize=1000
export const segmentResourcePageLimit=3
const sumoPaths=new Set(['/api/v1/account/status','/api/v1/account/usageForecast','/api/v1/organizations/usages','/api/v1/budgets/usage',
  '/api/v2/ingestBudgets','/api/v1/monitors/usageInfo','/api/v1/slos/usageInfo',
  ...['scheduledViews','partitions','fields','eventExtractionRules'].map(group=>'/api/v1/'+group+'/quota')])
const segmentPaths={
  'workspace-api-calls':'/usage/api-calls/daily','workspace-mtu':'/usage/mtu/daily',
  'source-api-calls':'/usage/api-calls/sources/daily','source-mtu':'/usage/mtu/sources/daily',
  'workspace-event-volume':'/events/volume','source-event-volume':'/events/volume'
} as const
export type SegmentRead=keyof typeof segmentPaths
export type SaaSReportRead={url:URL;init:RequestInit;maxPages:number;cursorParam:string;next:(payload:unknown,page:number)=>string|number|undefined}
const invalid=()=>new ProviderError('invalid_manifest')

export function segmentReportDay(asOf:string) {
  const window=previousUtcDay(instant(asOf,true))
  return {...window,reportedDate:window.periodStart.slice(0,10)}
}

export function auditedSaasOrigin(url:URL) {
  return sumologicOrigins.includes(url.origin)||segmentOrigins.includes(url.origin)||url.origin===algoliaUsageOrigin||
    url.protocol==='https:'&&/^[a-z0-9]{1,63}\.algolia\.net$/.test(url.host)&&url.pathname==='/1/indexes'
}

export function sumoOAuthCredential(manifest:Manifest,credentials:Readonly<Record<string,string>>) {
  const origin='https://'+credentials.site
  if (manifest.id!=='sumologic'||!Object.keys(credentials).every(key=>key==='site'||key==='oauthAccessToken')||
    !sumologicOrigins.includes(origin)||!manifest.allowedOrigins.includes(origin)||
    !/^[A-Za-z0-9._~-]{1,4096}$/.test(credentials.oauthAccessToken??'')) throw new ProviderError('invalid_credentials')
}

function opaque(value:unknown){
  return typeof value==='string'&&/^[\x21-\x7e]{1,2048}$/.test(value)?value:undefined
}

function sumoRead(manifest:Manifest,endpoint:Endpoint,credentials:Readonly<Record<string,string>>):SaaSReportRead {
  const {path,auth,pageParameter}=endpoint
  const origin='https://'+credentials.site
  const oauth=auth==='sumo-oauth'
  const paged=path==='/api/v1/budgets/usage'||path==='/api/v2/ingestBudgets'
  if (!sumologicOrigins.includes(origin)||!manifest.allowedOrigins.includes(origin)||!sumoPaths.has(path)||
      (!oauth&&auth!=='basic')||pageParameter!==(paged?'cursor':undefined)) throw invalid()
  if (!oauth&&(!credentials.keyId||credentials.keyId.includes(':')||!credentials.apiKey)) throw new ProviderError('invalid_credentials')
  const url=new URL(path,origin)
  if (paged) url.searchParams.set('limit',String(sumoPageSize))
  const authorization=oauth?'Bearer '+credentials.oauthAccessToken:'Basic '+btoa(credentials.keyId+':'+credentials.apiKey)
  const children=path==='/api/v1/organizations/usages'
  const headers={accept:'application/json',authorization,...(children?{'content-type':'application/json'}:{})}
  const init={method:children?'POST':'GET',headers,...(children?{body:'{}'}:{})}
  return {url,init,maxPages:paged?sumoPageLimit:1,cursorParam:'token',next:payload=>paged?opaque(object(payload).next):undefined}
}

function segmentUsage(manifest:Manifest,endpoint:Endpoint,credentials:Readonly<Record<string,string>>,asOf?:string):SaaSReportRead {
  const {segmentRead,auth,path,pageParameter}=endpoint
  const origin='https://'+credentials.site
  if (auth!=='bearer'||!segmentRead||!Object.hasOwn(segmentPaths,segmentRead)||segmentPaths[segmentRead]!==path||!asOf||
      !segmentOrigins.includes(origin)||!manifest.allowedOrigins.includes(origin)) throw invalid()
  const group=segmentRead.startsWith('source-')
  if (pageParameter!==(group?'cursor':undefined)) throw invalid()
  const {reportedDate,periodStart,periodEnd}=segmentReportDay(asOf)
  const url=new URL(path,origin)
  if (path==='/events/volume') {
    url.searchParams.set('granularity','DAY')
    url.searchParams.set('startTime',periodStart)
    url.searchParams.set('endTime',periodEnd)
  } else url.searchParams.set('period',reportedDate.slice(0,7)+'-01')
  url.searchParams.set('pagination.count',String(segmentPageSize))
  if (group&&path==='/events/volume') url.searchParams.set('groupBy','source')
  const init={method:'GET',headers:{accept:'application/vnd.segment.v1+json',authorization:'Bearer '+credentials.apiKey}}
  return {url,init,maxPages:group?segmentResourcePageLimit:1,cursorParam:'pagination.cursor',
    next:payload=>group?opaque(object(object(object(payload).data).pagination).next):undefined}
}

export function auditedSaasRead(manifest:Manifest,endpoint:Endpoint,credentials:Readonly<Record<string,string>>,asOf?:string):SaaSReportRead {
  if (endpoint.origin!==undefined||endpoint.window!==undefined||endpoint.json!==undefined||endpoint.emptyPost!==undefined||
    endpoint.graphql!==undefined||endpoint.responseFormat!==undefined||endpoint.awsOperation!==undefined||endpoint.awsNextToken!==undefined||
    endpoint.resendRead!==undefined||endpoint.dataForSeoRead!==undefined||endpoint.telnyxRead!==undefined||endpoint.mailersendRead!==undefined||
    endpoint.gitlabRead!==undefined||endpoint.hostingerRead!==undefined||endpoint.plivoRead!==undefined||endpoint.mistralUsage!==undefined||
    endpoint.ociGrouping!==undefined||endpoint.moonshotRead!==undefined||
    (manifest.id!=='segment'&&endpoint.segmentRead!==undefined)||(manifest.id!=='algolia'&&endpoint.algoliaIndex!==undefined)) throw invalid()
  if (manifest.id==='sumologic') return sumoRead(manifest,endpoint,credentials)
  if (manifest.id==='segment') return segmentUsage(manifest,endpoint,credentials,asOf)
  if (manifest.id==='algolia') return algoliaRead(manifest,endpoint,credentials,asOf)
  throw invalid()
}
