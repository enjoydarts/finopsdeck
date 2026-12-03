import {createProviderHttp, instant, JsonNumber, object, ProviderError, validateCredentials,
  type CollectionPage, type CollectionSource, type Manifest} from '../../plugin-sdk/src/index.ts'
import {observations} from './observations.ts'
import type {RawMetric} from './collectors.ts'

export const upstashProducts = [
  {id:'vector',path:'/v2/vector/index/stats',docs:'https://upstash.com/docs/api-reference/vector/get-vector-stats'},
  {id:'search',path:'/v2/search/stats',docs:'https://upstash.com/docs/api-reference/search/get-search-stats'}
] as const

const fields = [
  ['record_count','records','count','gauge'],
  ['request','requests','requests','gauge'],
  ['bandwidth','bandwidth_bytes','bytes','gauge'],
  ['storage','storage_bytes','bytes','gauge'],
  ['billing','reported_cost','money','cost'],
  ['rerank_count','reranks','requests','gauge']
] as const

export const upstashProductMetrics = upstashProducts.flatMap(({id}) => fields.map(([,key,unit,kind]) =>
  [id+'_'+key,unit,kind] as const))

export function upstashAccountCredentials(manifest:Manifest,credentials:Record<string,string>) {
  if (manifest.id !== 'upstash' || manifest.allowedOrigins.length !== 1 || manifest.allowedOrigins[0] !== 'https://api.upstash.com') {
    throw new ProviderError('invalid_manifest')
  }
  const {databaseId:_priorDatabase,...account} = credentials
  validateCredentials(manifest,account)
  return account
}

export async function collectUpstashProductStats(manifest:Manifest,credentials:Record<string,string>,observedAt:string,
  {date,fetcher=fetch,receivedAt}: {date?:string;fetcher?:typeof fetch;receivedAt?:()=>string} = {}):Promise<CollectionPage> {
  if (date !== undefined) return {observations:[]}
  const account = upstashAccountCredentials(manifest,credentials)
  const requestedAt = instant(observedAt,true)
  const reports = await Promise.allSettled(upstashProducts.map(async ({id,path}) => {
    const payload = object(await createProviderHttp(manifest,{path,auth:'basic'},account,fetcher,undefined,requestedAt).get())
    if (payload.currency !== undefined && payload.currency !== 'USD') throw new ProviderError('invalid_response')
    const metrics:RawMetric[] = []
    for (const [field,key,unit] of fields) {
      const value = payload[field]
      if (value === undefined) continue
      if (!(value instanceof JsonNumber)) throw new ProviderError('invalid_response')
      metrics.push([id+'_'+key,value,unit === 'money' ? {currency:'USD',coverage:'account'} : {coverage:'account'}])
    }
    const asOf = receivedAt ? instant(receivedAt(),true) : requestedAt
    return metrics.length ? observations({manifest,asOf,resourceId:id+'/account'},metrics) : []
  }))
  const points:CollectionPage['observations'][number][] = []
  const sources:CollectionSource[] = []
  let error:CollectionPage['error'], retryAt = 0
  for (const [index,result] of reports.entries()) {
    const id = upstashProducts[index]!.id + '_account'
    if (result.status === 'fulfilled') {
      points.push(...result.value)
      sources.push({id,status:result.value.length ? 'available' : 'no_data'})
      continue
    }
    const failure = result.reason instanceof ProviderError ? result.reason : new ProviderError('upstream_error')
    if (!error || failure.code === 'rate_limited') error = failure.code
    retryAt = Math.max(retryAt,failure.retryAt ?? 0)
    sources.push({id,status:'unavailable',error:failure.code})
  }
  return {observations:points,sources,...(error ? {error} : {}),...(retryAt ? {retryAt} : {})}
}
