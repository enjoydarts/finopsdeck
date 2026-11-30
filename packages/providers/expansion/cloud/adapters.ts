import { combineDecimals, currency, decimal, instant, object, ProviderError, utcCalendarMonth } from '../../../plugin-sdk/src/index.ts'
import { previousUtcMonth } from '../../../plugin-sdk/src/time.ts'
import type { Adapter, RawMetric, ReadContext, SupplementalAdapter } from '../../src/collectors.ts'
import { dimensionId, nonnegative } from '../../src/usage-quantities.ts'
import { linodeAccount } from '../../linode/adapter.ts'
import { vultrAccount, vultrReports } from '../../vultr/adapter.ts'
import { civoQuotaFields } from './definitions.ts'

function upcloudBilling(current: boolean): Adapter['decode'] {
  return (payload,ctx) => {
    const code = currency(payload.currency)
    const period = current ? utcCalendarMonth(ctx.asOf) : previousUtcMonth(ctx.asOf)
    const details = {...period,currency:code,...(current ? {quality:'estimated' as const} : {})}
    return [[current ? 'current_month_usage_cost' : 'monthly_usage_cost',decimal(payload.total_amount),details]]
  }
}

function upcloudNetwork(payload: Record<string,unknown>, ctx: ReadContext): RawMetric[] {
  const row = object(object(payload.stats).current_network_usage)
  const providerUpdatedAt = instant(row.updated)
  if (providerUpdatedAt > ctx.asOf) throw new ProviderError('invalid_response')
  const details = {providerUpdatedAt}
  return [
    ['current_month_network_usage_bytes',row.total_sent_bytes,details],
    ['accumulated_network_quota_bytes',row.accumulated_quota_bytes,details],
    ['projected_monthly_network_quota_bytes',row.projected_monthly_quota_bytes,{...details,quality:'estimated'}]
  ]
}

function leasewebInvoices(payload: Record<string,unknown>, ctx: ReadContext): RawMetric[] {
  const metadata = object(payload._metadata)
  if (!Array.isArray(payload.invoices) || payload.invoices.length > 100 ||
      decimal(metadata.offset,true) !== '0' || decimal(metadata.totalCount,true) !== String(payload.invoices.length)) {
    throw new ProviderError('invalid_response')
  }
  const period = previousUtcMonth(ctx.asOf)
  const seen = new Set<string>()
  const totals = new Map<string,{total:string;net:string;tax:string}>()
  for (const entry of payload.invoices) {
    const row = object(entry)
    const issued = instant(row.date)
    const id = dimensionId('invoice',row.id)
    if (issued < period.periodStart || issued >= period.periodEnd || seen.has(id)) throw new ProviderError('invalid_response')
    seen.add(id)
    if (row.status === 'CANCELLED' || row.status === 'READY') continue
    if (row.status !== 'OPEN' && row.status !== 'PAID' && row.status !== 'OVERDUE') throw new ProviderError('invalid_response')
    const code = currency(row.currency)
    const prior = totals.get(code) ?? {total:'0',net:'0',tax:'0'}
    totals.set(code,{
      total:combineDecimals(prior.total,decimal(row.total),'add'),
      net:combineDecimals(prior.net,decimal(row.netAmount),'add'),
      tax:combineDecimals(prior.tax,decimal(row.taxAmount),'add')
    })
  }
  return [...totals].flatMap(([code,amount]): RawMetric[] => {
    const details = {...period,currency:code}
    return [
      ['monthly_invoice_total',amount.total,{...details,costEvidence:{billedCost:amount.total}}],
      ['monthly_invoice_subtotal',amount.net,details],
      ['monthly_invoice_tax',amount.tax,details]
    ]
  })
}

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
  ['upcloud',{path:'/1.3/account/billing/summary/{yearMonth}',auth:'bearer',window:'current_utc_month_path',decode:upcloudBilling(true)}],
  ['leaseweb',{path:'/invoices/v1/invoices?limit=100&offset=0',auth:'x-lsw-auth',window:'previous_utc_month_invoice_dates',
    history:'month',allowEmpty:true,decode:leasewebInvoices}],
  ['civo',{path:'/v2/quota',auth:'bearer',decode:civoQuota}],
  ['hostinger',{path:'/api/billing/v1/subscriptions',auth:'bearer',decode:hostingerSubscriptions,decodeResponse:hostingerSubscriptions}]
]

export const cloudSupplementalAdapters: readonly (readonly [string, readonly SupplementalAdapter[]])[] = [
  ['vultr',vultrReports],
  ['upcloud',[
    {path:'/1.3/account/billing/summary/{yearMonth}',auth:'bearer',window:'previous_utc_month_path',history:'month',decode:upcloudBilling(false)},
    {path:'/1.3/account/current_network_usage',auth:'bearer',decode:upcloudNetwork}
  ]]
]
