import {
  combineDecimals, currency, decimal, instant, JsonNumber, object, previousUtcDay, ProviderError,
  type Endpoint, type ProviderObservation
} from '../../plugin-sdk/src/index.ts'
import {observations, type RawMetric, type ReadContext} from '../src/collectors.ts'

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
            sum { requests cpuTimeUs }
            avg { sampleInterval }
          }
          d1: d1AnalyticsAdaptiveGroups(limit: 1, filter: {date_geq: $dayFrom, date_lt: $dayTo}) {
            sum { rowsRead rowsWritten }
            avg { sampleInterval }
          }
          r2: r2OperationsAdaptiveGroups(limit: 1, filter: {datetime_geq: $timeFrom, datetime_lt: $timeTo}) {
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

export const cloudflareBillingEndpoint: Endpoint = {
  auth:'bearer',
  path:'/client/v4/accounts/{accountId}/billable-usage'
}

const workers = {requests:'workers_analytics_requests',cpuTimeUs:'workers_analytics_cpu_ms'}
const d1 = {rowsRead:'d1_analytics_rows_read',rowsWritten:'d1_analytics_rows_written'}
const r2 = {requests:'r2_analytics_operations'}
const kv = {
  read:'kv_analytics_reads', write:'kv_analytics_writes',
  delete:'kv_analytics_deletes', list:'kv_analytics_lists'
}
const billingCost = 'current_period_billed_usage_cost'

export const cloudflareAccountMetricIds = [
  ...Object.values(workers), ...Object.values(d1), ...Object.values(r2), ...Object.values(kv), billingCost
].map(key => 'cloudflare.' + key)

function numeric(value: unknown, integer = false) {
  if (!(value instanceof JsonNumber)) throw new ProviderError('invalid_response')
  return decimal(value,integer)
}

function groupMetrics(value: unknown, fields: Record<string,string>): RawMetric[] {
  if (!Array.isArray(value) || value.length > 1) throw new ProviderError('invalid_response')
  if (value.length === 0) return []
  const sum = object(object(value[0]).sum)
  return Object.entries(fields).map(([field,key]) => {
    const number = numeric(sum[field],true)
    return [key,field === 'cpuTimeUs' ? decimal(number + 'e-3') : number]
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
    if (row.avg !== undefined && numeric(object(row.avg).sampleInterval) === '1') return 'actual'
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
  decode(() => kvMetrics(account.kv),undefined)
  return {observations:points,...(error ? {error:'invalid_response' as const} : {})}
}

export function cloudflareBillableUsage(value: unknown, accountId: string, ctx: ReadContext): ProviderObservation[] {
  const payload = object(value)
  if (payload.success !== true || !Array.isArray(payload.errors) || payload.errors.length || !Array.isArray(payload.result)) {
    throw new ProviderError('invalid_response')
  }
  if (!payload.result.length) return []

  let periodStart: string | undefined
  const totals = new Map<string,string>()
  for (const entry of payload.result) {
    const row = object(entry)
    if (row.ChargeCategory !== 'Usage' || typeof row.BillingAccountId !== 'string' ||
      row.BillingAccountId.toLowerCase() !== accountId.toLowerCase()) throw new ProviderError('invalid_response')
    const start = instant(row.BillingPeriodStart)
    const chargeStart = instant(row.ChargePeriodStart)
    const chargeEnd = instant(row.ChargePeriodEnd)
    if ((periodStart !== undefined && start !== periodStart) ||
      chargeStart < start || chargeStart > ctx.asOf || chargeEnd <= chargeStart) throw new ProviderError('invalid_response')
    periodStart = start
    const curr = currency(row.BillingCurrency)
    const amount = numeric(row.BilledCost)
    totals.set(curr,combineDecimals(totals.get(curr) ?? '0',amount,'add'))
  }
  const points: RawMetric[] = [...totals].map(([curr,amount]) => [billingCost,amount,{currency:curr,periodStart}])
  return observations(ctx,points).map(point => ({...point,completeness:'unknown'}))
}
