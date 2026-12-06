import {
  createProviderHttp, currency, decimal, instant, JsonNumber, object, previousUtcDay, ProviderError, validateCredentials,
  type CollectionPage, type CollectionResource, type CollectionSource, type Manifest, type ProviderObservation, type WithdrawnCost
} from '../../plugin-sdk/src/index.ts'
import {observations, type RawMetric, type ReadContext} from '../src/collectors.ts'
import {posthogBillingPath, posthogOrigins, readPosthogSpend} from './adapter.ts'
import {readPosthogNativeUsage} from './native-usage.ts'
import {readPosthogDailyUsage} from './daily-usage.ts'

const invoicePageLimit = 4
const projectPageLimit = 8
const projectUsagePageLimit = 5
const projectUsagePageSize = 200
const pageSize = 100
const invoiceStatuses = new Set(['open','paid','uncollectible','void'])
const identifierPattern = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/
const money = {currency:'USD'} as const
const seriesRoute = 'spend/timeseries/'
const usageSeriesRoute = 'usage/timeseries/'
const nativeUsageCursor = 'posthog:native-usage'
const sourceMetrics = {
  invoices:['invoice_total','invoice_amount_due','invoice_amount_paid'],
  current_spend:['current_period_spend','current_period_spend_after_discount'],
  limits:['product_spend','product_spend_limit','product_next_period_spend_limit'],
  projects:[],
  daily_spend:['daily_spend'],
  project_spend:['daily_project_spend'],
  daily_usage:[],
  project_usage:[],
  native_usage:['native_product_usage','native_product_usage_limit']
} as const

type BillingRoute = 'spend/' | 'limits/' | 'projects/' | 'invoices/' | 'usage/' | 'products/' | typeof seriesRoute | typeof usageSeriesRoute
type Read = ReturnType<typeof billingReader>
type SourceId = keyof typeof sourceMetrics

function billingReader(manifest: Manifest, credentials: Record<string,string>, now: string, fetcher: typeof fetch) {
  validateCredentials(manifest,credentials)
  const region = credentials.region
  if (region !== 'us' && region !== 'eu') throw new ProviderError('invalid_credentials')
  const organization = credentials.organizationUuid!.toLowerCase()
  const origin = posthogOrigins[region]
  const basePath = posthogBillingPath.replace('{organizationUuid}',organization)
  const account = {resourceId:'organization/' + organization, billingAccountId:region + '/' + organization}
  const values = {...credentials,organizationUuid:organization}
  let remaining = manifest.jobs[0]!.maxRequests
  return {
    ...account,origin,basePath,
    get remaining() { return remaining },
    async get(route: BillingRoute, params?: URLSearchParams) {
      if (remaining-- <= 0) throw new ProviderError('upstream_error')
      const path = basePath + route + (params ? '?' + params.toString() : '')
      const http = createProviderHttp(manifest,{path,origin,auth:'bearer'},values,fetcher,undefined,now)
      return object(await http.get())
    }
  }
}

function entries(payload: Record<string,unknown>, limit?: number): unknown[] {
  if (!Array.isArray(payload.results) || (limit !== undefined && payload.results.length > limit)) {
    throw new ProviderError('invalid_response')
  }
  return payload.results
}

function pageCursor(value: unknown, expected: URL, invoicePageSize?: number) {
  if (value === null) return undefined
  if (typeof value !== 'string' || !value.length || value.length > 4096) throw new ProviderError('invalid_response')
  const next = URL.parse(value,expected)
  if (!next || next.origin !== expected.origin || next.pathname !== expected.pathname ||
    next.username || next.password || next.hash) throw new ProviderError('invalid_response')
  const [cursor, ...duplicates] = next.searchParams.getAll('cursor')
  if (!cursor || cursor.length > 512 || duplicates.length || /[\x00-\x1f\x7f]/.test(cursor)) throw new ProviderError('invalid_response')
  if (invoicePageSize !== undefined) {
    // Invoice pagination must keep the original unfiltered query and page size.
    const limits = next.searchParams.getAll('limit')
    if (limits.length > 1 || (limits.length && limits[0] !== String(invoicePageSize)) ||
      [...next.searchParams.keys()].some(key => key !== 'cursor' && key !== 'limit')) {
      throw new ProviderError('invalid_response')
    }
  }
  return cursor
}

