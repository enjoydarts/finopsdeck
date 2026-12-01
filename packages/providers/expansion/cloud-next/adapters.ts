import { runpodDaily, runpodReports } from '../../runpod/adapter.ts'
import { currency, decimal, instant, object, previousUtcDay, ProviderError } from '../../../plugin-sdk/src/index.ts'
import {hyperstackLastDay, hyperstackActiveUsage, hyperstackInactiveUsage, hyperstackCredit} from '../../hyperstack/adapter.ts'
import { ionosInvoiceAdapter } from '../../ionos_cloud/adapter.ts'
import type { Adapter, RawMetric, ReadContext, SupplementalAdapter } from '../../src/collectors.ts'
import { atlasBalanceFields, wasabiMetrics } from './definitions.ts'

const usd = {currency:'USD'} as const

function vastBalance(payload: Record<string,unknown>): RawMetric[] {
  return [['credit_balance',payload.balance,usd]]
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
  ['runpod',runpodDaily],
  ['hyperstack',hyperstackLastDay],
  ['ionos_cloud',ionosInvoiceAdapter],
  ['compute_network',{path:'/v1/balance',auth:'bearer',decode:computeBalance}],
  ['wasabi',{path:'/v1/standalone/utilizations?pageNum=0&pageSize=100',auth:'wasabi-stats',
    window:'previous_utc_day_from_to_boundary_dates',history:'day',allowEmpty:true,decode:wasabiDaily}],
  ['atlas_cloud',{path:'/public/v1/balance',auth:'bearer',decode:atlasBalance}]
]

export const nextCloudSupplementalAdapters: readonly (readonly [string, readonly SupplementalAdapter[]])[] = [
  ['runpod',runpodReports],
  ['hyperstack',[hyperstackActiveUsage,hyperstackInactiveUsage,hyperstackCredit]],
  ['atlas_cloud',[{path:'/public/v1/model-costs?scope=account',auth:'bearer',window:'previous_utc_day_start_end_snake_dates',
    history:'day',decode:atlasCosts}]]
]
