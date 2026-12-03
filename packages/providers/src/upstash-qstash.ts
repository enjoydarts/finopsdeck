import {createProviderHttp,decimal,instant,JsonNumber,object,previousUtcDay,ProviderError,
  type CollectionPage,type CollectionResource,type Manifest} from '../../plugin-sdk/src/index.ts'
import {observations} from './observations.ts'
import {upstashAccountCredentials} from './upstash-products.ts'
import type {RawMetric} from './collectors.ts'

export const qstashInventoryDocs = 'https://upstash.com/docs/api-reference/qstash/list-qstash-users'
export const qstashStatsDocs = 'https://upstash.com/docs/api-reference/qstash/get-qstash-stats'
export const qstashPrefix = 'qstash/'
const maxQstashUsers = 32
const limitFields = [
  ['max_message_size','message_size_limit','bytes'],
  ['max_requests_per_day','soft_daily_request_limit','requests'],
  ['max_requests_per_day_hard','hard_daily_request_limit','requests'],
  ['max_endpoints_per_topic','endpoints_per_topic_limit','count'],
  ['max_requests_per_second','request_rate_limit','requests_per_second'],
  ['max_dlq_size','dlq_size_limit','count'],
  ['max_retries','retry_limit','count'],
  ['max_topics','topic_limit','count'],
  ['max_schedules','schedule_limit','count'],
  ['max_events_size','event_limit','count'],
  ['max_dlq_retention_time_milis','dlq_retention_limit','ms'],
  ['max_delay','delay_limit','seconds'],
  ['max_parallelism','parallelism_limit','count'],
  ['max_global_parallelism','global_parallelism_limit','count'],
  ['max_queues','queue_limit','count'],
  ['max_bandwidth_per_second','bandwidth_rate_limit','bytes_per_second'],
  ['timeout','timeout_limit','seconds']
] as const
const dailyFields = [
  ['y','daily_requests','requests','period_total'],
  ['workflow_message','workflow_messages','count','period_total'],
  ['workflow_run','workflow_runs','count','period_total']
] as const
export const qstashMetrics = [
  ['qstash_daily_cost','money','cost'],['qstash_monthly_reported_cost','money','cost'],
  ['qstash_dlq_messages','count','gauge'],['qstash_configured_budget','money','limit'],
  ...dailyFields.map(([,key,unit,kind])=>['qstash_'+key,unit,kind] as const),
  ...limitFields.map(([,key,unit])=>['qstash_'+key,unit,'limit'] as const)
] as const

