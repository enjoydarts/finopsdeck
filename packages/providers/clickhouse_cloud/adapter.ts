import {
  combineDecimals, createProviderHttp, decimal, instant, JsonNumber, object, previousUtcDay,
  ProviderError, validateCredentials, type CollectionPage, type CollectionResource, type CollectionSource,
  type Endpoint, type Manifest
} from '../../plugin-sdk/src/index.ts'
import {observations, type Adapter, type RawMetric} from '../src/collectors.ts'
import {dimensionId, nonnegative} from '../src/usage-quantities.ts'
import {creditBalanceMetrics, entityCostMetrics, entityMeterMetrics, inferenceUsageCostMetrics, usageCostMetrics} from './metrics.ts'

export {clickHouseCloudConnectionGuide} from './guide.ts'

const uuidPattern = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i
const organizationPath = '/v1/organizations/{organizationId}/'
const usageEndpoint = {
  auth:'clickhouse-cloud',path:organizationPath + 'usageCost',window:'previous_utc_day_inclusive_dates_from_to'
} as const satisfies Endpoint
const inferenceEndpoint = {...usageEndpoint,path:organizationPath + 'inferenceUsageCost'}
const balanceEndpoint = {auth:usageEndpoint.auth,path:organizationPath + 'creditBalances'} as const

type Report = {metrics: RawMetric[]; resources: CollectionResource[]}
type Day = ReturnType<typeof previousUtcDay> & {reportedDate:string}

function uuid(value: unknown) {
  if (typeof value !== 'string' || !uuidPattern.test(value)) throw new ProviderError('invalid_response')
  return value.toLowerCase()
}

function label(value: unknown, fallback?: string): string {
  if ((value == null || value === '') && fallback !== undefined) return fallback
  if (typeof value !== 'string' || !value.trim() || value.length > 1024 || /[\x00-\x1f\x7f]/.test(value) || !value.isWellFormed()) {
    throw new ProviderError('invalid_response')
  }
  return value
}

function quantity(value: unknown) {
  if (!(value instanceof JsonNumber)) throw new ProviderError('invalid_response')
  return nonnegative(value)
}

function unpaginatedRows(payload: Record<string,unknown>, field: 'costs' | 'balances') {
  if (decimal(payload.status,true) !== '200') throw new ProviderError('invalid_response')
  const result = object(payload.result)
  const items = result[field]
  if (!Array.isArray(items)) throw new ProviderError('invalid_response')
  for (const container of [payload,result]) {
    if (['next','nextCursor','nextPageToken','nextLink','pagination'].some(key => container[key] != null) ||
      (container.hasMore !== undefined && container.hasMore !== false) ||
      (container.totalCount !== undefined && decimal(container.totalCount,true) !== String(items.length))) {
      throw new ProviderError('invalid_response')
    }
  }
  return {result, rows:items.map(object)}
}

function requireTotal(total: string, values: readonly string[]) {
  const sum = decimal(values.reduce((amount,value) => combineDecimals(amount,value,'add'),'0'))
  if (total === sum) return
  const expected = Number(total)
  const actual = Number(sum)
  // The API serializes floating-point sums. Allow representation error while retaining original amounts.
  if (!values.length || (expected === 0) !== (actual === 0) ||
    Math.abs(expected - actual) > Math.max(expected,actual) * Number.EPSILON * (values.length + 1)) {
    throw new ProviderError('invalid_response')
  }
}

function periodDetails(row: Record<string,unknown>, day: Day) {
  if (row.date !== day.reportedDate || typeof row.locked !== 'boolean') throw new ProviderError('invalid_response')
  return {...day,quality:row.locked ? 'actual' : 'estimated'} as const
}

