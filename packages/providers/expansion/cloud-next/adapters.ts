import {atlasBalance,atlasReports} from '../../atlas_cloud/adapter.ts'
import { runpodDaily, runpodReports } from '../../runpod/adapter.ts'
import {computeNetworkAdapter} from '../../compute_network/adapter.ts'
import {hyperstackLastDay, hyperstackActiveUsage, hyperstackInactiveUsage, hyperstackCredit} from '../../hyperstack/adapter.ts'
import { ionosInvoiceAdapter } from '../../ionos_cloud/adapter.ts'
import type { Adapter, RawMetric, SupplementalAdapter } from '../../src/collectors.ts'
import {wasabiAccountStats,wasabiBucketStats} from '../../wasabi/adapter.ts'

const usd = {currency:'USD'} as const

function vastBalance(payload: Record<string,unknown>): RawMetric[] {
  return [['credit_balance',payload.balance,usd]]
}

export const nextCloudAdapters: readonly (readonly [string, Adapter])[] = [
  ['vast_ai',{path:'/api/v0/users/current/',auth:'bearer',decode:vastBalance}],
  ['runpod',runpodDaily],
  ['hyperstack',hyperstackLastDay],
  ['ionos_cloud',ionosInvoiceAdapter],
  ['compute_network',computeNetworkAdapter],
  ['wasabi',wasabiAccountStats],
  ['atlas_cloud',atlasBalance]
]

export const nextCloudSupplementalAdapters: readonly (readonly [string, readonly SupplementalAdapter[]])[] = [
  ['runpod',runpodReports],
  ['hyperstack',[hyperstackActiveUsage,hyperstackInactiveUsage,hyperstackCredit]],
  ['wasabi',[wasabiBucketStats]],
  ['atlas_cloud',atlasReports]
]
