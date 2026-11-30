import {createProviderHttp,instant,object,ProviderError,validateCredentials,type CollectionPage,type CollectionResource,
  type CollectionSource,type Manifest,type ProviderObservation} from '../../plugin-sdk/src/index.ts'
import {observations} from './collectors.ts'
import {neonConsumptionFields} from './platform-metrics.ts'
import {neonProject} from './platform-supplemental.ts'
import {neonProjectConsumption} from './usage-adapters.ts'

export const neonPageSize = 4
const neonHistoryDays = 60
const dayMilliseconds = 86_400_000
const projectIdPattern = /^[a-z0-9-]{1,60}$/
const cursorPattern = /^[\x21-\x7e]{1,256}$/
const projectPath = '/api/v2/projects'
const consumptionPath = '/api/v2/consumption_history/v2/projects'

export function neonHistoryFloor(now: number) {
  const firstMidnight = (Math.ceil(now / dayMilliseconds) - neonHistoryDays) * dayMilliseconds
  return new Date(firstMidnight).toISOString().slice(0,10)
}

export function neonResourceManifest(manifest: Manifest): Manifest {
  return {...manifest,fields:[...manifest.fields,{id:'projectId',kind:'text',labelKey:'projectId',required:true}]}
}

export function neonAccountCredentials(manifest: Manifest, credentials: Record<string,string>) {
  if (manifest.id !== 'neon' || manifest.allowedOrigins[0] !== 'https://console.neon.tech') throw new ProviderError('invalid_manifest')
  const {projectId,...account} = credentials
  const scoped = projectId !== undefined
  validateCredentials(scoped ? neonResourceManifest(manifest) : manifest,credentials)
  return account
}

function validateOrganization(project: Record<string,unknown>, orgId: string | undefined) {
  if (project.org_id != null && project.org_id !== orgId) throw new ProviderError('invalid_response')
}

// https://neon.com/docs/reference/api/projects/list-projects (checked 2026-11-30)
export async function listNeonResources(manifest: Manifest, credentials: Record<string,string>, observedAt: string,
  fetcher: typeof fetch = fetch, cursor?: string): Promise<{resources:CollectionResource[]; nextCursor?:string}> {
  const account = neonAccountCredentials(manifest,credentials)
  const now = instant(observedAt,true)
  if (cursor !== undefined && !cursorPattern.test(cursor)) throw new ProviderError('unsupported_cursor')
  const params = new URLSearchParams({org_id:account.organizationId!,limit:String(neonPageSize)})
  if (cursor) params.set('cursor',cursor)
  const payload = object(await createProviderHttp(manifest,{auth:'bearer',path:projectPath + '?' + params},
    account,fetcher,undefined,now).get())
  if (!Array.isArray(payload.projects) || payload.projects.length > neonPageSize) throw new ProviderError('invalid_response')
  if (payload.unavailable_project_ids != null) {
    if (!Array.isArray(payload.unavailable_project_ids)) throw new ProviderError('invalid_response')
    // Neon timed out on some inventory entries. Retry without authoritatively removing prior resources.
    if (payload.unavailable_project_ids.length) throw new ProviderError('upstream_error')
  }
  const seen = new Set<string>()
  const resources = payload.projects.map(value => {
    const row = object(value)
    validateOrganization(row,account.organizationId)
    if (typeof row.id !== 'string' || !projectIdPattern.test(row.id) || seen.has(row.id) ||
      typeof row.name !== 'string' || !row.name.trim()) throw new ProviderError('invalid_response')
    seen.add(row.id)
    return {id:'project/' + row.id,name:row.name}
  })
  const next = payload.pagination == null ? null : object(payload.pagination).cursor
  // The Neon SDK terminates on an empty list even when the server returns a cursor.
  if (!resources.length || next == null || next === '') return {resources}
  if (typeof next !== 'string' || !cursorPattern.test(next) || next === cursor) throw new ProviderError('invalid_response')
  return {resources,nextCursor:next}
}

