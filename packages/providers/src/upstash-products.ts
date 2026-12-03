import {createProviderHttp, instant, JsonNumber, object, previousUtcDay, ProviderError, validateCredentials,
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

export function upstashDailySample(raw:unknown,period:ReturnType<typeof previousUtcDay>) {
  if (raw === undefined) return
  if (!Array.isArray(raw) || raw.length > 31) throw new ProviderError('invalid_response')
  let sample:Record<string,unknown>|undefined
  for (const entry of raw) {
    const item = object(entry)
    if (typeof item.x !== 'string') throw new ProviderError('invalid_response')
    const timestamp = instant(item.x.replace(/^(\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d(?:\.\d{1,9})?) \+0000 UTC$/,'$1T$2Z'),true)
    if (timestamp < period.periodStart || timestamp >= period.periodEnd) continue
    if (sample) throw new ProviderError('invalid_response')
    sample = item
  }
  return sample
}

export async function readUpstashResourceStats(ids:readonly string[],observedAt:string,date:string|undefined,
  read:(id:string,now:string,period:ReturnType<typeof previousUtcDay>,historical:boolean)=>Promise<CollectionPage>):Promise<CollectionPage> {
  if (!ids.length) return {observations:[]}
  const now = instant(observedAt,true)
  const historical = date !== undefined
  const end = historical ? new Date(Date.parse(instant(date+'T00:00:00Z',true))+86_400_000).toISOString() : now
  if (end > now) throw new ProviderError('invalid_timestamp')
  if (historical && Date.parse(end) <= Date.parse(now)-7*86_400_000) return {observations:[]}
  const period = previousUtcDay(end)
  const points:CollectionPage['observations'][number][] = []
  const sources:CollectionSource[] = []
  const refreshResourceMetrics:NonNullable<CollectionPage['refreshResourceMetrics']>[number][] = []
  let error:CollectionPage['error']
  let retryAt = 0
  for (let offset=0;offset<ids.length;offset+=2) {
    const group = ids.slice(offset,offset+2)
    const reports = await Promise.allSettled(group.map(id=>read(id,now,period,historical)))
    for (const [index,result] of reports.entries()) {
      const id = group[index]!
      if (result.status === 'fulfilled') {
        points.push(...result.value.observations)
        refreshResourceMetrics.push(...(result.value.refreshResourceMetrics ?? []))
        sources.push({id,status:result.value.observations.length ? 'available' : result.value.error ? 'unavailable' : 'no_data',
          ...(result.value.error ? {error:result.value.error} : {})})
        if (result.value.error === 'rate_limited' || !error) error = result.value.error
        retryAt = Math.max(retryAt,result.value.retryAt ?? 0)
      } else {
        const failure = result.reason instanceof ProviderError ? result.reason : new ProviderError('upstream_error')
        sources.push({id,status:'unavailable',error:failure.code})
        if (failure.code === 'rate_limited' || !error) error = failure.code
        retryAt = Math.max(retryAt,failure.retryAt ?? 0)
      }
    }
  }
  return {observations:points,sources,...(error ? {error} : {}),...(retryAt ? {retryAt} : {}),
    ...(refreshResourceMetrics.length ? {refreshResourceMetrics} : {})}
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
