import {createProviderHttp,instant,object,ProviderError,type CollectionPage,type CollectionResource,
  type CollectionSource,type Manifest,type ProviderObservation} from '../../plugin-sdk/src/index.ts'
import {adapters} from './collectors.ts'
import {collectReports} from './collection-reports.ts'
import {supplementalAdapters} from './supplemental-adapters.ts'
import {collectUpstashProductStats,upstashAccountCredentials} from './upstash-products.ts'
import {collectQstashUserPage,isQstashResourceId,listQstashUsers,qstashPrefix} from './upstash-qstash.ts'
import {collectUpstashIndexPage,isUpstashIndexResource,listUpstashIndexes,upstashIndexProducts} from './upstash-index-resources.ts'

const databaseId = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/
export const upstashPageSize = 4
export const upstashHistoryDays = 7
export const upstashResourcePrefixes = ['redis/',qstashPrefix,...upstashIndexProducts.map(product=>product.prefix)] as const

function isRedisResourceId(id:string) {
  return id.startsWith('redis/') && databaseId.test(id.slice(6))
}

function validUpstashResource(id:string) {
  return isRedisResourceId(id) || isQstashResourceId(id) || isUpstashIndexResource(id)
}

function combinePages(first:CollectionPage,second:CollectionPage):CollectionPage {
  const error = second.error === 'rate_limited' ? second.error : first.error ?? second.error
  const retryAt = Math.max(first.retryAt ?? 0,second.retryAt ?? 0)
  const refreshResourceMetrics = [...(first.refreshResourceMetrics ?? []),...(second.refreshResourceMetrics ?? [])]
  return {
    observations:[...first.observations,...second.observations],sources:[...(first.sources ?? []),...(second.sources ?? [])],
    ...(error ? {error} : {}),...(retryAt ? {retryAt} : {}),...(refreshResourceMetrics.length ? {refreshResourceMetrics} : {})
  }
}

export function upstashResourceManifest(manifest: Manifest): Manifest {
  return {...manifest,fields:[...manifest.fields,{id:'databaseId',kind:'text',labelKey:'databaseId',required:true}]}
}

