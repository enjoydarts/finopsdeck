import {
  createProviderHttp, decimal, instant, JsonNumber, object, ProviderError, type CollectionPage, type CollectionResource, type CollectionSource,
  type Endpoint, type Manifest, type ProviderContext, type ProviderErrorCode, type ProviderObservation, type ProviderPlugin
} from '../../plugin-sdk/src/index.ts'
import { observations, type ReadContext } from '../src/collectors.ts'
import {cloudflareAccountMetricIds, cloudflareAnalytics, cloudflareAnalyticsEndpoint} from './finops.ts'
import {
  cloudflareBillableUsage, cloudflareBillingEndpoint, cloudflareBillingMetricKeys, cloudflareHistoricalBillableUsage, cloudflareHistoricalBillingEndpoint
} from './billing.ts'
import {cloudflareWorkersAllowanceSource, readCloudflareWorkersSubscription} from './workers-subscription.ts'
import {cloudflareR2Bandwidth, cloudflareR2BandwidthEndpoint} from './r2-bandwidth.ts'
import {cloudflareR2Storage, cloudflareR2StorageEndpoint} from './r2-storage.ts'
import {cloudflareUsageInfo, cloudflareUsageInfoEndpoint, historicalSubscriptionScope, preciseInstant} from './usage-subscriptions.ts'

const perPage = 100
const uuidPattern = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i

export const cloudflareEndpoint: Endpoint = {
  auth:'bearer',
  path:'/client/v4/accounts/{accountId}/d1/database?fields=uuid,name,file_size&per_page=' + perPage,
  pageParameter:'page'
}

export function cloudflareCredentials(credentials: Record<string,string>): Record<string,string> {
  // Previously saved connections also contain the UUID in their encrypted credentials.
  if (credentials && typeof credentials === 'object' && !Array.isArray(credentials) && Object.hasOwn(credentials,'databaseId')) {
    const {databaseId: _databaseId, ...accountCredentials} = credentials
    return accountCredentials
  }
  return credentials
}

function parseCursor(cursor: string | undefined): {page:number; expectedTotal?:number} {
  if (cursor === undefined) return {page:1}
  const match = /^d1\.([1-9]\d*)\.([1-9]\d*)$/.exec(cursor)
  if (!match) throw new ProviderError('unsupported_cursor')
  const page = Number(match[1])
  const expectedTotal = Number(match[2])
  if (!Number.isSafeInteger(expectedTotal) || page < 2 || page > Math.ceil(expectedTotal / perPage)) {
    throw new ProviderError('unsupported_cursor')
  }
  return {page,expectedTotal}
}

function count(value: unknown): number {
  if (!(value instanceof JsonNumber)) throw new ProviderError('invalid_response')
  const parsed = Number(decimal(value,true))
  if (!Number.isSafeInteger(parsed)) throw new ProviderError('invalid_response')
  return parsed
}

export function cloudflarePlugin(manifest: Manifest): ProviderPlugin {
  async function snapshot(ctx: ProviderContext, cursor?: string): Promise<CollectionPage & {resources: readonly CollectionResource[]}> {
    const asOf = instant(ctx.now,true)
    const {page,expectedTotal} = parseCursor(cursor)
    const payload = object(await ctx.http.get(page))
    if (payload.success !== true || !Array.isArray(payload.errors) || payload.errors.length || !Array.isArray(payload.result)) {
      throw new ProviderError('invalid_response')
    }
    const info = object(payload.result_info)
    const total = count(info.total_count)
    const offset = (page - 1) * perPage
    if (count(info.page) !== page || count(info.per_page) !== perPage ||
      (expectedTotal !== undefined && expectedTotal !== total) || offset > total ||
      payload.result.length !== Math.min(perPage,total - offset)) {
      throw new ProviderError('invalid_response')
    }

    const seen = new Set<string>()
    const resources: CollectionResource[] = []
    const points: ProviderObservation[] = []
    for (const entry of payload.result) {
      const row = object(entry)
      if (typeof row.uuid !== 'string' || !uuidPattern.test(row.uuid) || typeof row.name !== 'string' || !row.name.trim()) {
        throw new ProviderError('invalid_response')
      }
      const id = 'd1/' + row.uuid.toLowerCase()
      if (seen.has(id)) throw new ProviderError('invalid_response')
      seen.add(id)
      resources.push({id,name:row.name})
      if (row.file_size !== undefined && row.file_size !== null) {
        points.push(...observations({manifest,asOf,resourceId:id},[['d1_storage',row.file_size]]))
      }
    }
    return total - offset > perPage
      ? {resources,observations:points,nextCursor:'d1.' + (page + 1) + '.' + total}
      : {resources,observations:points}
  }

  return {
    manifest,
    async validate(ctx) {
      await snapshot(ctx)
      return {ok:true}
    },
    async discover(ctx,cursor) {
      const page = await snapshot(ctx,cursor)
      return {
        capabilities:['usage'],
        resources:page.resources.map(({id}) => ({id,coverage:'resource'})),
        ...(page.nextCursor === undefined ? {} : {nextCursor:page.nextCursor})
      }
    },
    async collect(ctx,jobId,cursor) {
      if (jobId !== manifest.jobs[0]!.id) throw new ProviderError('invalid_manifest')
      return snapshot(ctx,cursor)
    }
  }
}