function usageReport(payload: Record<string,unknown>, day: Day): Report {
  const {result,rows} = unpaginatedRows(payload,'costs')
  const grandTotal = quantity(result.grandTotalCHC)
  const metrics: RawMetric[] = []
  const resources: CollectionResource[] = []
  const totals: string[] = []
  const seen = new Set<string>()
  let locked = true
  for (const row of rows) {
    const type = row.entityType
    if (type !== 'datawarehouse' && type !== 'service' && type !== 'clickpipe') throw new ProviderError('invalid_response')
    const entityId = uuid(row.entityId)
    const warehouseId = uuid(row.dataWarehouseId)
    const serviceId = row.serviceId == null ? undefined : uuid(row.serviceId)
    if (type === 'datawarehouse' ? (entityId !== warehouseId || serviceId !== undefined) :
      !serviceId || (type === 'service' && entityId !== serviceId)) throw new ProviderError('invalid_response')
    const key = type + '/' + entityId
    if (seen.has(key)) throw new ProviderError('invalid_response')
    seen.add(key)
    const warehouseResource = dimensionId('warehouse',warehouseId)
    const serviceResource = serviceId ? dimensionId(warehouseResource + '/service',serviceId) : warehouseResource
    const resourceId = type === 'clickpipe' ? dimensionId(serviceResource + '/clickpipe',entityId) : serviceResource
    const details = {...periodDetails(row,day),resourceId}
    const amount = quantity(row.totalCHC)
    const meters = object(row.metrics)
    locked &&= row.locked === true
    totals.push(amount)
    metrics.push([entityCostMetrics[type],amount,details])
    resources.push({id:resourceId,name:label(row.entityName,entityId)})
    for (const [field,[metric,entityTypes]] of Object.entries(entityMeterMetrics)) {
      const meter = meters[field]
      if (meter !== undefined && entityTypes.some(entityType => entityType === type)) {
        metrics.push([metric,quantity(meter),details])
      }
    }
  }
  requireTotal(grandTotal,totals)
  if (rows.length) metrics.unshift(['daily_usage_cost',grandTotal,{...day,quality:locked ? 'actual' : 'estimated'}])
  return {metrics,resources}
}

function inferenceReport(payload: Record<string,unknown>, day: Day): Report {
  const {result,rows} = unpaginatedRows(payload,'costs')
  const grandTotal = quantity(result.grandTotalCHC)
  const metrics: RawMetric[] = []
  const resources = new Map<string,string>()
  const totals: string[] = []
  let locked = true
  for (const row of rows) {
    const provider = label(row.provider)
    const model = label(row.model)
    const name = `${label(row.modelName,model)} (${provider})`
    const modelId = dimensionId('model',provider,model)
    if (resources.has(modelId) || !Array.isArray(row.metrics)) throw new ProviderError('invalid_response')
    resources.set(modelId,name)
    const period = periodDetails(row,day)
    const amount = quantity(row.totalCHC)
    locked &&= row.locked === true
    totals.push(amount)
    metrics.push(['daily_model_usage_cost',amount,{...period,resourceId:modelId}])
    const meterTotals: string[] = []
    for (const record of row.metrics) {
      const meter = object(record)
      const meterName = label(meter.metric)
      const resourceId = dimensionId(modelId + '/meter',meterName)
      if (resources.has(resourceId)) throw new ProviderError('invalid_response')
      resources.set(resourceId,`${name} / ${meterName}`)
      const details = {...period,resourceId}
      const cost = quantity(meter.totalCHC)
      const tokens = quantity(meter.tokensMillions)
      const price = quantity(meter.pricePerMillionTokensCHC)
      if (tokens === '0' && price !== '0') throw new ProviderError('invalid_response')
      meterTotals.push(cost)
      metrics.push(['daily_inference_meter_cost',cost,details],
        ['daily_inference_tokens',tokens,details],['inference_price_per_million_tokens',price,details])
    }
    requireTotal(amount,meterTotals)
  }
  requireTotal(grandTotal,totals)
  if (rows.length) metrics.unshift(['daily_inference_usage_cost',grandTotal,{...day,quality:locked ? 'actual' : 'estimated'}])
  return {metrics,resources:Array.from(resources,([id,name]) => ({id,name}))}
}

function balanceReport(payload: Record<string,unknown>): Report {
  const {result,rows} = unpaginatedRows(payload,'balances')
  const grandTotal = quantity(result.totalRemainingCredits)
  const metrics: RawMetric[] = [['current_remaining_credits',grandTotal]]
  const resources = new Map<string,string>()
  const totals: string[] = []
  for (const row of rows) {
    const id = uuid(row.id)
    const type = row.type
    const resourceId = dimensionId('credit-balance',id)
    const periodStart = instant(row.startDate)
    const periodEnd = instant(row.expirationDate)
    const remaining = quantity(row.remainingCredits)
    if (resources.has(resourceId) || (type !== 'prepaid' && type !== 'trial') || remaining === '0' ||
      Date.parse(periodStart) >= Date.parse(periodEnd)) throw new ProviderError('invalid_response')
    resources.set(resourceId,`${type} / ${id}`)
    const granted = quantity(row.totalAmount)
    const spent = quantity(row.amountSpent)
    totals.push(remaining)
    const details = {resourceId,periodStart,periodEnd}
    metrics.push(['credit_balance_remaining',remaining,details],['credit_balance_granted',granted,details],['credit_balance_spent',spent,details])
  }
  requireTotal(grandTotal,totals)
  return {metrics,resources:Array.from(resources,([id,name]) => ({id,name}))}
}

