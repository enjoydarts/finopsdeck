import type {Endpoint} from './http.ts'
import {hasOnlyReportInputs} from './operations-report-reads.ts'
import {ProviderError,type Manifest} from './types.ts'

export type ScrapingUsageAuth='scraperapi-report-read'|'scrapingant-report-read'|'scrapingbee-report-read'
const providers=new Set(['scraperapi','scrapingant','scrapingbee'])
const auths=new Set(['scraperapi-report-read','scrapingant-report-read','scrapingbee-report-read'])
const scraperRoutes=new Map([
  ['/account','https://api.scraperapi.com'],
  ['/parsers','https://aiparser.scraperapi.com'],
  ['/api/projects','https://datapipeline.scraperapi.com'],
  ['/api/projects/{id}/jobs','https://datapipeline.scraperapi.com']
])
const jobs='/api/projects/{id}/jobs'
const invalid=()=>new ProviderError('invalid_manifest')

export function isScrapingUsageAuth(auth:Endpoint['auth']){
  return auths.has(auth)
}
export function isScrapingUsage(id:string,endpoint:Endpoint){
  return providers.has(id)||isScrapingUsageAuth(endpoint.auth)||endpoint.scraperApiProject!==undefined
}

export function scrapingUsageRead(manifest:Manifest,endpoint:Endpoint,credentials:Readonly<Record<string,string>>){
  const id=manifest.id
  const {scraperApiProject:project,path}=endpoint
  if(!providers.has(id)||endpoint.auth!==id+'-report-read'||
     !hasOnlyReportInputs(endpoint,id==='scraperapi'&&path===jobs?['scraperApiProject']:[]))throw invalid()
  const key=credentials.apiKey
  if(!key||!/^[-A-Za-z0-9._~+/]+={0,2}$/.test(key))throw new ProviderError('invalid_credentials')
  const headers:Record<string,string>={accept:'application/json'}
  let url:URL
  if(id==='scraperapi'){
    const origin=scraperRoutes.get(path)
    if(!origin)throw invalid()
    if(path===jobs&&(!project||!/^[1-9]\d{0,15}$/.test(project)||!Number.isSafeInteger(Number(project))))throw invalid()
    url=new URL(path.replace('{id}',project??''),origin)
    url.searchParams.set('api_key',key)
  }else if(id==='scrapingant'){
    if(path!=='/v2/usage')throw invalid()
    url=new URL(path,'https://api.scrapingant.com')
    url.searchParams.set('x-api-key',key)
  }else{
    if(path!=='/api/v1/usage')throw invalid()
    url=new URL(path,'https://app.scrapingbee.com')
    headers.authorization='Bearer '+key
  }
  if(!manifest.allowedOrigins.includes(url.origin))throw invalid()
  return {url,init:{method:'GET',headers}}
}
