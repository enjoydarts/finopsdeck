import { createProviderHttp, decimal, instant, object, ProviderError, validateCredentials,
  type CollectionPage, type CollectionResource, type CollectionSource, type Manifest, type ProviderObservation } from '../../plugin-sdk/src/index.ts'
import {collectSentryPage} from '../sentry/stats.ts'
export {listSentryResources,collectSentryResourcePage,collectSentryAccountReports} from '../sentry/stats.ts'
import { adapters } from './collectors.ts'
import { collectReports } from './collection-reports.ts'
import { supplementalAdapters } from './supplemental-adapters.ts'

const definitions = {
  sentry: {origin:'https://sentry.io', field:'projectId', prefix:'project/', id:/^[1-9]\d{0,19}$/, size:2},
  hetzner: {origin:'https://api.hetzner.cloud', field:'serverId', prefix:'server/', id:/^[1-9]\d{0,18}$/, size:8}
} as const
type ProviderId = keyof typeof definitions
type Credentials = Record<string,string>
type Options = {date?:string;fetcher?:typeof fetch}
type Inventory = {resources:CollectionResource[];nextCursor?:string}
export const sentryPageSize = definitions.sentry.size
export const hetznerPageSize = definitions.hetzner.size

function credentialsFor(id: ProviderId, manifest: Manifest, credentials: Credentials) {
  if (manifest.id !== id || manifest.allowedOrigins[0] !== definitions[id].origin) throw new ProviderError('invalid_manifest')
  validateCredentials(manifest, credentials)
  const {[definitions[id].field]: _previousResource, ...account} = credentials
  return account
}

function inventoryRows(id: ProviderId, value: unknown): CollectionResource[] {
  const spec = definitions[id]
  if (!Array.isArray(value) || value.length > spec.size) throw new ProviderError('invalid_response')
  const seen = new Set<string>()
  return value.map(entry => {
    const row = object(entry)
    const rawId = id === 'hetzner' ? decimal(row.id,true) : row.id
    if (typeof rawId !== 'string' || !spec.id.test(rawId) || seen.has(rawId) ||
      typeof row.name !== 'string' || !row.name.trim() || row.name.length > 256) throw new ProviderError('invalid_response')
    seen.add(rawId)
    return {id:spec.prefix + rawId,name:row.name}
  })
}

export async function listHetznerResources(manifest: Manifest, credentials: Credentials, observedAt: string,
  fetcher: typeof fetch = fetch, cursor?: string): Promise<Inventory> {
  const account = credentialsFor('hetzner',manifest,credentials)
  if (cursor !== undefined && !/^[1-9]\d{0,8}$/.test(cursor)) throw new ProviderError('unsupported_cursor')
  const page = Number(cursor ?? '1')
  const path = '/v1/servers?per_page=' + hetznerPageSize + '&sort=id:asc&page=' + page
  const response = object(await createProviderHttp(manifest,{path,auth:'bearer'},account,fetcher,undefined,instant(observedAt,true)).get())
  const pagination = object(object(response.meta).pagination)
  const resources = inventoryRows('hetzner',response.servers)
  if (decimal(pagination.page,true) !== String(page)) throw new ProviderError('invalid_response')
  if (pagination.next_page === null) return {resources}
  const nextCursor = decimal(pagination.next_page,true)
  if (nextCursor !== String(page + 1) || !resources.length) throw new ProviderError('invalid_response')
  return {resources,nextCursor}
}

async function collectResourcePage(id: ProviderId, manifest: Manifest, credentials: Credentials,
  resourceIds: readonly string[], observedAt: string, options: Options): Promise<CollectionPage> {
  const spec = definitions[id]
  const account = credentialsFor(id,manifest,credentials)
  if (resourceIds.length > spec.size || new Set(resourceIds).size !== resourceIds.length ||
    resourceIds.some(key => !key.startsWith(spec.prefix) || !spec.id.test(key.slice(spec.prefix.length)))) throw new ProviderError('invalid_response')
  const now = instant(observedAt,true)
  const history = options.date !== undefined
  const asOf = history ? new Date(Date.parse(instant(options.date + 'T00:00:00Z',true)) + 86_400_000).toISOString() : now
  if (asOf > now) throw new ProviderError('invalid_timestamp')
  const routes = [adapters.get(id)!, ...(supplementalAdapters.get(id) ?? [])]
    .filter(adapter => history ? adapter.history === 'day' : adapter.snapshot !== false)
  const observations: ProviderObservation[] = []
  const sources: CollectionSource[] = []
  for (const resourceId of resourceIds) {
    try {
      const scoped = {...account,[spec.field]:resourceId.slice(spec.prefix.length)}
      const page = await collectReports(manifest,scoped,routes.map(adapter => ({adapter,asOf,resourceId})),options.fetcher ?? fetch)
      observations.push(...page.observations.map(point => ({...point,observedAt:now})))
      sources.push({id:resourceId,status:page.observations.length ? 'available' : 'no_data',...(page.error ? {error:page.error} : {})})
    } catch (error) {
      sources.push({id:resourceId,status:'unavailable',error:error instanceof ProviderError ? error.code : 'upstream_error'})
    }
  }
  const error = sources.find(source => source.error)?.error
  return {observations,sources,...(error ? {error} : {})}
}

export function collectHetznerResourcePage(manifest: Manifest, credentials: Credentials, ids: readonly string[], now: string, options: Options = {}) {
  return collectResourcePage('hetzner',manifest,credentials,ids,now,options)
}

export function usesProjectInventory(id: string, credentials: Credentials): id is ProviderId {
  return (id === 'sentry' || id === 'hetzner') && !Object.hasOwn(credentials,definitions[id].field)
}

export async function collectProjectInventoryPage(id: ProviderId, manifest: Manifest, credentials: Credentials,
  now: string, fetcher: typeof fetch, cursor?: string, date?: string, receivedAt?:()=>string): Promise<CollectionPage> {
  if(id==='sentry') return collectSentryPage(manifest,credentials,now,fetcher,cursor,date,receivedAt)
  const inventory = await listHetznerResources(manifest,credentials,now,fetcher,cursor)
  const result = await collectResourcePage(id,manifest,credentials,inventory.resources.map(row => row.id),now,{date,fetcher})
  return {...result,...inventory}
}