export function isQstashResourceId(value:string):boolean {
  return /^qstash\/[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(value)
}

function numeric(value:unknown,count:boolean) {
  if (!(value instanceof JsonNumber)) throw new ProviderError('invalid_response')
  return decimal(value,count)
}

export async function listQstashUsers(manifest:Manifest,credentials:Record<string,string>,observedAt:string,
  fetcher:typeof fetch = fetch) {
  const account = upstashAccountCredentials(manifest,credentials)
  const payload = await createProviderHttp(manifest,{auth:'basic',path:'/v2/qstash/users'},account,fetcher,undefined,observedAt).get()
  if (!Array.isArray(payload)) throw new ProviderError('invalid_response')
  if (payload.length > maxQstashUsers) throw new ProviderError('response_too_large')
  const resources:CollectionResource[] = []
  const limitPoints:CollectionPage['observations'][number][] = []
  const seen = new Set<string>()
  let partial = false
  for (const entry of payload) {
    const row = object(entry)
    if (typeof row.id !== 'string' || typeof row.region !== 'string' || !/^[a-z0-9][a-z0-9-]{0,39}$/.test(row.region)) {
      throw new ProviderError('invalid_response')
    }
    const id = qstashPrefix + row.id.toLowerCase()
    if (!isQstashResourceId(id) || seen.has(id)) throw new ProviderError('invalid_response')
    seen.add(id)
    resources.push({id,name:row.region})
    const metrics:RawMetric[] = []
    for (const [field,key] of [...limitFields,['budget','configured_budget'] as const]) {
      if (row[field] === undefined) continue
      try {
        const value = numeric(row[field],true)
        if (field !== 'budget') metrics.push(['qstash_'+key,value])
        else if (value !== '0') metrics.push(['qstash_'+key,value,{currency:'USD'}])
      } catch (cause) {
        if (!(cause instanceof ProviderError)) throw cause
        partial = true
      }
    }
    if (metrics.length) limitPoints.push(...observations({manifest,asOf:observedAt,resourceId:id},metrics))
  }
  return {resources,observations:limitPoints,error:partial ? 'invalid_response' as const : undefined}
}

function uniqueDailySample(raw:unknown,period:ReturnType<typeof previousUtcDay>) {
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

async function qstashUserStats(manifest:Manifest,credentials:Record<string,string>,id:string,observedAt:string,
  day:ReturnType<typeof previousUtcDay>,history:boolean,fetcher:typeof fetch):Promise<CollectionPage> {
  const path = '/v2/qstash/stats/'+id.slice(qstashPrefix.length)+'?period='+(history ? '7d' : '1h')
  const row = object(await createProviderHttp(manifest,{auth:'basic',path},credentials,fetcher,undefined,observedAt).get())
  const metrics:RawMetric[] = []
  let partial = false
  const cost = (key:string,value:unknown,details?:RawMetric[2]) => {
    metrics.push([key,numeric(value,false),{currency:'USD',...details}])
  }
  try {
    const billed = uniqueDailySample(row.daily_billings,day)
    if (billed) cost('qstash_daily_cost',billed.y,day)
  } catch (cause) {
    if (!(cause instanceof ProviderError)) throw cause
    partial = true
  }
  const requests = uniqueDailySample(row.daily_requests,day)
  for (const [field,key] of dailyFields) {
    if (requests?.[field] !== undefined) metrics.push(['qstash_'+key,numeric(requests[field],true),day])
  }
  if (!history) {
    if (row.dlq_message_count !== undefined) metrics.push(['qstash_dlq_messages',numeric(row.dlq_message_count,true)])
    if (row.total_monthly_billing !== undefined) cost('qstash_monthly_reported_cost',row.total_monthly_billing)
  }
  return {observations:metrics.length ? observations({manifest,asOf:observedAt,resourceId:id},metrics) : [],
    ...(partial ? {error:'invalid_response'} : {})}
}

export async function collectQstashUserPage(manifest:Manifest,credentials:Record<string,string>,ids:readonly string[],observedAt:string,
  {date,fetcher=fetch}:{date?:string;fetcher?:typeof fetch}={}):Promise<CollectionPage> {
  if (ids.length > 4 || ids.some(id=>!isQstashResourceId(id)) || new Set(ids).size !== ids.length) throw new ProviderError('invalid_response')
  if (!ids.length) return {observations:[]}
  const account = upstashAccountCredentials(manifest,credentials)
  const now = instant(observedAt,true)
  const end = date === undefined ? now : new Date(Date.parse(instant(date+'T00:00:00Z',true)) + 86_400_000).toISOString()
  if (end > now) throw new ProviderError('invalid_timestamp')
  if (date !== undefined && Date.parse(end) <= Date.parse(now) - 7*86_400_000) return {observations:[]}
  const day = previousUtcDay(end)
  const points:CollectionPage['observations'][number][] = []
  const sources:NonNullable<CollectionPage['sources']>[number][] = []
  let error:CollectionPage['error']
  let retryAt = 0
  for (let offset=0;offset<ids.length;offset+=2) {
    const group = ids.slice(offset,offset+2)
    const reports = await Promise.allSettled(group.map(id=>qstashUserStats(manifest,account,id,now,day,date !== undefined,fetcher)))
    for (const [index,result] of reports.entries()) {
      const id = group[index]!
      if (result.status === 'fulfilled') {
        points.push(...result.value.observations)
        sources.push({id,status:result.value.observations.length ? 'available' : 'no_data',
          ...(result.value.error ? {error:result.value.error} : {})})
        error ??= result.value.error
      } else {
        const failure = result.reason instanceof ProviderError ? result.reason : new ProviderError('upstream_error')
        sources.push({id,status:'unavailable',error:failure.code})
        if (failure.code === 'rate_limited' || !error) error = failure.code
        retryAt = Math.max(retryAt,failure.retryAt ?? 0)
      }
    }
  }
  return {observations:points,sources,...(error ? {error} : {}),...(retryAt ? {retryAt} : {})}
}
