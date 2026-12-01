import {atlasBalance,atlasReports} from '../../atlas_cloud/adapter.ts'
import { runpodDaily, runpodReports } from '../../runpod/adapter.ts'
import { decimal, ProviderError } from '../../../plugin-sdk/src/index.ts'
import {hyperstackLastDay, hyperstackActiveUsage, hyperstackInactiveUsage, hyperstackCredit} from '../../hyperstack/adapter.ts'
import { ionosInvoiceAdapter } from '../../ionos_cloud/adapter.ts'
import type { Adapter, RawMetric, SupplementalAdapter } from '../../src/collectors.ts'
import {wasabiAccountStats,wasabiBucketStats} from '../../wasabi/adapter.ts'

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

export const nextCloudAdapters: readonly (readonly [string, Adapter])[] = [
  ['vast_ai',{path:'/api/v0/users/current/',auth:'bearer',decode:vastBalance}],
  ['runpod',runpodDaily],
  ['hyperstack',hyperstackLastDay],
  ['ionos_cloud',ionosInvoiceAdapter],
  ['compute_network',{path:'/v1/balance',auth:'bearer',decode:computeBalance}],
  ['wasabi',wasabiAccountStats],
  ['atlas_cloud',atlasBalance]
]

export const nextCloudSupplementalAdapters: readonly (readonly [string, readonly SupplementalAdapter[]])[] = [
  ['runpod',runpodReports],
  ['hyperstack',[hyperstackActiveUsage,hyperstackInactiveUsage,hyperstackCredit]],
  ['wasabi',[wasabiBucketStats]],
  ['atlas_cloud',atlasReports]
]
