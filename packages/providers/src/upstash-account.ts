import {createProviderHttp,instant,object,ProviderError,type CollectionPage,type CollectionResource,
  type CollectionSource,type Manifest,type ProviderObservation} from '../../plugin-sdk/src/index.ts'
import {adapters} from './collectors.ts'
import {collectReports} from './collection-reports.ts'
import {supplementalAdapters} from './supplemental-adapters.ts'
import {collectUpstashProductStats,upstashAccountCredentials} from './upstash-products.ts'

const databaseId = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/
export const upstashPageSize = 4
export const upstashHistoryDays = 7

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
    resourceIds.some(id => !id.startsWith('redis/') || !databaseId.test(id.slice(6)))) throw new ProviderError('invalid_response')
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

export async function readUpstashSnapshotSources(manifest:Manifest,credentials:Record<string,string>,observedAt:string,
  fetcher:typeof fetch,includeProducts:boolean) {
  const [inventory,products] = await Promise.allSettled([
    listUpstashResources(manifest,credentials,observedAt,fetcher),
    includeProducts ? collectUpstashProductStats(manifest,credentials,observedAt,{fetcher}) : {observations:[]}
  ] as const)
  if (products.status === 'rejected') throw products.reason
  const report:CollectionPage = products.value
  if (inventory.status === 'fulfilled') return {resources:inventory.value,report}
  if (!report.observations.length) throw inventory.reason
  const failure = inventory.reason instanceof ProviderError ? inventory.reason : new ProviderError('upstream_error')
  const error = failure.code === 'rate_limited' ? failure.code : report.error ?? failure.code
  const retryAt = Math.max(report.retryAt ?? 0,failure.retryAt ?? 0)
  return {resources:[],report:{...report,error,...(retryAt ? {retryAt} : {}),sources:[
    ...(report.sources ?? []),{id:'redis_inventory',status:'unavailable',error:failure.code} as const
  ]}}
}

/** SDK callers can page by the last database ID. Queue consumers persist inventory once per run. */
export async function collectUpstashAccountPage(manifest: Manifest,credentials: Record<string,string>,observedAt: string,
  fetcher: typeof fetch,cursor?:string,date?:string): Promise<CollectionPage> {
  if (cursor !== undefined && (!cursor.startsWith('redis/') || !databaseId.test(cursor.slice(6)))) throw new ProviderError('unsupported_cursor')
  const {resources:inventory,report} = await readUpstashSnapshotSources(manifest,credentials,observedAt,fetcher,
    cursor === undefined && date === undefined)
  const remaining = cursor ? inventory.filter(resource => resource.id > cursor) : inventory
  const resources = remaining.slice(0,upstashPageSize)
  const result = await collectUpstashResourcePage(manifest,credentials,resources.map(resource => resource.id),observedAt,{fetcher,date})
  const error = result.error === 'rate_limited' ? result.error : report.error ?? result.error
  const retryAt = Math.max(result.retryAt ?? 0,report.retryAt ?? 0)
  return {observations:[...report.observations,...result.observations],sources:[...(report.sources ?? []),...(result.sources ?? [])],resources,
    ...(error ? {error} : {}),...(retryAt ? {retryAt} : {}),...(remaining.length > resources.length ? {nextCursor:resources.at(-1)!.id} : {})}
}
