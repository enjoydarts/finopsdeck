import {createProviderHttp,instant,object,ProviderError,validateCredentials,type CollectionPage,type CollectionResource,
  type CollectionSource,type Manifest,type ProviderObservation} from '../../plugin-sdk/src/index.ts'
import {adapters} from './collectors.ts'
import {collectReports} from './collection-reports.ts'
import {supplementalAdapters} from './supplemental-adapters.ts'

export const qdrantPageSize = 4
type Options = {date?:string;fetcher?:typeof fetch}
const uuid = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i
const cursorPattern = /^[\x21-\x7e]{1,1024}$/

function collectionError(sources: readonly Pick<CollectionPage,'error'>[]) {
  return sources.find(source => source.error === 'rate_limited')?.error ??
    sources.find(source => source.error === 'timeout' || source.error === 'upstream_error')?.error ??
    sources.find(source => source.error)?.error
}

function accountCredentials(manifest: Manifest, credentials: Record<string,string>) {
  if (manifest.id !== 'qdrant' || manifest.allowedOrigins[0] !== 'https://api.cloud.qdrant.io') throw new ProviderError('invalid_manifest')
  const {clusterId: _legacyCluster,...account} = credentials
  validateCredentials(manifest,account)
  return account
}

export function qdrantResourceManifest(manifest: Manifest): Manifest {
  return {...manifest,fields:[...manifest.fields,{id:'clusterId',kind:'text',labelKey:'clusterId',required:true}]}
}

// ListClustersRequest and ListClustersResponse in qdrant/cloud/cluster/v1/cluster.proto.
export async function listQdrantResources(manifest: Manifest,credentials: Record<string,string>,observedAt: string,
  fetcher: typeof fetch = fetch,cursor?:string): Promise<{resources:CollectionResource[];nextCursor?:string}> {
  const account = accountCredentials(manifest,credentials)
  const params = new URLSearchParams({page_size:String(qdrantPageSize)})
  if (cursor !== undefined) {
    if (!cursorPattern.test(cursor)) throw new ProviderError('unsupported_cursor')
    params.set('page_token',cursor)
  }
  const path = '/api/cluster/v1/accounts/{accountUuid}/clusters?' + params
  const payload = object(await createProviderHttp(manifest,{path,auth:'qdrant'},account,fetcher,undefined,instant(observedAt,true)).get())
  // Protobuf JSON may omit a repeated field when the list is empty.
  const items = payload.items === undefined ? [] : payload.items
  if (!Array.isArray(items) || items.length > qdrantPageSize) throw new ProviderError('invalid_response')
  const seen = new Set<string>()
  const resources = items.map(item => {
    const row = object(item)
    const accountId = row.accountId ?? row.account_id
    if (typeof row.id !== 'string' || !uuid.test(row.id) || typeof accountId !== 'string' ||
      accountId.toLowerCase() !== account.accountUuid!.toLowerCase() || typeof row.name !== 'string' || !row.name.trim()) throw new ProviderError('invalid_response')
    const id = 'cluster/' + row.id.toLowerCase()
    if (seen.has(id)) throw new ProviderError('invalid_response')
    seen.add(id)
    return {id,name:row.name}
  })
  const next = payload.nextPageToken ?? payload.next_page_token
  if (next === undefined) return {resources}
  if (typeof next !== 'string' || !cursorPattern.test(next) || next === cursor || !resources.length) throw new ProviderError('invalid_response')
  return {resources,nextCursor:next}
}

