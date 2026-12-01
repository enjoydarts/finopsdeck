import {atlasBalance,atlasReports} from '../../atlas_cloud/adapter.ts'
import { runpodDaily, runpodReports } from '../../runpod/adapter.ts'
import { decimal, instant, object, previousUtcDay, ProviderError } from '../../../plugin-sdk/src/index.ts'
import {hyperstackLastDay, hyperstackActiveUsage, hyperstackInactiveUsage, hyperstackCredit} from '../../hyperstack/adapter.ts'
import { ionosInvoiceAdapter } from '../../ionos_cloud/adapter.ts'
import type { Adapter, RawMetric, ReadContext, SupplementalAdapter } from '../../src/collectors.ts'
import { wasabiMetrics } from './definitions.ts'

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

export const nextCloudAdapters: readonly (readonly [string, Adapter])[] = [
  ['vast_ai',{path:'/api/v0/users/current/',auth:'bearer',decode:vastBalance}],
  ['runpod',runpodDaily],
  ['hyperstack',hyperstackLastDay],
  ['ionos_cloud',ionosInvoiceAdapter],
  ['compute_network',{path:'/v1/balance',auth:'bearer',decode:computeBalance}],
  ['wasabi',{path:'/v1/standalone/utilizations?pageNum=0&pageSize=100',auth:'wasabi-stats',
    window:'previous_utc_day_from_to_boundary_dates',history:'day',allowEmpty:true,decode:wasabiDaily}],
  ['atlas_cloud',atlasBalance]
]

export const nextCloudSupplementalAdapters: readonly (readonly [string, readonly SupplementalAdapter[]])[] = [
  ['runpod',runpodReports],
  ['hyperstack',[hyperstackActiveUsage,hyperstackInactiveUsage,hyperstackCredit]],
  ['atlas_cloud',atlasReports]
]