function sourceStatus(
  id: 'inventory' | 'analytics' | 'billing' | 'r2-storage' | 'r2-bandwidth',
  result: PromiseSettledResult<unknown>, count: number, partial?: ProviderErrorCode
): CollectionSource {
  const error = result.status === 'rejected'
    ? result.reason instanceof ProviderError ? result.reason.code : 'upstream_error'
    : partial
  return {
    id,
    status:count > 0 ? 'available' : error ? 'unavailable' : 'no_data',
    ...(error ? {error} : {})
  }
}

function retryAtFor(...results: PromiseSettledResult<unknown>[]) {
  return Math.max(0,...results.map(result => result.status === 'rejected' && result.reason instanceof ProviderError
    ? result.reason.retryAt ?? 0 : 0)) || undefined
}

async function readR2Bandwidth(credentials: Record<string,string>, ctx: ReadContext, fetcher: typeof fetch) {
  const http = createProviderHttp(ctx.manifest,cloudflareR2BandwidthEndpoint,credentials,fetcher,undefined,ctx.asOf)
  return cloudflareR2Bandwidth(await http.get(),credentials.accountId!,ctx)
}

type R2Source = 'r2-storage' | 'r2-bandwidth'

function r2SnapshotSource(id: R2Source, result: PromiseSettledResult<ProviderObservation[]>, now: string): CollectionSource {
  if (result.status === 'rejected' && result.reason instanceof ProviderError && result.reason.code === 'rate_limited') {
    return {id,status:'unavailable',error:'rate_limited',retryAt:result.reason.retryAt ?? Date.parse(now) + 60_000}
  }
  return sourceStatus(id,result,result.status === 'fulfilled' ? result.value.length : 0)
}

function historicalDayEnd(asOf: string) {
  const end = instant(asOf,true)
  if (end.slice(11) !== '00:00:00.000Z') throw new ProviderError('invalid_timestamp')
  return end
}

async function readHistoricalBilling(manifest: Manifest, credentials: Record<string,string>, end: string, fetcher: typeof fetch): Promise<CollectionPage> {
  const infoHttp = createProviderHttp(manifest,cloudflareUsageInfoEndpoint,credentials,fetcher,undefined,end)
  const info = cloudflareUsageInfo(await infoHttp.get(),preciseInstant)
  if (!info.covered) return {observations:[],sources:[{id:'billing',status:'unavailable',restriction:'plan_required'}]}
  const scope = historicalSubscriptionScope(info.subscriptions,end)
  if (!scope) return {observations:[],sources:[{id:'billing',status:'unavailable'}]}
  const http = createProviderHttp(manifest,cloudflareHistoricalBillingEndpoint(end),credentials,fetcher,undefined,end)
  return cloudflareHistoricalBillableUsage(await http.get(),credentials.accountId!,{manifest,asOf:end,resourceId:'account'},scope)
}

export async function collectCloudflareHistoricalBilling(
  manifest: Manifest, credentials: Record<string,string>, asOf: string, fetcher: typeof fetch
): Promise<ProviderObservation[]> {
  const result = await readHistoricalBilling(manifest,cloudflareCredentials(credentials),historicalDayEnd(asOf),fetcher)
  if (result.error) throw new ProviderError(result.error)
  return [...result.observations]
}

export async function collectCloudflareHistoricalBillingPage(
  manifest: Manifest, credentials: Record<string,string>, asOf: string, fetcher: typeof fetch
): Promise<CollectionPage> {
  const page = await readHistoricalBilling(manifest,cloudflareCredentials(credentials),historicalDayEnd(asOf),fetcher)
  return {...page,sources:page.sources ?? [sourceStatus('billing',{status:'fulfilled',value:page},page.observations.length,page.error)]}
}