export async function listUpstashResources(manifest: Manifest,credentials: Record<string,string>,observedAt: string,
  fetcher: typeof fetch = fetch): Promise<CollectionResource[]> {
  const account = upstashAccountCredentials(manifest,credentials)
  const now = instant(observedAt,true)
  const response = await createProviderHttp(manifest,{auth:'basic',path:'/v2/redis/databases'},account,fetcher,undefined,now).get()
  if (!Array.isArray(response)) throw new ProviderError('invalid_response')
  const seen = new Set<string>()
  const resources = response.map(value => {
    const row = object(value)
    if (typeof row.database_id !== 'string' || !databaseId.test(row.database_id) || seen.has(row.database_id) ||
      typeof row.database_name !== 'string' || !row.database_name.trim()) throw new ProviderError('invalid_response')
    seen.add(row.database_id)
    return {id:'redis/' + row.database_id,name:row.database_name}
  })
  return resources.sort((a,b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
}

export async function collectUpstashResourcePage(manifest: Manifest,credentials: Record<string,string>,resourceIds: readonly string[],
  observedAt: string,options: {date?:string; fetcher?:typeof fetch} = {}): Promise<CollectionPage> {
  const account = upstashAccountCredentials(manifest,credentials)
  const now = instant(observedAt,true)
  const scoped = upstashResourceManifest(manifest)
  if (resourceIds.length > upstashPageSize || new Set(resourceIds).size !== resourceIds.length ||
    resourceIds.some(id => !isRedisResourceId(id))) throw new ProviderError('invalid_response')
  let asOf = now
  const reports = supplementalAdapters.get('upstash')!
  let routes = [adapters.get('upstash')!,...reports.filter(route => route.snapshot !== false)]
  if (options.date !== undefined) {
    const start = instant(options.date + 'T00:00:00Z',true)
    asOf = new Date(Date.parse(start) + 86_400_000).toISOString()
    if (asOf > now) throw new ProviderError('invalid_timestamp')
    if (options.date < new Date(Date.parse(now) - upstashHistoryDays * 86_400_000).toISOString().slice(0,10)) return {observations:[]}
    routes = reports.filter(route => route.history === 'day')
  }
  const observations: ProviderObservation[] = []
  const sources: CollectionSource[] = []
  let retryAt = 0
  // At most two snapshot reads per database and four open connections per Worker.
  for (let offset = 0; offset < resourceIds.length; offset += 2) {
    const ids = resourceIds.slice(offset,offset + 2)
    const results = await Promise.allSettled(ids.map(resourceId =>
      collectReports(scoped,{...account,databaseId:resourceId.slice(6)},routes.map(adapter => ({adapter,asOf,resourceId})),options.fetcher ?? fetch)))
    for (const [index,result] of results.entries()) {
      const id = ids[index]!
      if (result.status === 'rejected') {
        const error = result.reason instanceof ProviderError ? result.reason.code : 'upstream_error'
        if (result.reason instanceof ProviderError && result.reason.retryAt) retryAt = Math.max(retryAt,result.reason.retryAt)
        sources.push({id,status:'unavailable',error})
        continue
      }
      const page = result.value
      if (page.retryAt) retryAt = Math.max(retryAt,page.retryAt)
      observations.push(...page.observations.map(point => ({...point,observedAt:now})))
      sources.push({id,status:page.observations.length ? 'available' : 'no_data',...(page.error ? {error:page.error} : {})})
    }
  }
  const error = sources.find(source => source.error)?.error
  return {observations,sources,...(error ? {error} : {}),...(retryAt ? {retryAt} : {})}
}

export async function listUpstashAccountResources(manifest:Manifest,credentials:Record<string,string>,observedAt:string,fetcher:typeof fetch=fetch) {
  const results = await Promise.allSettled([
    listUpstashResources(manifest,credentials,observedAt,fetcher).then(resources=>({resources,observations:[],error:undefined})),
    listQstashUsers(manifest,credentials,observedAt,fetcher),
    ...upstashIndexProducts.map(product=>listUpstashIndexes(product,manifest,credentials,observedAt,fetcher))
  ])
  const resources:CollectionResource[] = []
  const observations:ProviderObservation[] = []
  const completedResourcePrefixes:string[] = []
  const sources:CollectionSource[] = []
  let error:CollectionPage['error']
  let retryAt = 0
  for (const [index,result] of results.entries()) {
    const prefix = upstashResourcePrefixes[index]!
    const id = prefix.split('/')[0] + '_inventory'
    if (result.status === 'fulfilled') {
      resources.push(...result.value.resources)
      observations.push(...result.value.observations)
      completedResourcePrefixes.push(prefix)
      error ??= result.value.error
      sources.push({id,status:result.value.resources.length ? 'available' : 'no_data',
        ...(result.value.error ? {error:result.value.error} : {})})
    } else {
      const failure = result.reason instanceof ProviderError ? result.reason : new ProviderError('upstream_error')
      if (failure.code === 'rate_limited' || !error) error = failure.code
      retryAt = Math.max(retryAt,failure.retryAt ?? 0)
      sources.push({id,status:'unavailable',error:failure.code})
    }
  }
  resources.sort((a,b)=>a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  return {resources,observations,completedResourcePrefixes,sources,error,retryAt:retryAt || undefined}
}

export async function collectUpstashAccountResourcePage(manifest:Manifest,credentials:Record<string,string>,ids:readonly string[],observedAt:string,
  options:{date?:string;fetcher?:typeof fetch}={}):Promise<CollectionPage> {
  if (ids.length > upstashPageSize || ids.some(id=>!validUpstashResource(id)) ||
    new Set(ids).size !== ids.length) throw new ProviderError('invalid_response')
  const [redis,qstash,indexes] = await Promise.all([
    collectUpstashResourcePage(manifest,credentials,ids.filter(isRedisResourceId),observedAt,options),
    collectQstashUserPage(manifest,credentials,ids.filter(isQstashResourceId),observedAt,options),
    collectUpstashIndexPage(manifest,credentials,ids.filter(isUpstashIndexResource),observedAt,options)
  ])
  return combinePages(combinePages(redis,qstash),indexes)
}

export async function readUpstashSnapshotSources(manifest:Manifest,credentials:Record<string,string>,observedAt:string,
  fetcher:typeof fetch,includeProducts:boolean) {
  const [inventory,products] = await Promise.all([
    listUpstashAccountResources(manifest,credentials,observedAt,fetcher),
    includeProducts ? collectUpstashProductStats(manifest,credentials,observedAt,{fetcher}) : {observations:[]}
  ])
  const report = combinePages(products,{...inventory,observations:includeProducts ? inventory.observations : []})
  return {resources:inventory.resources,report}
}

/** SDK callers can page by the last database ID. Queue consumers persist inventory once per run. */
export async function collectUpstashAccountPage(manifest: Manifest,credentials: Record<string,string>,observedAt: string,
  fetcher: typeof fetch,cursor?:string,date?:string): Promise<CollectionPage> {
  if (cursor !== undefined && !validUpstashResource(cursor)) throw new ProviderError('unsupported_cursor')
  const {resources:inventory,report} = await readUpstashSnapshotSources(manifest,credentials,observedAt,fetcher,
    cursor === undefined && date === undefined)
  const remaining = cursor ? inventory.filter(resource => resource.id > cursor) : inventory
  const resources = remaining.slice(0,upstashPageSize)
  const result = await collectUpstashAccountResourcePage(manifest,credentials,resources.map(resource => resource.id),observedAt,{fetcher,date})
  return {...combinePages(report,result),resources,
    ...(remaining.length > resources.length ? {nextCursor:resources.at(-1)!.id} : {})}
}