async function readPages(
  reader: Read, route: 'invoices/' | typeof seriesRoute | typeof usageSeriesRoute, query: Record<string,string>, maxPages: number,
  rowsPerPage = pageSize
) {
  const expected = new URL(reader.basePath + route,reader.origin)
  const params = new URLSearchParams({...query,limit:String(rowsPerPage)})
  const rows: unknown[] = []
  const seen = new Set<string>()
  let expectedCount: bigint | undefined
  for (let page = 0; page < maxPages; page++) {
    const response = await reader.get(route,params)
    const results = entries(response,rowsPerPage)
    rows.push(...results)
    const cursor = pageCursor(response.next,expected,route === 'invoices/' ? rowsPerPage : undefined)
    if (route !== 'invoices/') {
      const count = BigInt(decimal(response.count,true))
      expectedCount ??= count
      const collected = BigInt(rows.length)
      const complete = cursor === undefined
      if (count !== expectedCount || collected > count || complete !== (collected === count)) {
        throw new ProviderError('invalid_response')
      }
      if (route === usageSeriesRoute && count > BigInt(maxPages * rowsPerPage)) {
        throw new ProviderError('response_too_large')
      }
    }
    if (cursor === undefined) return rows
    if (seen.has(cursor) || !results.length) throw new ProviderError('invalid_response')
    seen.add(cursor)
    params.set('cursor',cursor)
  }
  throw new ProviderError(route === usageSeriesRoute ? 'response_too_large' : 'upstream_error')
}

async function readUnpagedSeries(reader: Read, route: typeof seriesRoute | typeof usageSeriesRoute,
  query: Record<string,string>, maxRows: number) {
  const response = await reader.get(route,new URLSearchParams(query))
  const rows = entries(response,maxRows)
  if (response.next !== null || decimal(response.count,true) !== String(rows.length)) throw new ProviderError('invalid_response')
  return rows
}

function identifier(value: unknown) {
  if (typeof value !== 'string' || !identifierPattern.test(value)) throw new ProviderError('invalid_response')
  return value
}

function resourceName(value: unknown, fallback: string) {
  if (value === null) return fallback
  if (typeof value !== 'string' || !value.trim() || value.length > 512 || /[\x00-\x1f\x7f]/.test(value)) {
    throw new ProviderError('invalid_response')
  }
  return value
}

function projectId(value: unknown): string {
  const id = value instanceof JsonNumber ? decimal(value,true) : value
  if (typeof id !== 'string' || !/^[1-9]\d{0,18}$/.test(id)) throw new ProviderError('invalid_response')
  return 'project/' + id
}

function readInvoices(rows: unknown[], billingAccountId: string, observedAt: string) {
  const metrics: RawMetric[] = []
  const withdrawnCosts: WithdrawnCost[] = []
  const resources: CollectionResource[] = []
  const seen = new Set<string>()
  for (const entry of rows) {
    const row = object(entry)
    const resourceId = 'invoice/' + identifier(row.id)
    if (seen.has(resourceId) || typeof row.status !== 'string' || !invoiceStatuses.has(row.status)) {
      throw new ProviderError('invalid_response')
    }
    seen.add(resourceId)
    if (row.status === 'void') {
      withdrawnCosts.push({metricId:'posthog.invoice_total',resourceId,observedAt,billingAccountId})
      continue
    }
    if (row.currency === null) continue
    const periodStart = instant(row.period_start)
    const periodEnd = instant(row.period_end)
    // Stripe can issue a one-off invoice with an empty service period.
    if (periodEnd < periodStart) throw new ProviderError('invalid_response')
    const chargePeriod = periodEnd > periodStart ? {periodStart,periodEnd} : {}
    const created = row.created == null ? undefined : instant(row.created)
    const details = {
      resourceId,currency:currency(row.currency),...chargePeriod,
      ...(created ? {reportedDate:created.slice(0,10)} : {})
    }
    const total = decimal(row.total)
    const totalMetric: RawMetric = ['invoice_total',total,{...details,costEvidence:{
      billingAccountId,billedCost:total,
      ...(periodEnd > periodStart ? {billingPeriodStart:periodStart,billingPeriodEnd:periodEnd} : {})
    }}]
    metrics.push(totalMetric)
    metrics.push(['invoice_amount_due',row.amount_due,details],['invoice_amount_paid',row.amount_paid,details])
    resources.push({id:resourceId,name:resourceName(row.number,String(row.id))})
  }
  return {metrics,resources,withdrawnCosts}
}

function readProductLimits(payload: Record<string,unknown>, now: string, spend?: NonNullable<RawMetric[2]>) {
  const metrics: RawMetric[] = []
  const resources: CollectionResource[] = []
  const seen = new Set<string>()
  const window = spend?.periodStart && spend.periodEnd && spend.periodStart <= now && now < spend.periodEnd
    ? {periodStart:spend.periodStart,periodEnd:spend.periodEnd} : {}
  for (const entry of entries(payload)) {
    const row = object(entry)
    const key = identifier(row.key)
    const resourceId = 'product/' + key
    if (seen.has(resourceId) || typeof row.reached !== 'boolean') throw new ProviderError('invalid_response')
    seen.add(resourceId)
    const current = {...window,resourceId,...money}
    if (row.spend_usd !== null) metrics.push(['product_spend',row.spend_usd,current])
    if (row.limit_usd !== null) metrics.push(['product_spend_limit',decimal(row.limit_usd,true),{...current,quotaLimitKind:'finite'}])
    if (row.next_period_limit_usd !== null) metrics.push(['product_next_period_spend_limit',decimal(row.next_period_limit_usd,true),{
      resourceId,...money,quotaLimitKind:'finite'
    }])
    resources.push({id:resourceId,name:key})
  }
  return {metrics,resources}
}

