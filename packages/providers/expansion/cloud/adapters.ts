import { currency, decimal, instant, object, ProviderError } from '../../../plugin-sdk/src/index.ts'
import type { Adapter, RawMetric, ReadContext, SupplementalAdapter } from '../../src/collectors.ts'
import { dimensionId, nonnegative } from '../../src/usage-quantities.ts'
import { leasewebInvoices } from '../../leaseweb/adapter.ts'
import { linodeAccount } from '../../linode/adapter.ts'
import { upcloudCurrentSummary, upcloudReports } from '../../upcloud/adapter.ts'
import { vultrAccount, vultrReports } from '../../vultr/adapter.ts'
import { civoQuotaFields } from './definitions.ts'

function civoQuota(payload: Record<string,unknown>): RawMetric[] {
  return civoQuotaFields.flatMap(([field,key]): RawMetric[] => {
    const used = payload[field + '_usage']
    const limit = payload[field + '_limit']
    return [
      ...(used == null ? [] : [[key + '_used',decimal(used,true)] as const]),
      ...(limit == null ? [] : [[key + '_limit',decimal(limit,true)] as const])
    ]
  })
}

const subscriptionStatuses = ['active','paused','cancelled','not_renewing','transferred','in_trial','future']
function hostingerSubscriptions(payload: unknown, ctx: ReadContext): RawMetric[] {
  if (!Array.isArray(payload)) throw new ProviderError('invalid_response')
  const points: RawMetric[] = []
  const seen = new Set<string>()
  let active = 0
  for (const entry of payload) {
    const row = object(entry)
    const resourceId = dimensionId('subscription',row.id)
    if (seen.has(resourceId) || typeof row.status !== 'string' || !subscriptionStatuses.includes(row.status) ||
        typeof row.is_auto_renewed !== 'boolean') throw new ProviderError('invalid_response')
    seen.add(resourceId)
    if (row.status === 'active') active++
    if (!row.is_auto_renewed || row.next_billing_at == null || row.renewal_price == null) continue
    const periodStart = instant(row.next_billing_at)
    if (periodStart < ctx.asOf) continue
    const cents = decimal(row.renewal_price,true)
    const amount = nonnegative(cents + 'e-2')
    points.push(['scheduled_renewal_price',amount,{
      currency:currency(row.currency_code),periodStart,quality:'estimated',resourceId,coverage:'resource'
    }])
  }
  return [['active_subscriptions',String(active)],...points]
}

export const cloudAdapters: readonly (readonly [string, Adapter])[] = [
  ['vultr',vultrAccount],
  ['linode',linodeAccount],
  ['upcloud',upcloudCurrentSummary],
  ['leaseweb',leasewebInvoices],
  ['civo',{path:'/v2/quota',auth:'bearer',decode:civoQuota}],
  ['hostinger',{path:'/api/billing/v1/subscriptions',auth:'bearer',decode:hostingerSubscriptions,decodeResponse:hostingerSubscriptions}]
]

export const cloudSupplementalAdapters: readonly (readonly [string, readonly SupplementalAdapter[]])[] = [
  ['vultr',vultrReports],
  ['upcloud',upcloudReports]
]
