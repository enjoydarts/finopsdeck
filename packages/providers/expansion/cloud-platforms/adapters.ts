import {aircloudBalance,aircloudReports} from '../../aircloud/adapter.ts'
import {matmulBilling,matmulReports} from '../../matmul_cloud/adapter.ts'
import { northflankCredits, northflankInvoices, northflankUsage } from '../../northflank/adapter.ts'
import { herokuCredits, herokuInvoices } from '../../heroku/adapter.ts'
import { decimal, object, ProviderError } from '../../../plugin-sdk/src/index.ts'
import type { Adapter, RawMetric, SupplementalAdapter } from '../../src/collectors.ts'

const usd = {currency:'USD'} as const

function cents(value: unknown): string {
  const integer = decimal(value)
  if (integer.includes('.')) throw new ProviderError('invalid_response')
  return decimal(integer + 'e-2')
}

function getblockBalance(payload: Record<string,unknown>): RawMetric[] {
  const units = object(payload.cu)
  const credits = object(payload.credits)
  return [
    ['prepaid_balance',cents(credits.balance_cents),usd],
    ['compute_units_remaining',decimal(units.total_balance,true)],
    ['plan_compute_units_remaining',decimal(units.main_balance,true)],
    ['extra_compute_units_remaining',decimal(units.extra_balance,true)]
  ]
}

const hanzoFields = [
  ['balance','ledger_balance'],['cash','cash_balance'],['credit','promotional_credit'],
  ['line','credit_line_remaining'],['due','amount_due']
] as const
function hanzoBalance(payload: Record<string,unknown>): RawMetric[] {
  if (typeof payload.account !== 'string' || !payload.account) throw new ProviderError('invalid_response')
  return [
    ['available_balance',cents(payload.available),usd],
    ...hanzoFields.flatMap(([field,key]): RawMetric[] => payload[field] == null ? [] : [[key,cents(payload[field]),usd]])
  ]
}

export const platformCloudAdapters: readonly (readonly [string, Adapter])[] = [
  ['heroku',herokuInvoices],
  ['northflank',northflankUsage],
  ['matmul_cloud',matmulBilling],
  ['aircloud',aircloudBalance],
  ['getblock',{path:'/api/v1/balance',auth:'bearer',decode:getblockBalance}],
  ['hanzo',{path:'/v1/billing/balance',auth:'bearer',decode:hanzoBalance}]
]

export const platformCloudSupplementalAdapters: readonly (readonly [string, readonly SupplementalAdapter[]])[] = [
  ['matmul_cloud',matmulReports],
  ['heroku',[herokuCredits]],
  ['northflank',[northflankCredits,northflankInvoices]],
  ['aircloud',aircloudReports]
]