export async function collectCloudflareHistorical(
  manifest: Manifest, credentials: Record<string,string>, asOf: string, fetcher: typeof fetch = fetch
): Promise<CollectionPage> {
  const now = historicalDayEnd(asOf)
  const values = cloudflareCredentials(credentials)
  const ctx = {manifest,asOf:now,resourceId:'account'}
  const getAnalytics = () => createProviderHttp(manifest,cloudflareAnalyticsEndpoint,values,fetcher,undefined,now).get()
  const [analytics,billing,bandwidth] = await Promise.allSettled([
    getAnalytics().then(value => cloudflareAnalytics(value,values.accountId!,ctx)),
    readHistoricalBilling(manifest,values,now,fetcher),
    readR2Bandwidth(values,ctx,fetcher)
  ])
  const analyticsPage = analytics.status === 'fulfilled' ? analytics.value : undefined
  const billingPage = billing.status === 'fulfilled' ? billing.value : undefined
  const billingPoints = billingPage?.observations ?? []
  const bandwidthPoints = bandwidth.status === 'fulfilled' ? bandwidth.value : []
  const cloudflareDailyMeterBlock = billingPage?.cloudflareDailyMeterBlock
  const cloudflareBillingSubscriptionIds = billingPage?.cloudflareBillingSubscriptionIds
  const sources = [
    sourceStatus('analytics',analytics,analyticsPage?.observations.length ?? 0,analyticsPage?.error),
    billingPage?.sources?.[0] ?? sourceStatus('billing',billing,billingPoints.length,billingPage?.error)
  ]
  const bandwidthSource = sourceStatus('r2-bandwidth',bandwidth,bandwidthPoints.length)
  const bandwidthRetry = ['rate_limited','upstream_error','timeout'].some(code => bandwidthSource.error === code)
    ? bandwidthSource.error : undefined
  const error = sources.find(source => source.error)?.error ?? bandwidthRetry
  sources.push(bandwidthSource)
  return {
    observations:[...(analyticsPage?.observations ?? []),...billingPoints,...bandwidthPoints],
    ...(cloudflareDailyMeterBlock && {cloudflareDailyMeterBlock}),
    ...(cloudflareBillingSubscriptionIds && {cloudflareBillingSubscriptionIds}),
    ...(billingPage?.cloudflareBillingOmissions && {cloudflareBillingOmissions:billingPage.cloudflareBillingOmissions}),
    sources,retryAt:retryAtFor(analytics,billing,bandwidth),...(error === undefined ? {} : {error})
  }
}

