import { combineDecimals, decimal, instant, object, previousUtcDay, ProviderError } from '../../plugin-sdk/src/index.ts'
import type { Adapter, RawMetric, ReadContext } from '../src/collectors.ts'
import { dimensionId, nonnegative } from '../src/usage-quantities.ts'
import { runpodAmounts, runpodResources } from '../expansion/cloud-next/definitions.ts'

const usd = {currency:'USD'} as const
const daily = {auth:'bearer',window:'previous_utc_day_start_end_time_camel',history:'day',allowEmpty:true} as const

function matchesBoundary(value:unknown, expected:string) {
  // instant() normalizes to milliseconds; a nonzero subsecond still falls outside this exact UTC boundary.
  return typeof value === 'string' && !/\.\d*[1-9]/.test(value) && instant(value) === expected
}

function readDay(payload:Record<string,unknown>, ctx:ReadContext) {
  const period = previousUtcDay(ctx.asOf)
  const inRange = (row:Record<string,unknown>) => matchesBoundary(row.startTime,period.periodStart) && matchesBoundary(row.endTime,period.periodEnd)
  const metadata = object(payload.metadata)
  const query = object(metadata.query)
  const records = payload.records
  if (payload.pagination != null) {
    const pagination = object(payload.pagination)
    if (pagination.hasNextPage !== false || pagination.nextCursor != null) throw new ProviderError('invalid_response')
  }
  if (!Array.isArray(records) || decimal(metadata.recordCount,true) !== String(records.length) ||
      query.bucketSize !== 'day' || !inRange(query)) throw new ProviderError('invalid_response')
  const totals = object(metadata.totals)
  return {period,records,metadata,query,totals,inRange}
}

function accountDay(payload:Record<string,unknown>, ctx:ReadContext):RawMetric[] {
  const {period,records,totals,inRange} = readDay(payload,ctx)
  if (records.length > 1) throw new ProviderError('invalid_response')
  if (!records.length) {
    for (const field of ['totalAmount',...runpodAmounts.map(([field]) => field)]) {
      if (totals[field] != null && decimal(totals[field]) !== '0') throw new ProviderError('invalid_response')
    }
    return []
  }
  const row = object(records[0])
  if (!inRange(row)) throw new ProviderError('invalid_response')
  const total = decimal(row.totalAmount)
  if (decimal(totals.totalAmount) !== total) throw new ProviderError('invalid_response')
  const details = {...period,...usd}
  const points:RawMetric[] = [['daily_cost',total,details]]
  for (const [field,metric] of runpodAmounts) {
    if (row[field] == null) continue
    const amount = decimal(row[field])
    if (totals[field] != null && decimal(totals[field]) !== amount) throw new ProviderError('invalid_response')
    points.push([metric,amount,details])
  }
  return points
}

function resourceReport(family:typeof runpodResources[number]):Adapter {
  return {
    ...daily,path:'/v2/billing/' + family.route + '?bucketSize=day',
    source:'runpod-daily-' + family.route,refreshMetrics:[family.metric],
    decode(payload,ctx) {
      const {period,records,metadata,query,totals,inRange} = readDay(payload,ctx)
      if (query[family.id] != null || decimal(metadata[family.count],true) !== String(records.length)) throw new ProviderError('invalid_response')
      const seen = new Set<string>()
      let sum = '0'
      const points:RawMetric[] = []
      for (const item of records) {
        const row = object(item)
        const resourceId = dimensionId(family.prefix,row[family.id])
        if (!inRange(row) || seen.has(resourceId)) throw new ProviderError('invalid_response')
        seen.add(resourceId)
        const amount = decimal(row.totalAmount)
        sum = combineDecimals(sum,amount,'add')
        points.push([family.metric,amount,{...period,...usd,resourceId,coverage:'resource'}])
      }
      if (decimal(totals.totalAmount) !== decimal(sum)) throw new ProviderError('invalid_response')
      return points
    }
  }
}

export const runpodDaily:Adapter = {
  ...daily,path:'/v2/billing?bucketSize=day',source:'runpod-daily-billing',decode:accountDay,
  refreshMetrics:['daily_cost','daily_serverless_fee',...runpodAmounts.map(([,metric]) => metric)]
}

const balance:Adapter = {
  path:'/v2/billing/balance',auth:'bearer',source:'runpod-prepaid-balance',optionalNotFound:true,allowEmpty:true,
  refreshMetrics:['account_balance'],
  decode(payload) {
    if (payload.billingMode === 'POSTPAID') return []
    if (payload.billingMode !== 'PREPAID') throw new ProviderError('invalid_response')
    return payload.balanceAmount == null ? [] : [['account_balance',decimal(payload.balanceAmount),usd]]
  }
}

const accountLimits:Adapter = {
  path:'/v2/account/limits',auth:'bearer',source:'runpod-account-limits',optionalPermission:true,allowEmpty:true,
  refreshMetrics:['current_spend_rate','spend_rate_limit','serverless_worker_limit'],
  decode(payload) {
    const rate = object(payload.spendRate)
    const workers = object(payload.serverlessWorkers)
    const points:RawMetric[] = []
    if (rate.current != null) points.push(['current_spend_rate',nonnegative(rate.current),usd])
    if (rate.limit != null) points.push(['spend_rate_limit',nonnegative(rate.limit),usd])
    if (workers.limit != null) points.push(['serverless_worker_limit',decimal(workers.limit,true)])
    return points
  }
}

export const runpodReports = [balance,accountLimits,...runpodResources.map(resourceReport)]
