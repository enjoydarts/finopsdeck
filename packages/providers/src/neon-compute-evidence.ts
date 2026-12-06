import {decimal,fetchNeonComputePage,JsonNumber,neonComputePageSize,object,ProviderError,type Manifest} from '../../plugin-sdk/src/index.ts'
import {neonAccountCredentials,neonHistoryFloor} from './neon-account.ts'
import {readNeonOrgScopeWitnesses} from './neon-free-storage-scope.ts'
import {neonAiGatewayDegraded} from './usage-adapters.ts'
import {neonExactInstant as exactInstant} from './neon-time.ts'

type Window = {start:string;end:string}
type DailyCompute = {date:string;cuSeconds:string}
type Term = {plan:'launch'|'scale';periodStart:string;periodEnd:string|null}
type Unavailable = {state:'no_data'|'incomplete'|'mixed_period'|'unsupported_plan'|'scope_required'}
export type NeonComputeEvidence = Unavailable | (Term & {state:'ready';projects:{id:string;daily:DailyCompute[]}[]})

const day = 86_400_000
const midnight = 'T00:00:00.000Z'
const neonId = /^[a-z0-9-]{1,60}$/
const periodId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const maxPages = 5

function validDate(value:unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\d$/.test(value)) return false
  const time = Date.parse(value + midnight)
  return Number.isFinite(time) && new Date(time).toISOString() === value + midnight
}

export function neonComputeWindow(start:unknown,end:unknown,now:Date): Window|null {
  if (!validDate(start) || !validDate(end) || !Number.isFinite(now.getTime())) return null
  if (start < '2024-03-01' || start < neonHistoryFloor(now.getTime()) || end > now.toISOString().slice(0,10) ||
    end <= start || Date.parse(end) - Date.parse(start) > 31 * day) return null
  return {start,end}
}

function readTerm(period:Record<string,unknown>,window:Window,organizationPlan:unknown,now:Date): Term|Unavailable {
  if (period.period_id == null || period.period_start == null || period.period_plan == null) return {state:'incomplete'}
  if (typeof period.period_id !== 'string' || !periodId.test(period.period_id)) throw new ProviderError('invalid_response')
  const plan = period.period_plan
  if (plan !== 'launch' && plan !== 'scale') return {state:'unsupported_plan'}
  const periodStart = exactInstant(period.period_start)
  const periodEnd = period.period_end === undefined ? null : exactInstant(period.period_end)
  // Remove the timezone marker so fractional seconds sort correctly at different precisions.
  // Neon returns period_end only for past periods.
  if (periodEnd !== null && periodEnd.slice(0,-1) > now.toISOString().slice(0,-1)) return {state:'incomplete'}
  if (periodEnd === null && plan !== organizationPlan) return {state:'mixed_period'}
  if (periodStart.slice(0,-1) > (window.start + midnight).slice(0,-1) ||
    periodEnd !== null && periodEnd.slice(0,-1) < (window.end + midnight).slice(0,-1)) return {state:'mixed_period'}
  return {plan,periodStart,periodEnd}
}

function readDaily(consumption:unknown,window:Window): DailyCompute[]|null {
  if (!Array.isArray(consumption) || consumption.length !== (Date.parse(window.end) - Date.parse(window.start)) / day) return null
  const daily = new Map<string,string>()
  for (const raw of consumption) {
    const bucket = object(raw)
    if (bucket.timeframe_start == null || bucket.timeframe_end == null) return null
    const start = exactInstant(bucket.timeframe_start)
    const date = start.slice(0,10)
    if (date < window.start || date >= window.end || start !== date + midnight || daily.has(date) ||
      exactInstant(bucket.timeframe_end) !== new Date(Date.parse(start) + day).toISOString()) return null
    if (!Array.isArray(bucket.metrics) || bucket.metrics.length !== 1) return null
    const metric = object(bucket.metrics[0])
    if (metric.metric_name !== 'compute_unit_seconds' || metric.value == null) return null
    if (!(metric.value instanceof JsonNumber)) throw new ProviderError('invalid_response')
    daily.set(date,decimal(metric.value,true))
  }
  return [...daily].sort(([a],[b])=>a.localeCompare(b)).map(([date,cuSeconds])=>({date,cuSeconds}))
}