export async function collectCloudflarePage(
  plugin: ProviderPlugin, credentials: Record<string,string>, now: string, cursor: string | undefined, fetcher: typeof fetch,
  receivedAt?: () => string, sourceRetryAt?: Readonly<Record<string,number>>
): Promise<CollectionPage> {
  const values = cloudflareCredentials(credentials)
  const {manifest} = plugin
  const get = (endpoint: Endpoint) => createProviderHttp(manifest,endpoint,values,fetcher,undefined,now)
  const job = manifest.jobs[0]!.id
  const ctx = {now,resourceId:'account',http:get(cloudflareEndpoint)}
  if (cursor !== undefined) {
    const page = await plugin.collect(ctx,job,cursor)
    return {...page,sources:[{id:'inventory',status:page.resources?.length ? 'available' : 'no_data'}]}
  }
  const read = {manifest,asOf:now,resourceId:ctx.resourceId}
  async function optionalR2(id:R2Source, load:() => Promise<ProviderObservation[]>) {
    const waitUntil = sourceRetryAt?.[id]
    if (waitUntil !== undefined && waitUntil > Date.parse(now)) throw new ProviderError('rate_limited',waitUntil)
    return load()
  }
  const [inventory,analytics,billing,storage,bandwidth] = await Promise.allSettled([
    plugin.collect(ctx,job),
    get(cloudflareAnalyticsEndpoint).get().then(value => cloudflareAnalytics(value,values.accountId!,read)),
    get(cloudflareBillingEndpoint).get().then(value => cloudflareBillableUsage(value,values.accountId!,read)),
    optionalR2('r2-storage',async () => {
      const value = await get(cloudflareR2StorageEndpoint).get()
      const points = cloudflareR2Storage(value,read)
      if (!points.length || !receivedAt) return points
      const observedAt = instant(receivedAt(),true)
      if (observedAt < now) throw new ProviderError('invalid_timestamp')
      return points.map(point => ({...point,observedAt}))
    }),
    optionalR2('r2-bandwidth',() => readR2Bandwidth(values,read,fetcher))
  ])
  const inventoryPage = inventory.status === 'fulfilled' ? inventory.value : undefined
  const analyticsPage = analytics.status === 'fulfilled' ? analytics.value : undefined
  let billingPoints: ProviderObservation[] = billing.status === 'fulfilled' ? billing.value.observations : []
  const sources = [
    sourceStatus('inventory',inventory,inventoryPage?.resources?.length ?? 0),
    sourceStatus('analytics',analytics,analyticsPage?.observations.length ?? 0,analyticsPage?.error),
    sourceStatus('billing',billing,billingPoints.length)
  ]
  const error = sources.find(source => source.error)?.error
  const storagePoints = storage.status === 'fulfilled' ? storage.value : []
  const bandwidthPoints = bandwidth.status === 'fulfilled' ? bandwidth.value : []
  sources.push(r2SnapshotSource('r2-storage',storage,now),r2SnapshotSource('r2-bandwidth',bandwidth,now))
  let allowanceRetryAt = 0
  let refreshedLimits: readonly string[] = []
  let cloudflareWorkersAllowanceCheckedAt: string | undefined
  let cloudflareWorkersAllowanceForecast: CollectionPage['cloudflareWorkersAllowanceForecast']
  const candidate = billing.status === 'fulfilled' ? billing.value.workersAllowance : undefined
  if (candidate) {
    try {
      const evidence = await readCloudflareWorkersSubscription(manifest,values,candidate.subscriptionId,now,fetcher)
      if (evidence.state !== 'unverified') {
        const receipt = instant(receivedAt?.() ?? now,true)
        if (receipt >= now) {
          if (evidence.state === 'ineligible') refreshedLimits = candidate.ineligibleLimitIds
          if (evidence.state === 'confirmed' && receipt < evidence.subscription.periodEnd) {
            const confirmed = candidate.confirm(evidence.subscription,receipt)
            billingPoints = confirmed.observations
            cloudflareWorkersAllowanceForecast = confirmed.forecast
            refreshedLimits = billingPoints.filter(point => point.kind === 'limit').map(point => point.metricId)
          }
          if (refreshedLimits.length) cloudflareWorkersAllowanceCheckedAt = receipt
        }
      }
      const available = billingPoints.some(point => point.kind === 'limit')
      sources.push({id:cloudflareWorkersAllowanceSource,status:available?'available':'no_data'})
    } catch(cause) {
      const error = cause instanceof ProviderError ? cause : new ProviderError('upstream_error')
      sources.push({id:cloudflareWorkersAllowanceSource,status:'unavailable',error:error.code})
      allowanceRetryAt = error.retryAt ?? 0
    }
  }
  const dailyUsage = billing.status === 'fulfilled' ? billing.value.dailyUsage : []
  const cloudflareDailyMeterBlock = billing.status === 'fulfilled' ? billing.value.cloudflareDailyMeterBlock : undefined
  const refreshedCycleMeters = billing.status === 'fulfilled' ? billing.value.refreshedCycleMeterIds : []
  const billingOmissions = billing.status === 'fulfilled' ? billing.value.cloudflareBillingOmissions : undefined
  const refreshResourceMetrics: NonNullable<CollectionPage['refreshResourceMetrics']>[number][] = []
  if (refreshedCycleMeters.length) refreshResourceMetrics.push({resourceId:'account/billing-period',descendants:true,metricIds:refreshedCycleMeters})
  const ambiguousAnchors = new Set((billingOmissions?.charges ?? []).filter(row=>!row.chargePeriodStart).map(row=>row.billingPeriodStart))
  if (ambiguousAnchors.size) {
    const metricIds = cloudflareBillingMetricKeys.filter(metric=>metric.endsWith('_billed_usage_cost')).map(metric=>manifest.id+'.'+metric)
    refreshResourceMetrics.push({resourceId:'account',metricIds})
    for (const anchor of ambiguousAnchors) if (anchor) {
      refreshResourceMetrics.push({resourceId:'account/billing-period/' + anchor,metricIds})
    }
  }
  if (cloudflareWorkersAllowanceCheckedAt) refreshResourceMetrics.push({resourceId:'account',descendants:true,metricIds:refreshedLimits})
  return {
    ...inventoryPage,
    observations:[
      ...(inventoryPage?.observations ?? []),
      ...(analyticsPage?.observations ?? []),
      ...billingPoints,
      ...storagePoints,
      ...bandwidthPoints
    ],
    sources,
    ...(dailyUsage.length && {historicalObservations:dailyUsage}),
    ...(cloudflareDailyMeterBlock && {cloudflareDailyMeterBlock}),
    costObservations:billing.status === 'fulfilled' ? billing.value.daily : [],
    ...(billingOmissions && {cloudflareBillingOmissions:billingOmissions}),
    retryAt:Math.max(retryAtFor(inventory,analytics,billing) ?? 0,allowanceRetryAt) || undefined,
    refreshMetricIds:cloudflareAccountMetricIds,
    ...(cloudflareWorkersAllowanceForecast && {cloudflareWorkersAllowanceForecast}),
    ...(cloudflareWorkersAllowanceCheckedAt && {cloudflareWorkersAllowanceCheckedAt}),
    ...(refreshResourceMetrics.length && {refreshResourceMetrics}),
    ...(error === undefined ? {} : {error})
  }
}
