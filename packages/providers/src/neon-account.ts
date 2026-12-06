import {createProviderHttp,fetchNeonComputePage,instant,JsonNumber,object,ProviderError,validateCredentials,type CollectionPage,type CollectionResource,
  type CollectionSource,type Manifest,type NeonFreeComputePlan,type NeonFreeComputeProject,type NeonFreeStorageProject,type ProviderObservation,type ResourceMetricRefresh} from '../../plugin-sdk/src/index.ts'
import {observations} from './collectors.ts'
import {neonConsumptionFields} from './platform-metrics.ts'
import {neonDeprecatedStorageMetrics,neonProject} from './platform-supplemental.ts'
import {neonAiGatewayDegraded,neonProjectConsumption} from './usage-adapters.ts'
import {readNeonFreeProjectStorage} from './neon-free-storage.ts'

export const neonPageSize = 4
export const neonSnapshotBatchSize = 3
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
  fetcher: typeof fetch = fetch, cursor?: string, limit = neonPageSize, trackOrganization = false): Promise<{resources:CollectionResource[]; nextCursor?:string;neonMatchedProjects?:number}> {
  const account = neonAccountCredentials(manifest,credentials)
  const now = instant(observedAt,true)
  if (cursor !== undefined && !cursorPattern.test(cursor)) throw new ProviderError('unsupported_cursor')
  if (!Number.isInteger(limit) || limit < 1 || limit > neonPageSize) throw new ProviderError('invalid_response')
  const params = new URLSearchParams({org_id:account.organizationId!,limit:String(limit)})
  if (cursor) params.set('cursor',cursor)
  const payload = object(await createProviderHttp(manifest,{auth:'bearer',path:projectPath + '?' + params},
    account,fetcher,undefined,now).get())
  const {neonMatchedProjects,...inventory} = neonInventoryPage(payload,account.organizationId!,limit,cursor)
  return trackOrganization ? {...inventory,neonMatchedProjects} : inventory
}

export function neonInventoryPage(payload:Record<string,unknown>,orgId:string,limit:number,cursor?:string) {
  if (!Array.isArray(payload.projects) || payload.projects.length > limit) throw new ProviderError('invalid_response')
  if (payload.unavailable_project_ids != null) {
    if (!Array.isArray(payload.unavailable_project_ids)) throw new ProviderError('invalid_response')
    // Neon timed out on some inventory entries. Retry without authoritatively removing prior resources.
    if (payload.unavailable_project_ids.length) throw new ProviderError('upstream_error')
  }
  const seen = new Set<string>()
  let matchedProjects = 0
  const resources = payload.projects.map(value => {
    const row = object(value)
    validateOrganization(row,orgId)
    if (typeof row.owner_id === 'string' && row.owner_id.startsWith('org-') && row.owner_id !== orgId) {
      throw new ProviderError('invalid_response')
    }
    if (typeof row.id !== 'string' || !projectIdPattern.test(row.id) || seen.has(row.id) ||
      typeof row.name !== 'string' || !row.name.trim()) throw new ProviderError('invalid_response')
    seen.add(row.id)
    if (row.org_id === orgId || row.owner_id === orgId) matchedProjects++
    return {id:'project/' + row.id,name:row.name}
  })
  const next = payload.pagination == null ? null : object(payload.pagination).cursor
  // The Neon SDK terminates on an empty list even when the server returns a cursor.
  if (!resources.length || next == null || next === '') return {resources,neonMatchedProjects:matchedProjects}
  if (typeof next !== 'string' || !cursorPattern.test(next) || next === cursor) throw new ProviderError('invalid_response')
  return {resources,nextCursor:next,neonMatchedProjects:matchedProjects}
}

type NeonRead = {
  points:ProviderObservation[];subscription?:unknown;failure?:ProviderError;refresh?:ResourceMetricRefresh;coveredDay?:boolean
  freeCompute?:NeonFreeComputeProject['reading']
  freeStorage?:boolean
}