export async function collectQdrantResourcePage(manifest: Manifest,credentials: Record<string,string>,ids: readonly string[],
  observedAt: string,options: Options = {}): Promise<CollectionPage> {
  const account = accountCredentials(manifest,credentials)
  const asOf = instant(observedAt,true)
  if (ids.length > qdrantPageSize || new Set(ids).size !== ids.length ||
      ids.some(id => !id.startsWith('cluster/') || !uuid.test(id.slice(8)) || id !== id.toLowerCase())) throw new ProviderError('invalid_response')
  if (options.date !== undefined) return {observations:[]}
  const scoped = qdrantResourceManifest(manifest)
  const routes = [adapters.get('qdrant')!,...supplementalAdapters.get('qdrant')!.filter(adapter => adapter.path.includes('{clusterId}'))]
  const sources: CollectionSource[] = []
  const observations: ProviderObservation[] = []
  let retryAt = 0
  for (let i = 0; i < ids.length; i += 2) {
    const batch = ids.slice(i,i+2)
    const results = await Promise.allSettled(batch.map(id => collectReports(scoped,{...account,clusterId:id.slice(8)},
      routes.map(adapter => ({adapter,asOf,resourceId:id})),options.fetcher ?? fetch)))
    for (const [index,result] of results.entries()) {
      const id = batch[index]!
      if (result.status === 'rejected') {
        const cause = result.reason
        if (cause instanceof ProviderError && cause.retryAt) retryAt = Math.max(retryAt,cause.retryAt)
        sources.push({id,status:'unavailable',error:cause instanceof ProviderError ? cause.code : 'upstream_error'})
        continue
      }
      const page = result.value
      if (page.retryAt) retryAt = Math.max(retryAt,page.retryAt)
      observations.push(...page.observations)
      sources.push({id,status:page.observations.length ? 'available' : 'no_data',...(page.error ? {error:page.error} : {})})
    }
  }
  const error = collectionError(sources)
  return {observations,sources,...(error ? {error} : {}),...(retryAt ? {retryAt} : {})}
}

export async function collectQdrantAccountReports(manifest: Manifest,credentials: Record<string,string>,observedAt: string,
  options: Options = {}): Promise<CollectionPage> {
  const account = accountCredentials(manifest,credentials)
  const now = instant(observedAt,true)
  const id = 'account/' + account.accountUuid!.toLowerCase()
  let asOf = now
  const reports = supplementalAdapters.get('qdrant')!.filter(adapter => !adapter.path.includes('{clusterId}'))
  let routes = reports.filter(adapter => adapter.snapshot !== false)
  if (options.date !== undefined) {
    const start = instant(options.date + 'T00:00:00Z',true)
    asOf = new Date(Date.parse(start) + 86_400_000).toISOString()
    if (asOf > now) throw new ProviderError('invalid_timestamp')
    if (asOf.slice(8,10) !== '01') return {observations:[]}
    routes = reports.filter(adapter => adapter.history === 'month')
  }
  try {
    const page = await collectReports(manifest,account,routes.map(adapter => ({adapter,asOf,resourceId:id})),options.fetcher ?? fetch)
    return {...page,observations:page.observations.map(point => ({...point,observedAt:now})),
      sources:[{id,status:page.observations.length ? 'available' : 'no_data',...(page.error ? {error:page.error} : {})}]}
  } catch (cause) {
    const error = cause instanceof ProviderError ? cause.code : 'upstream_error'
    const retryAt = cause instanceof ProviderError ? cause.retryAt : undefined
    return {observations:[],sources:[{id,status:'unavailable',error}],error,...(retryAt ? {retryAt} : {})}
  }
}

export async function collectQdrantAccountPage(manifest: Manifest,credentials: Record<string,string>,observedAt: string,
  fetcher: typeof fetch,cursor?:string): Promise<CollectionPage> {
  const inventory = await listQdrantResources(manifest,credentials,observedAt,fetcher,cursor)
  const clusters = await collectQdrantResourcePage(manifest,credentials,inventory.resources.map(row => row.id),observedAt,{fetcher})
  if (cursor !== undefined) return {...clusters,...inventory}
  const account = await collectQdrantAccountReports(manifest,credentials,observedAt,{fetcher})
  const error = collectionError([clusters,account])
  const retryAt = Math.max(clusters.retryAt ?? 0,account.retryAt ?? 0)
  return {...inventory,observations:[...clusters.observations,...account.observations],sources:[...(clusters.sources ?? []),...(account.sources ?? [])],
    ...(error ? {error} : {}),...(retryAt ? {retryAt} : {})}
}
