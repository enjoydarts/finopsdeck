import { combineDecimals, currency, decimal, instant, object, previousUtcDay, ProviderError } from '../../../plugin-sdk/src/index.ts'
import { previousUtcMonth } from '../../../plugin-sdk/src/time.ts'
import type { Adapter, RawMetric, ReadContext, SupplementalAdapter } from '../../src/collectors.ts'
import { dimensionId } from '../../src/usage-quantities.ts'
import { atlasBalanceFields, runpodAmounts, wasabiMetrics } from './definitions.ts'

const usd = {currency:'USD'} as const

function vastBalance(payload: Record<string,unknown>): RawMetric[] {
  return [['credit_balance',payload.balance,usd]]
}

function runpodBalance(payload: Record<string,unknown>): RawMetric[] {
  if (payload.billingMode !== 'PREPAID' && payload.billingMode !== 'POSTPAID') throw new ProviderError('invalid_response')
  return [['account_balance',payload.balanceAmount,usd]]
}

function runpodDaily(payload: Record<string,unknown>, ctx: ReadContext): RawMetric[] {
  const period = previousUtcDay(ctx.asOf)
  const metadata = object(payload.metadata)
  const query = object(metadata.query)
  if (query.bucketSize !== 'day' || instant(query.startTime) !== period.periodStart || instant(query.endTime) !== period.periodEnd ||
      !Array.isArray(payload.records) || payload.records.length > 1 ||
      decimal(metadata.recordCount,true) !== String(payload.records.length)) throw new ProviderError('invalid_response')
  if (!payload.records.length) return []
  const row = object(payload.records[0])
  const total = decimal(row.totalAmount)
  if (instant(row.startTime) !== period.periodStart || instant(row.endTime) !== period.periodEnd ||
      decimal(object(metadata.totals).totalAmount) !== total) throw new ProviderError('invalid_response')
  const details = {...period,...usd}
  return [
    ['daily_cost',total,details],
    ...runpodAmounts.flatMap(([field,key]): RawMetric[] => row[field] == null ? [] : [[key,row[field],details]])
  ]
}

function hyperstackLastDay(payload: Record<string,unknown>): RawMetric[] {
  if (payload.status !== true) throw new ProviderError('invalid_response')
  const cost = object(payload.data)
  return [
    ['previous_day_cost',cost.total_cost,usd],
    ['previous_day_vm_cost',cost.instances_cost,usd],
    ['previous_day_volume_cost',cost.volumes_cost,usd],
    ['previous_day_cluster_cost',cost.clusters_cost,usd]
  ]
}

function ionosInvoices(payload: unknown, ctx: ReadContext): RawMetric[] {
  if (!Array.isArray(payload)) throw new ProviderError('invalid_response')
  const period = previousUtcMonth(ctx.asOf)
  const postingPeriod = period.periodStart.slice(0,7)
  const seen = new Set<string>()
  const totals = new Map<string,string>()
  for (const entry of payload) {
    const invoice = object(entry)
    const metadata = object(invoice.metadata)
    if (metadata.postingPeriod !== postingPeriod || typeof metadata.finallyPosted !== 'boolean') {
      throw new ProviderError('invalid_response')
    }
    if (!metadata.finallyPosted) continue
    const id = dimensionId('invoice',metadata.contractId,metadata.invoiceId)
    if (seen.has(id)) throw new ProviderError('invalid_response')
    seen.add(id)
    const total = object(invoice.total)
    const code = currency(total.unit)
    totals.set(code,combineDecimals(totals.get(code) ?? '0',decimal(total.quantity),'add'))
  }
  return [...totals].map(([code,total]): RawMetric =>
    ['monthly_invoice_total',total,{...period,currency:code,costEvidence:{billedCost:total}}])
}

function computeBalance(payload: Record<string,unknown>): RawMetric[] {
  if (payload.object !== 'balance') throw new ProviderError('invalid_response')
  return [
    ['usd_balance',payload.usd,usd],
    ['remaining_credits',decimal(payload.credits,true)],
    ['deposited_credits',decimal(payload.total_deposited,true)],
    ['spent_credits',decimal(payload.total_spent,true)]
  ]
}