// https://neon.com/docs/reference/api/consumption/get-consumption-history-per-project-v2 (checked 2026-12-06)
async function readConsumption(manifest: Manifest, credentials: Record<string,string>, resourceIds: readonly string[],
  asOf: string, observedAt: string, fetcher: typeof fetch, maxPages: number): Promise<NeonRead> {
  const params = new URLSearchParams({
    granularity:'daily',org_id:credentials.organizationId!,project_ids:resourceIds.map(id => id.slice(8)).join(','),
    metrics:neonConsumptionFields.map(([field]) => field).join(',')
  })
  const remaining = new Set(resourceIds)
  const cursors = new Set<string>()
  const points: ProviderObservation[] = []
  let exactDays = 0
  let degraded = false
  let continued = false
  for (let index = 0; index < maxPages; index++) {
    try {
      const payload = object(await createProviderHttp(manifest,{
        auth:'bearer',path:consumptionPath + '?' + params,window:'previous_utc_day_from_to'
      },credentials,fetcher,undefined,asOf).get())
      if (!Array.isArray(payload.projects) || payload.projects.length > remaining.size) throw new ProviderError('invalid_response')
      const aiUnavailable = neonAiGatewayDegraded(payload.degraded_sources)
      const ids = new Set<string>()
      const decoded = payload.projects.map(raw=>{
        const row = object(raw)
        if (typeof row.project_id !== 'string') throw new ProviderError('invalid_response')
        const resourceId = 'project/' + row.project_id
        if (!remaining.has(resourceId) || ids.has(resourceId)) throw new ProviderError('invalid_response')
        ids.add(resourceId)
        const ctx = {manifest,resourceId,asOf}
        const values = neonProjectConsumption(row,ctx,true)
        const measured = values?.filter(([key])=>!aiUnavailable || !key.startsWith('ai_gateway_')) ?? []
        const points = measured.length ? observations(ctx,measured).map(point=>({...point,observedAt})) : []
        return {resourceId,exactDay:values!==null,points}
      })
      const cursor = decoded.length === remaining.size || payload.pagination == null ? undefined : object(payload.pagination).cursor
      if (cursor != null && cursor !== '' && (typeof cursor !== 'string' || !cursorPattern.test(cursor) || cursors.has(cursor))) {
        throw new ProviderError('invalid_response')
      }
      for (const row of decoded) {
        remaining.delete(row.resourceId)
        if (row.exactDay) exactDays++
        points.push(...row.points)
      }
      degraded ||= aiUnavailable
      if (typeof cursor !== 'string' || !cursor) break
      cursors.add(cursor)
      params.set('cursor',cursor)
      continued = true
      if (index + 1 === maxPages) return {points,failure:new ProviderError('upstream_error')}
    } catch (cause) {
      // An initial 403 can be a plan restriction; a continuation has already proven access to the source.
      if (!continued || !(cause instanceof ProviderError)) throw cause
      return {points,failure:cause}
    }
  }
  const short = remaining.size > 0 && remaining.size < resourceIds.length || exactDays > 0 && exactDays < resourceIds.length
  return degraded || short ? {points,failure:new ProviderError('upstream_error')} : {points,coveredDay:exactDays===resourceIds.length}
}

function freeProjectScope(project:Record<string,unknown>,subscription:unknown,organizationId:string|undefined):
  subscription is 'free_v2'|'free_v3' {
  if (subscription !== 'free_v2' && subscription !== 'free_v3') return false
  // Some older projects use a user UUID for owner_id. An explicit organization owner must match org_id.
  const owner = project.owner_id
  return !(typeof owner === 'string' && owner.startsWith('org-') && owner !== organizationId)
}

function freeComputeReading(project:Record<string,unknown>,subscription:unknown,organizationId:string|undefined,
  points:ProviderObservation[]):NeonFreeComputeProject['reading'] {
  if (!freeProjectScope(project,subscription,organizationId)) return null
  const used = points.find(point=>point.metricId === 'neon.billing_period_compute_unit_seconds')
  // neonProject only attaches the exact native bounds when the observation falls within them.
  if (!(project.compute_time_seconds instanceof JsonNumber) || !used?.periodStart || !used.periodEnd || !/^\d+$/.test(used.value)) return null
  const settings = project.settings == null ? undefined : object(project.settings)
  const quota = settings?.quota == null ? undefined : object(settings.quota)
  const configured = quota?.compute_time_seconds instanceof JsonNumber
    ? points.find(point=>point.metricId === 'neon.configured_compute_unit_seconds_limit') : undefined
  return {subscription,periodStart:used.periodStart,periodEnd:used.periodEnd,usedCuSeconds:used.value,
    configuredLimitCuSeconds:configured?.value ?? null}
}

// https://neon.com/docs/reference/api/projects/get-project (checked 2026-11-30)
async function readProject(manifest: Manifest, credentials: Record<string,string>, resourceId: string,
  asOf: string, fetcher: typeof fetch): Promise<NeonRead> {
  const endpoint = {auth:'bearer',path:projectPath + '/' + resourceId.slice(8)} as const
  const payload = object(await createProviderHttp(manifest,endpoint,credentials,fetcher,undefined,asOf).get())
  const project = object(payload.project)
  validateOrganization(project,credentials.organizationId)
  const ctx = {manifest,resourceId,asOf}
  const values = neonProject(payload,ctx)
  const owner = project.owner
  const subscription = project.org_id === credentials.organizationId && owner && typeof owner === 'object' && 'subscription_type' in owner
    ? owner.subscription_type : undefined
  const points = values.length ? observations(ctx,values) : []
  return {points,subscription,freeCompute:freeComputeReading(project,subscription,credentials.organizationId,points),
    freeStorage:freeProjectScope(project,subscription,credentials.organizationId),
    refresh:{resourceId,metricIds:neonDeprecatedStorageMetrics}}
}

