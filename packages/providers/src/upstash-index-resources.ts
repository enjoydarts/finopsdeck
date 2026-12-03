import {createProviderHttp,decimal,JsonNumber,object,previousUtcDay,ProviderError,
  type CollectionPage,type CollectionResource,type Manifest} from '../../plugin-sdk/src/index.ts'
import {observations} from './observations.ts'
import {readUpstashResourceStats,upstashAccountCredentials,upstashDailySample} from './upstash-products.ts'
import type {RawMetric} from './collectors.ts'

export const upstashIndexProducts = [
  {id:'vector',prefix:'vector/index/',path:'/v2/vector/index',
    statsDocs:'https://upstash.com/docs/api-reference/vector/get-index-stats'},
  {id:'search',prefix:'search/database/',path:'/v2/search',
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
export const upstashIndexMetrics = upstashIndexProducts.flatMap(({id})=>[
  ...snapshotFields.map(([,key,unit,kind])=>[id+'_resource_'+key,unit,kind] as const),
  ...datedFields.map(([,key])=>[id+'_resource_'+key,'requests','period_total'] as const)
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

async function readIndex(manifest:Manifest,credentials:Record<string,string>,id:string,observedAt:string,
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

export async function collectUpstashIndexPage(manifest:Manifest,credentials:Record<string,string>,ids:readonly string[],observedAt:string,
  {date,fetcher=fetch}:{date?:string;fetcher?:typeof fetch}={}):Promise<CollectionPage> {
  if (ids.length>4 || ids.some(id=>!isUpstashIndexResource(id)) || new Set(ids).size!==ids.length) throw new ProviderError('invalid_response')
  if (!ids.length) return {observations:[]}
  const account = upstashAccountCredentials(manifest,credentials)
  return readUpstashResourceStats(ids,observedAt,date,(id,now,period,historical)=>
    readIndex(manifest,account,id,now,period,historical,fetcher))
}