// https://neon.com/docs/reference/api/consumption/get-consumption-history-per-project-v2
// Without project_ids the cursor enumerates consumption for the organization, including projects outside saved inventory.
export async function readNeonComputeEvidence(manifest:Manifest,credentials:Record<string,string>,window:Window,
  now:Date,fetcher:typeof fetch):Promise<NeonComputeEvidence> {
  if (!neonComputeWindow(window.start,window.end,now)) throw new ProviderError('invalid_timestamp')
  const account = neonAccountCredentials(manifest,credentials)
  const orgId = account.organizationId
  const org = object(await fetchNeonComputePage(manifest,account,fetcher))
  if (org.id !== orgId) throw new ProviderError('invalid_response')
  if (typeof org.managed_by !== 'string' || typeof org.plan !== 'string' || !org.plan) return {state:'incomplete'}
  if (org.managed_by !== 'console' || org.plan === 'free') return {state:'unsupported_plan'}

  const scope = await readNeonOrgScopeWitnesses(manifest,account,now.toISOString(),fetcher)
  if (!scope) return {state:'scope_required'}
  const windowStart = (window.start + midnight).slice(0,-1)
  const expectedProjects = scope.filter(project => project.createdAt.slice(0,-1) <= windowStart)

  let cursor:string|undefined
  const projects = new Map<string,DailyCompute[]>()
  const cursors = new Set<string>()
  let term:Term|undefined
  for (let page = 0; page < maxPages; page++) {
    const payload = object(await fetchNeonComputePage(manifest,account,fetcher,{...window,cursor}))
    if (!Array.isArray(payload.projects) || payload.projects.length > neonComputePageSize ||
      (payload.org_id !== undefined && payload.org_id !== orgId)) throw new ProviderError('invalid_response')
    if (payload.unavailable_project_ids !== undefined) {
      if (!Array.isArray(payload.unavailable_project_ids)) throw new ProviderError('invalid_response')
      if (payload.unavailable_project_ids.length) return {state:'incomplete'}
    }
    neonAiGatewayDegraded(payload.degraded_sources) // The documented AI Gateway degradation is independent of compute.
    for (const raw of payload.projects) {
      const project = object(raw)
      const id = project.project_id
      if (typeof id !== 'string' || !neonId.test(id) || projects.has(id) ||
        (project.org_id !== undefined && project.org_id !== orgId)) throw new ProviderError('invalid_response')
      if (!Array.isArray(project.periods) || !project.periods.length) return {state:'incomplete'}
      if (project.periods.length !== 1) return {state:'mixed_period'}
      const period = object(project.periods[0])
      const next = readTerm(period,window,org.plan,now)
      if ('state' in next) return next
      if (term && (term.plan !== next.plan || term.periodStart !== next.periodStart || term.periodEnd !== next.periodEnd)) {
        return {state:'mixed_period'}
      }
      term = next
      const daily = readDaily(period.consumption,window)
      if (!daily) return {state:'incomplete'}
      projects.set(id,daily)
    }
    if (payload.pagination === undefined) {
      if (payload.projects.length === neonComputePageSize) return {state:'incomplete'}
      // Current inventory can disprove historical coverage even when the usage response ended cleanly.
      if (expectedProjects.some(project=>!projects.has(project.id))) return {state:'incomplete'}
      if (!term) return {state:'no_data'}
      return {state:'ready',...term,projects:[...projects].map(([id,daily])=>({id,daily}))}
    }
    const nextCursor = object(payload.pagination).cursor
    if (typeof nextCursor !== 'string' || !nextCursor || nextCursor.length > 1024 || /[\u0000-\u001f\u007f]/.test(nextCursor) || cursors.has(nextCursor)) {
      throw new ProviderError('invalid_response')
    }
    if (!payload.projects.length) return {state:'incomplete'}
    cursors.add(nextCursor)
    cursor = nextCursor
  }
  return {state:'incomplete'}
}