export const clickHouseCloudAdapter: Adapter = {
  ...usageEndpoint,history:'day',
  resourceId:credentials => 'organization/' + credentials.organizationId?.toLowerCase(),
  decode(payload,ctx) {
    const day = previousUtcDay(ctx.asOf)
    return usageReport(payload,{...day,reportedDate:day.periodStart.slice(0,10)}).metrics
  }
}

export async function collectClickHouseCloudBilling(
  manifest: Manifest, credentials: Record<string,string>, now: string, fetcher: typeof fetch, date?: string
): Promise<CollectionPage> {
  validateCredentials(manifest,credentials)
  const asOf = instant(now,true)
  const period = date === undefined ? previousUtcDay(asOf) : (() => {
    const periodStart = instant(date + 'T00:00:00Z',true)
    return {periodStart,periodEnd:new Date(Date.parse(periodStart) + 86_400_000).toISOString()}
  })()
  if (Date.parse(period.periodEnd) > Date.parse(asOf)) throw new ProviderError('invalid_timestamp')
  const day = {...period,reportedDate:period.periodStart.slice(0,10)}
  const context = {manifest,asOf,resourceId:clickHouseCloudAdapter.resourceId!(credentials)}
  let requestsLeft = manifest.jobs[0]!.maxRequests

  async function collectSource(id: string, endpoint: Endpoint, metricIds: readonly string[],
    decode: (payload: Record<string,unknown>) => Report) {
    try {
      if (requestsLeft-- <= 0) throw new ProviderError('response_too_large')
      const payload = object(await createProviderHttp(manifest,endpoint,credentials,fetcher,undefined,day.periodEnd).get())
      const sourceContext = id === 'credit_balances' ? {...context,asOf:new Date(Date.now()).toISOString()} : context
      const {metrics,resources} = decode(payload)
      const points = metrics.length ? observations(sourceContext,metrics) : []
      const source: CollectionSource = {id,status:points.length ? 'available' : 'no_data'}
      return {source,points,resources,metricIds}
    } catch (cause) {
      if (!(cause instanceof ProviderError)) throw cause
      const error = cause.httpStatus === 400 ? new ProviderError('invalid_response',undefined,cause.httpStatus) : cause
      const source: CollectionSource = {id,status:'unavailable',error:error.code}
      return {source,error,points:[],resources:[],metricIds:[]}
    }
  }

  const usage = collectSource('usage_cost',usageEndpoint,usageCostMetrics,payload => usageReport(payload,day))
  const inference = collectSource('inference_usage_cost',inferenceEndpoint,inferenceUsageCostMetrics,payload => inferenceReport(payload,day))
  const results = await Promise.all(date === undefined ?
    [usage,inference,collectSource('credit_balances',balanceEndpoint,creditBalanceMetrics,balanceReport)] : [usage,inference])
  const points = results.flatMap(report => report.points)
  const sources = results.map(report => report.source)
  const failures = results.flatMap(report => report.error ? [report.error] : [])
  const error = failures.find(failure => failure.code === 'rate_limited') ?? failures.find(failure => failure.code === 'timeout' ||
    (failure.code === 'upstream_error' && (failure.httpStatus === undefined || failure.httpStatus >= 500))) ?? failures[0]
  const retryAt = Math.max(0,...failures.map(failure => failure.retryAt ?? 0))
  if (error && failures.length === results.length) throw new ProviderError(error.code,retryAt || undefined,error.httpStatus,sources)
  return {observations:points,resources:results.flatMap(report => report.resources),sources,
    refreshMetricIds:results.flatMap(report => report.metricIds.map(id => manifest.id + '.' + id)),
    ...(error ? {error:error.code} : {}),...(retryAt ? {retryAt} : {})}
}
