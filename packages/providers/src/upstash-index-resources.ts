import {createProviderHttp,decimal,JsonNumber,object,previousUtcDay,ProviderError,
  type CollectionPage,type CollectionResource,type Manifest} from '../../plugin-sdk/src/index.ts'
import {observations} from './observations.ts'
import {readUpstashResourceStats,upstashAccountCredentials,upstashDailySample} from './upstash-products.ts'
import type {RawMetric} from './collectors.ts'

export const upstashIndexProducts = [
  {id:'vector',prefix:'vector/index/',path:'/v2/vector/index',
    detailsDocs:'https://upstash.com/docs/devops/developer-api/vector/get_index',
    statsDocs:'https://upstash.com/docs/api-reference/vector/get-index-stats'},
  {id:'search',prefix:'search/database/',path:'/v2/search',
    detailsDocs:'https://upstash.com/docs/api-reference/search/get-search-index',
    statsDocs:'https://upstash.com/docs/api-reference/search/get-index-stats'}
] as const
type Product = typeof upstashIndexProducts[number]
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/
const snapshotFields = [
  ['monthly_cost','monthly_reported_cost','money','cost'],
  ['pending_index_count','pending_index_operations','count','gauge'],
  ['current_vector_count','stored_vectors','count','gauge'],
  ['daily_query_count','queries_today','requests','gauge'],
  ['daily_update_count','updates_today','requests','gauge'],
  ['monthly_query_count','queries_this_month','requests','gauge'],
  ['monthly_update_count','updates_this_month','requests','gauge'],
  ['monthly_bandwidth_usage','bandwidth_this_month','bytes','gauge'],
  ['storage_usage','storage','bytes','gauge'],
  ['daily_rerank_count','reranks_today','requests','gauge'],
  ['monthly_rerank_count','reranks_this_month','requests','gauge']
] as const
const datedFields = [
  ['daily_query_requests','daily_queries'],['daily_update_requests','daily_updates'],['daily_rerank_requests','daily_reranks']
] as const
const indexLimits = [
  ['max_vector_count','vector_capacity','count'],
  ['max_daily_queries','daily_query_limit','requests','search'],
  ['max_daily_updates','daily_update_limit','requests','search'],
  ['max_monthly_bandwidth','monthly_bandwidth_limit','bytes','all'],
  ['max_writes_per_second','write_rate_limit','requests_per_second'],
  ['max_query_per_second','query_rate_limit','requests_per_second'],
  ['max_reads_per_request','reads_per_request_limit','count'],
  ['max_writes_per_request','writes_per_request_limit','count']
] as const
const searchRerankLimit = ['max_monthly_reranks','monthly_rerank_limit','requests','all'] as const
function limitFields(id:Product['id']) {
  return id === 'search' ? [...indexLimits,searchRerankLimit] : indexLimits
}
export const upstashIndexMetrics = upstashIndexProducts.flatMap(({id})=>[
  ...snapshotFields.map(([,key,unit,kind])=>[id+'_resource_'+key,unit,kind] as const),
  ...datedFields.map(([,key])=>[id+'_resource_'+key,'requests','period_total'] as const),
  ...limitFields(id).map(([,key,unit])=>[id+'_resource_'+key,unit,'limit'] as const)
])

function resourceProduct(id:string) {
  return upstashIndexProducts.find(product=>id.startsWith(product.prefix) && uuid.test(id.slice(product.prefix.length)))
}

export function isUpstashIndexResource(id:string):boolean {
  return resourceProduct(id) !== undefined
}

export async function listUpstashIndexes(product:Product,manifest:Manifest,credentials:Record<string,string>,observedAt:string,
  fetcher:typeof fetch=fetch) {
  const account = upstashAccountCredentials(manifest,credentials)
  const response = await createProviderHttp(manifest,{auth:'basic',path:product.path},account,fetcher,undefined,observedAt).get()
  if (!Array.isArray(response)) throw new ProviderError('invalid_response')
  if (response.length > 500) throw new ProviderError('response_too_large')
  const resources:CollectionResource[] = []
  const seen = new Set<string>()
  for (const entry of response) {
    const row = object(entry)
    const id = typeof row.id === 'string' ? row.id.toLowerCase() : ''
    if (!uuid.test(id) || seen.has(id) || typeof row.name !== 'string' || !row.name.trim() || row.name.length > 256) {
      throw new ProviderError('invalid_response')
    }
    seen.add(id)
    resources.push({id:product.prefix+id,name:row.name})
  }
  return {resources,observations:[],error:undefined}
}

function metricNumber(value:unknown,count:boolean) {
  if (!(value instanceof JsonNumber)) throw new ProviderError('invalid_response')
  return decimal(value,count)
}

