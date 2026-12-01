import type {Endpoint} from './http.ts'
import {hasOnlyReportInputs} from './operations-report-reads.ts'
import {ProviderError,type Manifest} from './types.ts'
import {instant} from './validation.ts'

export type SearchReportAuth='firecrawl-report-read'|'searchapi-report-read'|'serpapi-report-read'|'serpex-report-read'
const origins:ReadonlyMap<string,string>=new Map([
  ['firecrawl','https://api.firecrawl.dev'], ['searchapi','https://www.searchapi.io'], ['serpapi','https://serpapi.com'], ['serpex','https://api.serpex.dev']
])
const firecrawlHistory='/v2/team/credit-usage/historical'
const firecrawlActivity='/v2/team/activity'
const firecrawlPaths=new Set([
  '/v2/team/credit-usage',firecrawlHistory,'/v2/team/token-usage','/v2/team/token-usage/historical',
  '/v2/team/queue-status','/v2/concurrency-check',firecrawlActivity
])
const searchAnalytics='/api/v1/search_analytics'
const invalid=()=>new ProviderError('invalid_manifest')

export function isSearchReportAuth(auth:Endpoint['auth']){
  return ['firecrawl-report-read','searchapi-report-read','serpapi-report-read','serpex-report-read'].includes(auth)
}

export function isSearchReport(id:string,endpoint:Endpoint){
  return origins.has(id)||isSearchReportAuth(endpoint.auth)||endpoint.searchApiDate!==undefined||
    endpoint.firecrawlRead!==undefined||endpoint.firecrawlCursor!==undefined||endpoint.serpexDays!==undefined
}

function searchApiDay(date:string|undefined){
  if(!date||!/^\d{4}-\d{2}-\d{2}$/.test(date))throw invalid()
  try{return instant(date+'T00:00:00Z',true)}catch{throw invalid()}
}

export function searchReportRead(manifest:Manifest,endpoint:Endpoint,credentials:Readonly<Record<string,string>>){
  const {id}=manifest
  const {path,firecrawlCursor,firecrawlRead,searchApiDate,serpexDays}=endpoint
  const origin=origins.get(id)
  if(!origin||!manifest.allowedOrigins.includes(origin)||endpoint.auth!==id+'-report-read')throw invalid()
  const inputs=id==='firecrawl'&&path===firecrawlActivity?['firecrawlCursor']:
    id==='firecrawl'&&path===firecrawlHistory?['firecrawlRead']:
    id==='searchapi'&&path===searchAnalytics?['searchApiDate']:
    id==='serpex'&&path==='/api/usage'?['serpexDays']:[]
  if(!hasOnlyReportInputs(endpoint,inputs))throw invalid()
  const key=credentials.apiKey
  if(!key||!/^[-A-Za-z0-9._~+/]+={0,2}$/.test(key))throw new ProviderError('invalid_credentials')
  const headers:Record<string,string>={accept:'application/json'}
  let url:URL
  if(id==='firecrawl'){
    if(!firecrawlPaths.has(path))throw invalid()
    url=new URL(path,origin)
    if(path===firecrawlActivity){
      url.searchParams.set('limit','100')
      if(firecrawlCursor!==undefined){
        if(!/^[A-Za-z0-9_-]{32,160}$/.test(firecrawlCursor))throw invalid()
        url.searchParams.set('cursor',firecrawlCursor)
      }
    }
    if(firecrawlRead!==undefined){
      if(firecrawlRead!=='daily'&&firecrawlRead!=='daily_endpoint')throw invalid()
      url.searchParams.set('bin','day')
      if(firecrawlRead==='daily_endpoint')url.searchParams.set('byEndpoint','true')
    }
  }else if(id==='searchapi'){
    if(!['/api/v1/me',searchAnalytics].includes(path))throw invalid()
    url=new URL(path,origin)
    if(path===searchAnalytics){
      const start=searchApiDay(searchApiDate)
      url.searchParams.set('bucket','daily')
      url.searchParams.set('time_period_min',start)
      url.searchParams.set('time_period_max',start.slice(0,10)+'T23:59:59.999Z')
    }
    if(credentials.zeroRetention==='true')url.searchParams.set('zero_retention','true')
  }else if(id==='serpex'){
    if(path!=='/api/usage'||(serpexDays!==1&&serpexDays!==7&&serpexDays!==30))throw invalid()
    url=new URL(path,origin)
    url.searchParams.set('days',String(serpexDays))
  }else{
    if(path!=='/account.json')throw invalid()
    url=new URL(path,origin)
    url.searchParams.set('api_key',key)
  }
  if(id!=='serpapi')headers.authorization='Bearer '+key
  return {url,init:{method:'GET',headers}}
}

/** Serpex publishes the real account quota only in its throttling response. */
export class SerpexRateLimitError extends ProviderError {
  readonly limit?:string
  readonly remaining?:string
  constructor(headers:Headers,retryAt?:number){
    super('rate_limited',retryAt,429)
    const limit=headers.get('x-ratelimit-limit')
    const remaining=headers.get('x-ratelimit-remaining')
    if(limit&&/^[1-9]\d{0,17}$/.test(limit))this.limit=limit
    if(remaining&&/^(?:0|[1-9]\d{0,17})$/.test(remaining)&&
      (this.limit===undefined||BigInt(remaining)<=BigInt(this.limit)))this.remaining=remaining
  }
}