function wasabiDaily(payload: Record<string,unknown>, ctx: ReadContext): RawMetric[] {
  const period = previousUtcDay(ctx.asOf)
  const page = object(payload.PageInfo)
  if (!Array.isArray(payload.Records) || payload.Records.length > 100 || decimal(page.PageNum,true) !== '0' ||
      BigInt(decimal(page.PageCount,true)) > 1n || decimal(page.RecordCount,true) !== String(payload.Records.length)) {
    throw new ProviderError('invalid_response')
  }
  let selected: Record<string,unknown> | undefined
  for (const entry of payload.Records) {
    const row = object(entry)
    const start = instant(row.StartTime)
    const end = instant(row.EndTime)
    if (start >= end) throw new ProviderError('invalid_response')
    if (end !== period.periodEnd) continue
    if (start !== period.periodStart || selected) throw new ProviderError('invalid_response')
    selected = row
  }
  if (!selected) return []
  const providerUpdatedAt = instant(selected.CreateTime)
  if (providerUpdatedAt < period.periodEnd) throw new ProviderError('invalid_response')
  return wasabiMetrics.flatMap(([field,key]): RawMetric[] => {
    const value = selected[field]
    return value == null ? [] : [[key,value,{...period,providerUpdatedAt}]]
  })
}

function atlasBalance(payload: Record<string,unknown>): RawMetric[] {
  if (payload.object !== 'balance' || payload.scope !== 'account') throw new ProviderError('invalid_response')
  return atlasBalanceFields.flatMap(([field,key]): RawMetric[] => {
    if (field !== 'available' && payload[field] == null) return []
    const amount = object(payload[field])
    return [[key,decimal(amount.value),{currency:currency(amount.currency)}]]
  })
}

function atlasCosts(payload: Record<string,unknown>, ctx: ReadContext): RawMetric[] {
  if (payload.object !== 'list' || payload.scope !== 'account' || payload.has_more !== false ||
      payload.next_page != null || !Array.isArray(payload.data) || payload.data.length > 1) {
    throw new ProviderError('invalid_response')
  }
  if (!payload.data.length) return []
  const period = previousUtcDay(ctx.asOf)
  const bucket = object(payload.data[0])
  if (bucket.object !== 'model_cost.bucket' || bucket.date !== period.periodStart.slice(0,10) || bucket.partial !== false ||
      instant(bucket.start_at) !== period.periodStart || instant(bucket.end_at) !== period.periodEnd ||
      instant(bucket.covered_until) !== period.periodEnd || !Array.isArray(bucket.results)) {
    throw new ProviderError('invalid_response')
  }
  const seen = new Set<string>()
  return bucket.results.map((entry): RawMetric => {
    const row = object(entry)
    if (row.object !== 'model_cost.result') throw new ProviderError('invalid_response')
    const amount = object(row.amount)
    const code = currency(amount.currency)
    if (seen.has(code)) throw new ProviderError('invalid_response')
    seen.add(code)
    return ['daily_model_cost',decimal(amount.value),{...period,currency:code}]
  })
}

export const nextCloudAdapters: readonly (readonly [string, Adapter])[] = [
  ['vast_ai',{path:'/api/v0/users/current/',auth:'bearer',decode:vastBalance}],
  ['runpod',{path:'/v2/billing/balance',auth:'bearer',decode:runpodBalance}],
  ['hyperstack',{path:'/v1/billing/billing/last-day-cost',auth:'hyperstack',decode:hyperstackLastDay}],
  ['ionos_cloud',{path:'/billing/invoices/{yearMonth}',auth:'bearer',window:'previous_utc_month_path',history:'month',
    allowEmpty:true,decode:ionosInvoices,decodeResponse:ionosInvoices}],
  ['compute_network',{path:'/v1/balance',auth:'bearer',decode:computeBalance}],
  ['wasabi',{path:'/v1/standalone/utilizations?pageNum=0&pageSize=100',auth:'wasabi-stats',
    window:'previous_utc_day_from_to_boundary_dates',history:'day',allowEmpty:true,decode:wasabiDaily}],
  ['atlas_cloud',{path:'/public/v1/balance',auth:'bearer',decode:atlasBalance}]
]

export const nextCloudSupplementalAdapters: readonly (readonly [string, readonly SupplementalAdapter[]])[] = [
  ['runpod',[{path:'/v2/billing?bucketSize=day',auth:'bearer',window:'previous_utc_day_start_end_time_camel',
    history:'day',decode:runpodDaily}]],
  ['atlas_cloud',[{path:'/public/v1/model-costs?scope=account',auth:'bearer',window:'previous_utc_day_start_end_snake_dates',
    history:'day',decode:atlasCosts}]]
]