async function readIndexStats(manifest:Manifest,credentials:Record<string,string>,id:string,observedAt:string,
  date:ReturnType<typeof previousUtcDay>,historical:boolean,fetcher:typeof fetch):Promise<CollectionPage> {
  const product = resourceProduct(id)!
  const path = product.path+'/'+id.slice(product.prefix.length)+'/stats?period='+(historical?'7d':'1h')
  const row = object(await createProviderHttp(manifest,{auth:'basic',path},credentials,fetcher,undefined,observedAt).get())
  const metrics:RawMetric[] = []
  const prefix = product.id+'_resource_'
  let partial = false
  const currentFields = historical ? [] : snapshotFields
  for (const [field,key,unit] of currentFields) {
    if (row[field] === undefined) continue
    try {
      metrics.push([prefix+key,metricNumber(row[field],unit!=='money'),unit==='money'?{currency:'USD'}:undefined])
    } catch (cause) {
      if (!(cause instanceof ProviderError)) throw cause
      partial = true
    }
  }
  for (const [field,key] of datedFields) {
    try {
      const sample = upstashDailySample(row[field],date)
      if (sample) metrics.push([prefix+key,metricNumber(sample.y,true),date])
    } catch (cause) {
      if (!(cause instanceof ProviderError)) throw cause
      partial = true
    }
  }
  return {observations:metrics.length ? observations({manifest,asOf:observedAt,resourceId:id},metrics) : [],
    ...(partial?{error:'invalid_response'}:{})}
}

async function readIndexLimits(manifest:Manifest,credentials:Record<string,string>,id:string,observedAt:string,
  fetcher:typeof fetch):Promise<CollectionPage> {
  const product = resourceProduct(id)!
  const resource = id.slice(product.prefix.length)
  const path = product.path+'/'+resource
  const data = object(await createProviderHttp(manifest,{auth:'basic',path},credentials,fetcher,undefined,observedAt).get())
  if (typeof data.id !== 'string' || data.id.toLowerCase() !== resource) throw new ProviderError('invalid_response')
  const metrics:RawMetric[] = []
  let partial = false
  for (const [field,key,,unlimitedFor] of limitFields(product.id)) {
    if (data[field] === undefined) continue
    try {
      const value = metricNumber(data[field],false)
      const unlimited = value === '-1' && (unlimitedFor === 'all' || unlimitedFor === product.id)
      if (!unlimited && !/^\d+$/.test(value)) throw new ProviderError('invalid_response')
      metrics.push([product.id+'_resource_'+key,unlimited?'0':value,{quotaLimitKind:unlimited?'unlimited':'finite'}])
    } catch (cause) {
      if (!(cause instanceof ProviderError)) throw cause
      partial = true
    }
  }
  return {observations:metrics.length ? observations({manifest,asOf:observedAt,resourceId:id},metrics) : [],
    ...(partial?{error:'invalid_response'}:{})}
}

function missingIndexReport(cause:unknown):CollectionPage {
  return cause instanceof ProviderError ? {observations:[],error:cause.code,retryAt:cause.retryAt} :
    {observations:[],error:'upstream_error'}
}

async function readIndex(manifest:Manifest,credentials:Record<string,string>,id:string,observedAt:string,
  date:ReturnType<typeof previousUtcDay>,historical:boolean,fetcher:typeof fetch):Promise<CollectionPage> {
  if (historical) return readIndexStats(manifest,credentials,id,observedAt,date,true,fetcher)
  const stats = await readIndexStats(manifest,credentials,id,observedAt,date,false,fetcher).catch(missingIndexReport)
  if (stats.error === 'rate_limited') return stats
  const limits = await readIndexLimits(manifest,credentials,id,observedAt,fetcher).catch(missingIndexReport)
  const error = limits.error === 'rate_limited' ? limits.error : stats.error ?? limits.error
  const retryAt = Math.max(stats.retryAt ?? 0,limits.retryAt ?? 0)
  const unlimited = limits.observations.filter(point=>point.quotaLimitKind==='unlimited').map(point=>point.metricId)
  return {observations:[...stats.observations,...limits.observations],error,retryAt:retryAt||undefined,
    ...(unlimited.length ? {refreshResourceMetrics:[{resourceId:id,metricIds:unlimited}]} : {})}
}

export async function collectUpstashIndexPage(manifest:Manifest,credentials:Record<string,string>,ids:readonly string[],observedAt:string,
  {date,fetcher=fetch}:{date?:string;fetcher?:typeof fetch}={}):Promise<CollectionPage> {
  if (ids.length>4 || ids.some(id=>!isUpstashIndexResource(id)) || new Set(ids).size!==ids.length) throw new ProviderError('invalid_response')
  if (!ids.length) return {observations:[]}
  const account = upstashAccountCredentials(manifest,credentials)
  return readUpstashResourceStats(ids,observedAt,date,(id,now,period,historical)=>
    readIndex(manifest,account,id,now,period,historical,fetcher))
}
