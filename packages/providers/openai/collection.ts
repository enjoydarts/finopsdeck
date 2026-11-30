import {createProviderHttp,decimal,instant,object,previousUtcDay,ProviderError,validateCredentials,
  type CollectionPage,type CollectionSource,type Manifest,type ProviderObservation} from '../../plugin-sdk/src/index.ts'
import {observations,type ReadContext} from '../src/collectors.ts'
import {openaiSpendAlerts} from '../src/budget-reports.ts'
import {openaiUsageFields} from '../src/priority-metrics.ts'
import {openaiDailyMetrics,openaiSpendLimit,openaiUsagePath} from '../src/report-adapters.ts'

const secondsPerDay = 86_400
export const openaiSnapshotDays = 31
const maxContinuationRequests = 2
const costPath = '/v1/organization/costs'
const spendLimitPath = '/v1/organization/spend_limit'
const spendAlertsPath = '/v1/organization/spend_alerts'
const analytics = [
  {path:costPath,report:'costs',keys:['daily_cost']},
  ...Object.entries(openaiUsageFields).map(([report,fields]) => ({
    path:openaiUsagePath(report),report,keys:fields.map(([,key]) => key)
  }))
]

type Read = (path:string,continuation?:boolean) => Promise<Record<string,unknown>>

async function dailySeries(read:Read,ctx:ReadContext,report:string,path:string,start:number,end:number) {
  const params = new URLSearchParams({bucket_width:'1d',limit:String(openaiSnapshotDays),start_time:String(start),end_time:String(end)})
  const points:ProviderObservation[] = []
  const buckets = new Set<number>()
  const cursors = new Set<string>()
  for (;;) {
    const page = await read(path + '?' + params,cursors.size > 0)
    if (page.object !== 'page' || !Array.isArray(page.data) || page.data.length > openaiSnapshotDays ||
      typeof page.has_more !== 'boolean') throw new ProviderError('invalid_response')
    for (const raw of page.data) {
      const bucket = object(raw)
      const timestamp = Number(decimal(bucket.start_time,true))
      if (!Number.isSafeInteger(timestamp) || timestamp < start || timestamp >= end ||
        timestamp % secondsPerDay || buckets.has(timestamp)) throw new ProviderError('invalid_response')
      buckets.add(timestamp)
      const period = {periodStart:new Date(timestamp * 1000).toISOString(),periodEnd:new Date((timestamp + secondsPerDay) * 1000).toISOString()}
      const values = openaiDailyMetrics(report,bucket,period)
      if (values.length) points.push(...observations(ctx,values))
    }
    if (!page.has_more) {
      if (page.next_page !== null) throw new ProviderError('invalid_response')
      return points
    }
    const cursor = page.next_page
    if (!page.data.length || typeof cursor !== 'string' || !cursor.length || cursor.length > 2048 ||
      /[\x00-\x1f\x7f]/.test(cursor) || cursors.has(cursor)) throw new ProviderError('invalid_response')
    cursors.add(cursor)
    params.set('page',cursor)
  }
}

/** Reconcile the last 31 complete UTC days with one bounded request stream per analytics report. */
export async function collectOpenAISnapshot(manifest:Manifest,credentials:Record<string,string>,observedAt:string,
  fetcher:typeof fetch = fetch):Promise<CollectionPage> {
  const initialRequests = analytics.length + 2
  if (manifest.id !== 'openai' || manifest.allowedOrigins.length !== 1 || manifest.allowedOrigins[0] !== 'https://api.openai.com' ||
    manifest.jobs[0]!.maxRequests < initialRequests) throw new ProviderError('invalid_manifest')
  validateCredentials(manifest,credentials)
  const now = instant(observedAt,true)
  const end = Date.parse(previousUtcDay(now).periodEnd) / 1000
  const start = end - openaiSnapshotDays * secondsPerDay
  const ctx = {manifest,resourceId:'account',asOf:now}
  // Reserve a first read for every source even if another source has multiple pages.
  let continuations = Math.min(maxContinuationRequests,manifest.jobs[0]!.maxRequests - initialRequests)
  const read:Read = async (path,continuation = false) => {
    if (continuation) {
      if (continuations === 0) throw new ProviderError('upstream_error')
      continuations--
    }
    return object(await createProviderHttp(manifest,{auth:'bearer',path},credentials,fetcher,undefined,now).get())
  }
  const sources = [
    ...analytics.map(({path,report,keys}) => ({id:path,keys,read:() => dailySeries(read,ctx,report,path,start,end)})),
    {id:spendLimitPath,keys:['monthly_spend_limit'],read:async () => {
      const values = openaiSpendLimit(await read(spendLimitPath))
      return values.length ? observations(ctx,values) : []
    }},
    {id:spendAlertsPath,keys:['monthly_spend_alert'],read:async () => {
      const values = openaiSpendAlerts(await read(spendAlertsPath + '?limit=100'))
      return values.length ? observations(ctx,values) : []
    }}
  ]
  const latest = new Map<string,ProviderObservation>()
  const historicalObservations:ProviderObservation[] = []
  const outcomes:CollectionSource[] = []
  const refreshMetricIds:string[] = []
  let failure:ProviderError | undefined
  let retryAt = 0
  for (let offset = 0; offset < sources.length; offset += 3) {
    const batch = sources.slice(offset,offset + 3)
    const results = await Promise.allSettled(batch.map(source => source.read()))
    for (const [index,result] of results.entries()) {
      const {id,keys} = batch[index]!
      if (result.status === 'rejected') {
        const error = result.reason instanceof ProviderError ? result.reason : new ProviderError('upstream_error')
        const status = error.code === 'rate_limited' ? 429 : error.httpStatus ?? null
        console.warn('provider_report_failed','openai',id,error.code,status)
        outcomes.push({id,status:'unavailable',error:error.code})
        if (!failure || error.code === 'rate_limited') failure = error
        retryAt = Math.max(retryAt,error.retryAt ?? 0)
        continue
      }
      outcomes.push({id,status:result.value.length ? 'available' : 'no_data'})
      refreshMetricIds.push(...keys.map(key => 'openai.' + key))
      for (const point of result.value) {
        const key = JSON.stringify([point.metricId,point.resourceId,point.currency])
        const previous = latest.get(key)
        if (!previous || (point.periodStart ?? '') > (previous.periodStart ?? '')) {
          if (previous) historicalObservations.push(previous)
          latest.set(key,point)
        } else historicalObservations.push(point)
      }
    }
  }
  if (failure && !refreshMetricIds.length) throw new ProviderError(failure.code,retryAt || undefined)
  return {observations:[...latest.values()],historicalObservations,sources:outcomes,refreshMetricIds,
    ...(failure ? {error:failure.code} : {}),...(retryAt ? {retryAt} : {})}
}