// https://neon.com/docs/reference/api/organizations/get-organization
export async function collectNeonFreeOrganization(manifest:Manifest,credentials:Record<string,string>,observedAt:string,
  fetcher:typeof fetch = fetch):Promise<CollectionPage> {
  const account = neonAccountCredentials(manifest,credentials)
  instant(observedAt,true)
  let plan:NeonFreeComputePlan = 'unconfirmed'
  try {
    const org = object(await fetchNeonComputePage(manifest,account,fetcher))
    if (org.id === account.organizationId && typeof org.plan === 'string' && typeof org.managed_by === 'string' && org.managed_by.trim() &&
      org.managed_by.toLowerCase() !== 'unknown') {
      if (org.plan === 'free') plan = org.managed_by === 'console' ? 'free' : 'other'
      else if (['launch','scale','agent','business','build','enterprise'].includes(org.plan)) plan = 'other'
    }
  } catch (cause) {
    if (!(cause instanceof ProviderError) || cause.code === 'invalid_manifest' || cause.code === 'invalid_credentials') throw cause
  }
  return {observations:[],neonFreeComputePlan:plan}
}

// GET /organizations/{org_id} returns the organization's display plan (e.g. free, launch, scale).
async function isFreeOrganization(manifest: Manifest, credentials: Record<string,string>, asOf: string, fetcher: typeof fetch) {
  const path = '/api/v2/organizations/' + credentials.organizationId
  const organization = object(await createProviderHttp(manifest,{auth:'bearer',path},credentials,fetcher,undefined,asOf).get())
  return organization.id === credentials.organizationId && organization.plan === 'free'
}