function readProjects(payload: Record<string,unknown>) {
  const rows = entries(payload)
  if (payload.next !== null || decimal(payload.count,true) !== String(rows.length)) throw new ProviderError('invalid_response')
  const seen = new Set<string>()
  return rows.map(entry => {
    const row = object(entry)
    const id = projectId(row.id)
    if (seen.has(id) || typeof row.deleted !== 'boolean') throw new ProviderError('invalid_response')
    seen.add(id)
    return {id,name:resourceName(row.name,id.slice('project/'.length))}
  })
}

function readDailySpend(
  rows: unknown[], periodStart: string, periodEnd: string, reader: Read, projects: boolean
): RawMetric[] {
  const reportedDate = periodStart.slice(0,10)
  const seen = new Set<string>()
  const metrics: RawMetric[] = []
  for (const entry of rows) {
    const row = object(entry)
    const breakdown = row.breakdown_type
    if (projects ? breakdown !== 'team' : breakdown != null || row.breakdown_value != null) {
      throw new ProviderError('invalid_response')
    }
    const resourceId = projects ? projectId(row.breakdown_value) : reader.resourceId
    if (seen.has(resourceId) || !Array.isArray(row.dates) || !Array.isArray(row.data) ||
      row.data.length !== row.dates.length || row.data.length > 1) {
      throw new ProviderError('invalid_response')
    }
    seen.add(resourceId)
    if (!row.dates.length) continue
    if (row.dates[0] !== reportedDate) throw new ProviderError('invalid_response')
    metrics.push([
      projects ? 'daily_project_spend' : 'daily_spend',row.data[0],
      {resourceId,...money,periodStart,periodEnd,reportedDate,costEvidence:{billingAccountId:reader.billingAccountId}}
    ])
  }
  return metrics
}

interface Report {
  source: CollectionSource & {id:SourceId}
  observations: ProviderObservation[]
  withdrawnCosts?: WithdrawnCost[]
  resources?: CollectionResource[]
  retryAt?: number
}

async function report(id: SourceId, ctx: ReadContext, read: Promise<{
  metrics:RawMetric[]; resources?:CollectionResource[]; withdrawnCosts?:WithdrawnCost[]
}>): Promise<Report> {
  try {
    const {metrics,resources,withdrawnCosts} = await read
    const points = metrics.length ? observations(ctx,metrics) : []
    const status = points.length || withdrawnCosts?.length || resources?.length ? 'available' : 'no_data'
    return {source:{id,status},observations:points,resources,withdrawnCosts}
  } catch (cause) {
    const error = cause instanceof ProviderError ? cause.code : 'upstream_error'
    return {source:{id,status:'unavailable',error},observations:[],retryAt:cause instanceof ProviderError ? cause.retryAt : undefined}
  }
}

async function readNativeReport(reader: Read, ctx: ReadContext) {
  const usage = await reader.get('usage/')
  return readPosthogNativeUsage(usage,await reader.get('products/'),ctx.asOf)
}

function billingPage(results: Report[], snapshot: boolean, continuation = false, nextCursor?: string): CollectionPage {
  const points = results.flatMap(result => result.observations)
  const withdrawnCosts = results.flatMap(result => result.withdrawnCosts ?? [])
  const sources = results.map(result => result.source)
  const error = sources.find(source => source.error)?.error
  const retryAt = Math.max(0,...results.map(result => result.retryAt ?? 0))
  if (!continuation && !nextCursor && sources.every(source => source.status === 'unavailable')) {
    throw new ProviderError(error ?? 'upstream_error',retryAt || undefined,undefined,sources)
  }

  const billingInventory = results.filter(result => ['invoices','limits','projects'].includes(result.source.id))
  const inventory = billingInventory.length && billingInventory.every(result => result.resources !== undefined)
    ? billingInventory.flatMap(result => result.resources ?? []) : undefined
  const nativeResources = results.find(result => result.source.id === 'native_usage')?.resources
  // Native names enrich the same product resources used by monetary limit readings.
  const resources = inventory || nativeResources
    ? [...new Map([...(inventory ?? []),...(nativeResources ?? [])].map(resource => [resource.id,resource])).values()]
    : undefined
  const refreshMetricIds = sources.flatMap(({id,status}) => status === 'unavailable'
    ? [] : sourceMetrics[id].map(metric => 'posthog.' + metric))
  return {
    observations:points,sources,
    ...(snapshot ? {refreshMetricIds} : {}),
    ...(withdrawnCosts.length ? {withdrawnCosts} : {}),
    ...(resources === undefined ? {} : {resources}),
    ...(nextCursor ? {nextCursor} : {}),
    ...(error === undefined ? {} : {error}),
    ...(retryAt ? {retryAt} : {})
  }
}

