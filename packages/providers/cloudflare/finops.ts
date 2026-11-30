import {
  decimal, JsonNumber, object, previousUtcDay, ProviderError,
  type Endpoint, type ProviderObservation
} from '../../plugin-sdk/src/index.ts'
import {observations, type RawMetric, type ReadContext} from '../src/collectors.ts'
import {cloudflareBillingMetricKeys} from './billing.ts'

export const cloudflareAnalyticsEndpoint: Endpoint = {
  auth:'bearer',
  path:'/client/v4/graphql',
  graphql:{
    operationName:'AccountUsage',
    variables:['accountId','dayFrom','dayTo','timeFrom','timeTo'],
    query:`query AccountUsage($accountId: string!, $dayFrom: Date!, $dayTo: Date!, $timeFrom: Time!, $timeTo: Time!) {
      viewer {
        accounts(filter: {accountTag: $accountId}) {
          accountTag
          workers: workersInvocationsAdaptive(limit: 1, filter: {datetime_geq: $timeFrom, datetime_lt: $timeTo}) {
            sum { requests cpuTimeUs errors subrequests }
            avg { sampleInterval }
          }
          d1: d1AnalyticsAdaptiveGroups(limit: 1, filter: {date_geq: $dayFrom, date_lt: $dayTo}) {
            sum { rowsRead rowsWritten readQueries writeQueries }
            avg { sampleInterval }
          }
          r2: r2OperationsAdaptiveGroups(limit: 1, filter: {datetime_geq: $timeFrom, datetime_lt: $timeTo}) {
            sum { requests }
          }
          r2Standard: r2OperationsAdaptiveGroups(limit: 128, filter: {
            datetime_geq: $timeFrom, datetime_lt: $timeTo, storageClass: "Standard", actionStatus: "success"
          }) {
            dimensions { actionType }
            sum { requests }
          }
          kv: kvOperationsAdaptiveGroups(limit: 5, filter: {date_geq: $dayFrom, date_lt: $dayTo}) {
            dimensions { actionType }
            sum { requests }
          }
        }
      }
    }`
  }
}

const workers = {requests:'workers_analytics_requests',cpuTimeUs:'workers_analytics_cpu_ms',
  errors:'workers_analytics_errors',subrequests:'workers_analytics_subrequests'}
const d1 = {rowsRead:'d1_analytics_rows_read',rowsWritten:'d1_analytics_rows_written',
  readQueries:'d1_analytics_read_queries',writeQueries:'d1_analytics_write_queries'}
const r2 = {requests:'r2_analytics_operations'}
const r2StandardMetrics = ['r2_standard_class_a_analytics','r2_standard_class_b_analytics'] as const
// Cloudflare lists these actions in the R2 pricing reference. Metrics cover only successful reports
// for known operations; other responses can be chargeable and analytics may be sampled.
const r2StandardActions = [
  new Set([
    'ListBuckets','PutBucket','ListObjects','PutObject','CopyObject','CompleteMultipartUpload','CreateMultipartUpload',
    'LifecycleStorageTierTransition','ListMultipartUploads','UploadPart','UploadPartCopy','ListParts',
    'PutBucketEncryption','PutBucketCors','PutBucketLifecycleConfiguration'
  ]),
  new Set([
    'HeadBucket','HeadObject','GetObject','UsageSummary','GetBucketEncryption','GetBucketLocation',
    'GetBucketCors','GetBucketLifecycleConfiguration'
  ])
]
const kv = {
  read:'kv_analytics_reads', write:'kv_analytics_writes',
  delete:'kv_analytics_deletes', list:'kv_analytics_lists'
}
export const cloudflareAccountMetricIds = [
  ...Object.values(workers), ...Object.values(d1), ...Object.values(r2), ...r2StandardMetrics,
  ...Object.values(kv), ...cloudflareBillingMetricKeys
].map(key => 'cloudflare.' + key)

function numeric(value: unknown, integer = false) {
  if (!(value instanceof JsonNumber)) throw new ProviderError('invalid_response')
  return decimal(value,integer)
}

