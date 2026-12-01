import type {Endpoint} from './http.ts'
import type {SaaSReportRead} from './saas-report-reads.ts'
import {previousUtcDay} from './time.ts'
import {type Manifest,ProviderError} from './types.ts'
import {decimal,instant,JsonNumber,object} from './validation.ts'

export const algoliaUsageOrigin='https://usage.algolia.com'
export const algoliaIndexMaxPages=12
export const algoliaIndexPageSize=100
export const algoliaCoreSelector=['total_search_requests','data_size','records','file_size','total_search_operations','total_recommend_requests',
  'querysuggestions_total_search_requests','querysuggestions_total_search_operations','total_acl_operations','total_indexing_operations',
  'total_records_operations','total_synonym_operations','total_rules_operations','total_write_operations','total_read_operations','total_operations'].join(',')
export const algoliaSupplementalSelector=['search_operations','acl_operations','indexing_operations','record_operations','synonym_operations','rule_operations',
  ...['acl','indexing','records','synonym','rules','write','read'].map(axis=>'querysuggestions_total_'+axis+'_operations'),
  'querysuggestions_total_operations','insights_operations','avg_processing_time','90p_processing_time','99p_processing_time',
  'queries_above_last_ms_processing_time','max_qps','region_max_qps','total_max_qps','used_search_capacity','avg_used_search_capacity',
  'region_used_search_capacity','region_avg_used_search_capacity','total_used_search_capacity','total_avg_used_search_capacity',
  'degraded_queries_ssd_used_queries_impacted','degraded_queries_ssd_used_seconds_impacted',
  'degraded_queries_max_capacity_queries_impacted','degraded_queries_max_capacity_seconds_impacted'].join(',')

export function algoliaUsageDay(asOf:string) {
  const window=previousUtcDay(instant(asOf,true))
  return {...window,reportedDate:window.periodStart.slice(0,10)}
}

export function validateAlgoliaCredentials(credentials:Readonly<Record<string,string>>) {
  if ((!credentials.apiKey&&!credentials.indexApiKey)||credentials.apiKey!==undefined&&credentials.apiKey===credentials.indexApiKey||
    !/^[A-Za-z0-9]{1,63}$/.test(credentials.applicationId??'')) throw new ProviderError('invalid_credentials')
}

export function algoliaRead(manifest:Manifest,endpoint:Endpoint,credentials:Readonly<Record<string,string>>,asOf?:string):SaaSReportRead {
  const inventory=endpoint.algoliaIndex===true
  if (endpoint.auth!=='algolia'||!manifest.allowedOrigins.includes(algoliaUsageOrigin)||
    endpoint.pageParameter!==(inventory?'page':undefined)) throw new ProviderError('invalid_manifest')
  const key=inventory?credentials.indexApiKey:credentials.apiKey
  if (!key) throw new ProviderError('invalid_credentials')
  const init={method:'GET',headers:{accept:'application/json','x-algolia-application-id':credentials.applicationId!,
    'x-algolia-api-key':key}}
  if (inventory) {
    if (endpoint.path!=='/1/indexes') throw new ProviderError('invalid_manifest')
    const url=new URL('/1/indexes','https://'+credentials.applicationId!.toLowerCase()+'.algolia.net')
    url.searchParams.set('hitsPerPage',String(algoliaIndexPageSize))
    url.searchParams.set('page','0')
    return {url,init,maxPages:algoliaIndexMaxPages,cursorParam:'page',next:(payload,current)=>{
      const {nbPages}=object(payload)
      if (nbPages===undefined) return undefined
      if (!(nbPages instanceof JsonNumber)) throw new ProviderError('invalid_response')
      const count=Number(decimal(nbPages,true))
      if (!Number.isSafeInteger(count)||count<0||current>=Math.max(1,count)) {
        throw new ProviderError('invalid_response')
      }
      return current+1<count?current+1:undefined
    }}
  }
  if (!asOf||![algoliaCoreSelector,algoliaSupplementalSelector].some(selector=>endpoint.path==='/1/usage/'+selector)) {
    throw new ProviderError('invalid_manifest')
  }
  const {periodStart,periodEnd}=algoliaUsageDay(asOf)
  const url=new URL(endpoint.path,algoliaUsageOrigin)
  url.searchParams.set('granularity','daily')
  url.searchParams.set('startDate',periodStart)
  url.searchParams.set('endDate',new Date(Date.parse(periodEnd)-1).toISOString())
  return {url,init,maxPages:1,cursorParam:'',next:()=>undefined}
}