export async function collectPosthogBilling(
  manifest: Manifest, credentials: Record<string,string>, observedAt: string, fetcher: typeof fetch, date?: string, cursor?: string
): Promise<CollectionPage> {
  if (cursor !== undefined && (date !== undefined || cursor !== nativeUsageCursor)) throw new ProviderError('unsupported_cursor')
  const now = instant(observedAt,true)
  const reader = billingReader(manifest,credentials,now,fetcher)
  const ctx = {manifest,asOf:now,resourceId:reader.resourceId}
  if (cursor) return billingPage([await report('native_usage',ctx,readNativeReport(reader,ctx))],true,true)

  const periodStart = date === undefined ? previousUtcDay(now).periodStart : instant(date + 'T00:00:00Z',true)
  const periodEnd = new Date(Date.parse(periodStart) + 86_400_000).toISOString()
  if (periodEnd > now) throw new ProviderError('invalid_timestamp')
  const day = periodStart.slice(0,10)
  const dailyQuery = {start_date:day,end_date:day,interval:'day'}
  const currentSpend = reader.get('spend/').then(readPosthogSpend)
  const dailySpend = report('daily_spend',ctx,currentSpend.then(async () => {
    // The aggregate series alone accepts project-scoped keys. A whole-organization spend read
    // must succeed before this connection can label an unfiltered series as organization-wide.
    const rows = await readUnpagedSeries(reader,seriesRoute,dailyQuery,1)
    return {metrics:readDailySpend(rows,periodStart,periodEnd,reader,false)}
  }))
  const projects = report('project_spend',ctx,readPages(reader,seriesRoute,{...dailyQuery,breakdowns:'["team"]'},projectPageLimit)
    .then(rows => ({metrics:readDailySpend(rows,periodStart,periodEnd,reader,true)})))

  if (date !== undefined) {
    // The usage timeseries can silently narrow to projects visible to the key. Reuse the
    // whole-organization spend authorization before reading either native history dimension.
    const usageReady = currentSpend.then(({details}) => details.reportedDate !== undefined &&
      day <= details.reportedDate && details.reportedDate <= now.slice(0,10))
    const dailyUsage = report('daily_usage',ctx,usageReady.then(async ready => {
      if (!ready) return {metrics:[]}
      const rows = await readUnpagedSeries(reader,usageSeriesRoute,{...dailyQuery,breakdowns:'["type"]'},pageSize)
      return {metrics:readPosthogDailyUsage(rows,periodStart,periodEnd,false)}
    }))
    const projectUsage = report('project_usage',ctx,usageReady.then(async ready => {
      if (!ready) return {metrics:[]}
      const rows = await readPages(reader,usageSeriesRoute,{...dailyQuery,breakdowns:'["type","team"]'},
        projectUsagePageLimit,projectUsagePageSize)
      return {metrics:readPosthogDailyUsage(rows,periodStart,periodEnd,true)}
    }))
    return billingPage(await Promise.all([dailySpend,projects,dailyUsage,projectUsage]),false)
  }

  const snapshot = [
    report('invoices',ctx,readPages(reader,'invoices/',{},invoicePageLimit)
      .then(rows => readInvoices(rows,reader.billingAccountId,now))),
    report('current_spend',ctx,currentSpend.then(({metrics}) => ({metrics:metrics.map(([key,value,details]): RawMetric => [
      key,value,{...details,costEvidence:{billingAccountId:reader.billingAccountId}}
    ])}))),
    report('limits',ctx,Promise.all([reader.get('limits/'),currentSpend.catch(() => undefined)]).then(([response,spend]) =>
      readProductLimits(response,now,spend?.details))),
    report('projects',ctx,reader.get('projects/').then(payload => ({metrics:[],resources:readProjects(payload)})))
  ]
  const results = await Promise.all([...snapshot,dailySpend,projects])
  if (results.some(result => result.source.error === 'rate_limited')) return billingPage(results,true)
  // Keep the original invoice and project page limits within the per-invocation request budget.
  if (reader.remaining < 2) return billingPage(results,true,false,nativeUsageCursor)
  results.push(await report('native_usage',ctx,readNativeReport(reader,ctx)))
  return billingPage(results,true)
}