function groupMetrics(value: unknown, fields: Record<string,string>): RawMetric[] {
  if (!Array.isArray(value) || value.length > 1) throw new ProviderError('invalid_response')
  if (value.length === 0) return []
  const sum = object(object(value[0]).sum)
  if (!Object.keys(fields).some(field => Object.hasOwn(sum,field))) throw new ProviderError('invalid_response')
  return Object.entries(fields).flatMap(([field,key]): RawMetric[] => {
    if (sum[field] == null) return []
    const number = numeric(sum[field],true)
    return [[key,field === 'cpuTimeUs' ? decimal(number + 'e-3') : number]]
  })
}

function receipt(value: unknown): {data: Record<string,unknown>; errors: boolean} {
  const result = object(value)
  if ('errors' in result && result.errors !== null && !Array.isArray(result.errors)) {
    throw new ProviderError('invalid_response')
  }
  return {data:object(result.data),errors:Boolean((result.errors as unknown[] | undefined)?.length)}
}

function quality(value: unknown): ProviderObservation['quality'] {
  if (Array.isArray(value) && value.length) {
    const row = object(value[0])
    const sampleInterval = row.avg == null ? undefined : object(row.avg).sampleInterval
    if (sampleInterval != null && numeric(sampleInterval) === '1') return 'actual'
  }
  return 'estimated'
}

function kvMetrics(value: unknown): RawMetric[] {
  if (!Array.isArray(value) || value.length >= 5) throw new ProviderError('invalid_response')
  const seen = new Set<string>()
  const result: RawMetric[] = []
  for (const entry of value) {
    const row = object(entry)
    const action = object(row.dimensions).actionType
    if (typeof action !== 'string' || !Object.hasOwn(kv,action) || seen.has(action)) throw new ProviderError('invalid_response')
    seen.add(action)
    result.push([kv[action as keyof typeof kv],numeric(object(row.sum).requests,true)])
  }
  return result
}

function r2StandardOperations(value: unknown): RawMetric[] {
  if (!Array.isArray(value) || value.length >= 128) throw new ProviderError('invalid_response')
  const seen = new Set<string>()
  const totals = new Map<number,bigint>()
  for (const entry of value) {
    const row = object(entry)
    const action = object(row.dimensions).actionType
    if (typeof action !== 'string' || seen.has(action)) throw new ProviderError('invalid_response')
    seen.add(action)
    const actionClass = r2StandardActions.findIndex(set => set.has(action))
    if (actionClass === -1) continue
    const count = BigInt(numeric(object(row.sum).requests,true))
    totals.set(actionClass,(totals.get(actionClass) ?? 0n) + count)
  }
  return r2StandardMetrics.flatMap((metric,index) =>
    totals.has(index) ? [[metric,String(totals.get(index))] as const] : [])
}

export function cloudflareAnalytics(value: unknown, accountId: string, ctx: ReadContext) {
  const response = receipt(value)
  const accounts = object(response.data.viewer).accounts
  if (!Array.isArray(accounts) || accounts.length !== 1) throw new ProviderError('invalid_response')
  const account = object(accounts[0])
  if (typeof account.accountTag !== 'string' || account.accountTag.toLowerCase() !== accountId.toLowerCase()) {
    throw new ProviderError('invalid_response')
  }
  let error = response.errors
  const points: ProviderObservation[] = []
  const window = previousUtcDay(ctx.asOf)
  function decode(read: () => RawMetric[], sample: unknown) {
    try {
      const metrics = read()
      const accuracy = quality(sample)
      if (metrics.length) points.push(...observations(ctx,metrics).map(p => ({
        ...p, ...window, quality:accuracy, completeness:'unknown' as const
      })))
    } catch (cause) {
      if (!(cause instanceof ProviderError)) throw cause
      error = true
    }
  }
  decode(() => groupMetrics(account.workers,workers),account.workers)
  decode(() => groupMetrics(account.d1,d1),account.d1)
  decode(() => groupMetrics(account.r2,r2),undefined)
  if (account.r2Standard !== undefined) decode(() => r2StandardOperations(account.r2Standard),undefined)
  decode(() => kvMetrics(account.kv),undefined)
  return {observations:points,...(error ? {error:'invalid_response' as const} : {})}
}