/** Read the authorized organization projects in the supplied partition. Daily history uses just the bulk endpoint. */
export async function collectNeonResourcePage(manifest: Manifest, credentials: Record<string,string>, resourceIds: readonly string[],
  observedAt: string, options: {date?:string; scanStartedAt?:string; neonFreePlan?:NeonFreeComputePlan; fetcher?:typeof fetch} = {}): Promise<CollectionPage> {
  const account = neonAccountCredentials(manifest,credentials)
  const now = instant(observedAt,true)
  if (resourceIds.length > neonPageSize || new Set(resourceIds).size !== resourceIds.length ||
    resourceIds.some(id => !id.startsWith('project/') || !projectIdPattern.test(id.slice(8)))) throw new ProviderError('invalid_response')
  if (!resourceIds.length) return {observations:[]}
  const {date,scanStartedAt,fetcher = fetch} = options
  let asOf = scanStartedAt === undefined ? now : instant(scanStartedAt,true)
  if (asOf > now) throw new ProviderError('invalid_timestamp')
  if (date !== undefined) {
    const start = instant(date + 'T00:00:00Z',true)
    asOf = new Date(Date.parse(start) + dayMilliseconds).toISOString()
    if (asOf > now) throw new ProviderError('invalid_timestamp')
    if (date < neonHistoryFloor(Date.parse(now))) return {observations:[]}
  }

  // A verified native Free organization can spend the snapshot allowance on branch storage.
  const nativeFree = date === undefined && options.neonFreePlan === 'free' && resourceIds.length <= neonSnapshotBatchSize
  const maxPages = date === undefined ? Math.min(resourceIds.length,2*neonSnapshotBatchSize-resourceIds.length) : resourceIds.length
  const readUsage = () => Promise.allSettled([readConsumption(manifest,account,resourceIds,asOf,now,fetcher,maxPages)])
  const [projects,initialUsage] = await Promise.all([
    Promise.allSettled(date === undefined ? resourceIds.map(id => readProject(manifest,account,id,now,fetcher)) : []),
    nativeFree ? [] : readUsage()
  ])
  // A paid project response supersedes the earlier organization hint for this partition.
  const freeStorage = nativeFree && !projects.some(result=>result.status === 'fulfilled' &&
    typeof result.value.subscription === 'string' && result.value.subscription !== 'UNKNOWN' &&
    result.value.subscription !== 'free_v2' && result.value.subscription !== 'free_v3')
  const [consumption] = nativeFree && !freeStorage ? await readUsage() : initialUsage
  const results = [consumption,...projects]
  const points: ProviderObservation[] = []
  const sources: CollectionSource[] = []
  const refreshResourceMetrics: ResourceMetricRefresh[] = []
  let retryAt = 0
  for (const [i,result] of results.entries()) {
    const id = i === 0 ? 'consumption' : resourceIds[i - 1]!
    if (!result) {
      sources.push({id,status:'unavailable',restriction:'plan_required'})
      continue
    }
    if (result.status === 'fulfilled') {
      points.push(...result.value.points)
      if (result.value.refresh) refreshResourceMetrics.push(result.value.refresh)
      const failure = result.value.failure
      if (failure) {
        if (failure.retryAt) retryAt = Math.max(retryAt,failure.retryAt)
        sources.push({id,status:'unavailable',error:failure.code})
      } else {
        sources.push({id,status:result.value.points.length || result.value.coveredDay ? 'available' : 'no_data'})
      }
    } else {
      if (i === 0 && result.reason instanceof ProviderError && result.reason.httpStatus === 403) {
        const plans = new Set(projects.flatMap(project => project.status === 'fulfilled' && typeof project.value.subscription === 'string' &&
          project.value.subscription !== 'UNKNOWN' ? [project.value.subscription] : []))
        let free = plans.size === 1 && (plans.has('free_v2') || plans.has('free_v3'))
        if (!plans.size && options.neonFreePlan !== undefined) free = options.neonFreePlan === 'free'
        else if (!plans.size) {
          try { free = await isFreeOrganization(manifest,account,now,fetcher) }
          catch (cause) {
            if (cause instanceof ProviderError && cause.retryAt) retryAt = Math.max(retryAt,cause.retryAt)
          }
        }
        if (free) {
          sources.push({id,status:'unavailable',restriction:'plan_required'})
          continue
        }
      }
      const error = result.reason instanceof ProviderError ? result.reason.code : 'upstream_error'
      if (result.reason instanceof ProviderError && result.reason.retryAt) retryAt = Math.max(retryAt,result.reason.retryAt)
      sources.push({id,status:'unavailable',error})
    }
  }
  const error = sources.find(source => source.error)?.error
  const projectReceipts = projects.map((result,index)=>({resourceId:resourceIds[index]!,observedAt:now,
    reading:result.status === 'fulfilled' ? result.value.freeCompute ?? null : null}))
  let neonFreeStorageProjects:NeonFreeStorageProject[] | undefined
  if (nativeFree) {
    const eligible = projects.flatMap((result,index)=>freeStorage && result.status === 'fulfilled' && result.value.freeStorage ? [index] : [])
    const requestBudget = 2 * neonSnapshotBatchSize - projects.length
    const pages = eligible.length ? Math.floor(requestBudget / eligible.length) : 0
    const spare = eligible.length ? requestBudget % eligible.length : 0
    const storage = await Promise.all(eligible.map((index,position)=>readNeonFreeProjectStorage(
      manifest,account,resourceIds[index]!,now,fetcher,pages + Number(position < spare)
    )))
    const receipts = new Map(eligible.map((index,position)=>[index,storage[position]!]))
    for (const result of storage) if (result.retryAt) retryAt = Math.max(retryAt,result.retryAt)
    neonFreeStorageProjects = projects.map((_,index)=>({
      resourceId:resourceIds[index]!,observedAt:now,reading:receipts.get(index)?.reading ?? null
    }))
  }
  return {observations:points,sources,...(date === undefined ? {neonFreeComputeProjects:projectReceipts} : {}),
    ...(neonFreeStorageProjects ? {neonFreeStorageProjects} : {}),...(error ? {error} : {}),...(retryAt ? {retryAt} : {}),
    ...(refreshResourceMetrics.length ? {refreshResourceMetrics} : {})}
}

export async function collectNeonAccountPage(manifest: Manifest, credentials: Record<string,string>, observedAt: string,
  fetcher: typeof fetch, cursor?: string, date?: string): Promise<CollectionPage> {
  // Combined SDK calls also spend one request on discovery. Two snapshot projects fit both reads per project.
  const limit = date === undefined ? neonSnapshotBatchSize - 1 : neonPageSize
  const inventory = await listNeonResources(manifest,credentials,observedAt,fetcher,cursor,limit)
  const page = await collectNeonResourcePage(manifest,credentials,inventory.resources.map(({id}) => id),observedAt,{date,fetcher})
  return {...page,...inventory,sources:[{id:'inventory',status:inventory.resources.length ? 'available' : 'no_data'},...(page.sources ?? [])]}
}