// https://neon.com/docs/reference/api/consumption/get-consumption-history-per-project-v2 (checked 2026-11-30)
async function readConsumption(manifest: Manifest, credentials: Record<string,string>, resourceIds: readonly string[],
  asOf: string, observedAt: string, fetcher: typeof fetch): Promise<ProviderObservation[]> {
  const params = new URLSearchParams({
    granularity:'daily',org_id:credentials.organizationId!,project_ids:resourceIds.map(id => id.slice(8)).join(','),
    metrics:neonConsumptionFields.map(([field]) => field).join(',')
  })
  const payload = object(await createProviderHttp(manifest,{
    auth:'bearer',path:consumptionPath + '?' + params,window:'previous_utc_day_from_to'
  },credentials,fetcher,undefined,asOf).get())
  if (!Array.isArray(payload.projects) || payload.projects.length > resourceIds.length) throw new ProviderError('invalid_response')
  const expected = new Set(resourceIds)
  const points: ProviderObservation[] = []
  for (const raw of payload.projects) {
    const row = object(raw)
    if (typeof row.project_id !== 'string') throw new ProviderError('invalid_response')
    const resourceId = 'project/' + row.project_id
    if (!expected.delete(resourceId)) throw new ProviderError('invalid_response')
    const ctx = {manifest,resourceId,asOf}
    const values = neonProjectConsumption(row,ctx,true)
    if (values.length) points.push(...observations(ctx,values).map(point => ({...point,observedAt})))
  }
  return points
}

// https://neon.com/docs/reference/api/projects/get-project (checked 2026-11-30)
async function readProject(manifest: Manifest, credentials: Record<string,string>, resourceId: string,
  asOf: string, fetcher: typeof fetch): Promise<ProviderObservation[]> {
  const endpoint = {auth:'bearer',path:projectPath + '/' + resourceId.slice(8)} as const
  const payload = object(await createProviderHttp(manifest,endpoint,credentials,fetcher,undefined,asOf).get())
  validateOrganization(object(payload.project),credentials.organizationId)
  const ctx = {manifest,resourceId,asOf}
  const values = neonProject(payload,ctx)
  return values.length ? observations(ctx,values) : []
}

/** Read the authorized organization projects in the supplied partition. Daily history uses just the bulk endpoint. */
export async function collectNeonResourcePage(manifest: Manifest, credentials: Record<string,string>, resourceIds: readonly string[],
  observedAt: string, options: {date?:string; fetcher?:typeof fetch} = {}): Promise<CollectionPage> {
  const account = neonAccountCredentials(manifest,credentials)
  const now = instant(observedAt,true)
  if (resourceIds.length > neonPageSize || new Set(resourceIds).size !== resourceIds.length ||
    resourceIds.some(id => !id.startsWith('project/') || !projectIdPattern.test(id.slice(8)))) throw new ProviderError('invalid_response')
  if (!resourceIds.length) return {observations:[]}
  const {date,fetcher = fetch} = options
  let asOf = now
  if (date !== undefined) {
    const start = instant(date + 'T00:00:00Z',true)
    asOf = new Date(Date.parse(start) + dayMilliseconds).toISOString()
    if (asOf > now) throw new ProviderError('invalid_timestamp')
    if (date < neonHistoryFloor(Date.parse(now))) return {observations:[]}
  }

  // Four project-detail reads and one bulk consumption read fit the runtime's simultaneous connection limits.
  const requests: readonly [string,Promise<ProviderObservation[]>][] = [
    ['consumption',readConsumption(manifest,account,resourceIds,asOf,now,fetcher)],
    ...(date === undefined ? resourceIds.map(id => [id,readProject(manifest,account,id,now,fetcher)] as [string,Promise<ProviderObservation[]>]) : [])
  ]
  const points: ProviderObservation[] = []
  const sources: CollectionSource[] = []
  let retryAt = 0
  const results = await Promise.allSettled(requests.map(([,request]) => request))
  for (const [i,result] of results.entries()) {
    const id = requests[i]![0]
    if (result.status === 'fulfilled') {
      points.push(...result.value)
      sources.push({id,status:result.value.length ? 'available' : 'no_data'})
    } else {
      const error = result.reason instanceof ProviderError ? result.reason.code : 'upstream_error'
      if (result.reason instanceof ProviderError && result.reason.retryAt) retryAt = Math.max(retryAt,result.reason.retryAt)
      sources.push({id,status:'unavailable',error})
    }
  }
  const error = sources.find(source => source.error)?.error
  return {observations:points,sources,...(error ? {error} : {}),...(retryAt ? {retryAt} : {})}
}

export async function collectNeonAccountPage(manifest: Manifest, credentials: Record<string,string>, observedAt: string,
  fetcher: typeof fetch, cursor?: string, date?: string): Promise<CollectionPage> {
  const inventory = await listNeonResources(manifest,credentials,observedAt,fetcher,cursor)
  const page = await collectNeonResourcePage(manifest,credentials,inventory.resources.map(({id}) => id),observedAt,{date,fetcher})
  return {...page,...inventory,sources:[{id:'inventory',status:inventory.resources.length ? 'available' : 'no_data'},...(page.sources ?? [])]}
}
