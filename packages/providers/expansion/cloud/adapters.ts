import { combineDecimals, currency, decimal, instant, object, ProviderError, utcCalendarMonth } from '../../../plugin-sdk/src/index.ts'
import { previousUtcMonth } from '../../../plugin-sdk/src/time.ts'
import type { Adapter, RawMetric, ReadContext, SupplementalAdapter } from '../../src/collectors.ts'
import { dimensionId, nonnegative } from '../../src/usage-quantities.ts'
import { civoQuotaFields } from './definitions.ts'

const usd = {currency:'USD'} as const
const estimatedUsd = {...usd,quality:'estimated'} as const

function vultrAccount(payload: Record<string,unknown>): RawMetric[] {
  const account = object(payload.account)
  return [['account_balance',account.balance,usd],['pending_charges',account.pending_charges,estimatedUsd]]
}

function invoiceRecord(seen: Set<string>, id: unknown, issued: string, asOf: string) {
  const resourceId = dimensionId('invoice',decimal(id,true))
  if (issued > asOf || seen.has(resourceId)) throw new ProviderError('invalid_response')
  seen.add(resourceId)
  return {...usd,resourceId,coverage:'resource' as const,providerUpdatedAt:issued,reportedDate:issued.slice(0,10)}
}

function vultrInvoices(payload: Record<string,unknown>, ctx: ReadContext): RawMetric[] {
  if (!Array.isArray(payload.billing_history) || payload.billing_history.length > 100) throw new ProviderError('invalid_response')
  const seen = new Set<string>()
  return payload.billing_history.flatMap((entry): RawMetric[] => {
    const row = object(entry)
    if (typeof row.type !== 'string' || !row.type) throw new ProviderError('invalid_response')
    if (row.type !== 'invoice') return []
    const details = invoiceRecord(seen,row.id,instant(row.date),ctx.asOf)
    const total = decimal(row.amount)
    return [['invoice_total',total,{...details,costEvidence:{billedCost:total}}]]
  })
}

function epochSeconds(value: unknown): string {
  const parsed = Number(decimal(value,true))
  if (!Number.isSafeInteger(parsed) || parsed > 253402300799) throw new ProviderError('invalid_response')
  return new Date(parsed * 1000).toISOString()
}

function vultrNetwork(payload: Record<string,unknown>, ctx: ReadContext): RawMetric[] {
  const current = object(object(payload.bandwidth).current_month_to_date)
  const periodStart = epochSeconds(current.timestamp_start)
  const periodEnd = epochSeconds(current.timestamp_end)
  if (periodStart > periodEnd || periodEnd > ctx.asOf) throw new ProviderError('invalid_response')
  // The vendor reports the quantities in GB. Keep those values without assuming a byte conversion.
  const details = periodStart === periodEnd ? {providerUpdatedAt:periodEnd} : {periodStart,periodEnd,providerUpdatedAt:periodEnd}
  return [
    ['current_month_inbound_gb',decimal(current.gb_in,true),details],
    ['current_month_outbound_gb',decimal(current.gb_out,true),details],
    ['instance_bandwidth_credits_gb',decimal(current.instance_bandwidth_credits,true),details],
    ['free_bandwidth_credits_gb',decimal(current.free_bandwidth_credits,true),details],
    ['purchased_bandwidth_credits_gb',decimal(current.purchased_bandwidth_credits,true),details]
  ]
}

function linodeAccount(payload: Record<string,unknown>): RawMetric[] {
  return [['account_balance',payload.balance,usd],['current_invoice_estimate',payload.balance_uninvoiced,estimatedUsd]]
}

function linodeInvoices(payload: Record<string,unknown>, ctx: ReadContext): RawMetric[] {
  if (!Array.isArray(payload.data) || payload.data.length > 100 || decimal(payload.page,true) !== '1' ||
      BigInt(decimal(payload.results,true)) < payload.data.length) throw new ProviderError('invalid_response')
  const seen = new Set<string>()
  return payload.data.flatMap((entry): RawMetric[] => {
    const row = object(entry)
    // Linode's timestamps are expressed in UTC even when the offset is omitted.
    const date = typeof row.date === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?$/.test(row.date)
      ? row.date + 'Z' : row.date
    const details = invoiceRecord(seen,row.id,instant(date),ctx.asOf)
    const total = decimal(row.total)
    return [
      ['invoice_total',total,{...details,costEvidence:{billedCost:total}}],
      ['invoice_subtotal',row.subtotal,details],['invoice_tax',row.tax,details]
    ]
  })
}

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
  ['vultr',{path:'/v2/account',auth:'bearer',decode:vultrAccount}],
  ['linode',{path:'/v4/account',auth:'bearer',decode:linodeAccount}],
  ['upcloud',{path:'/1.3/account/billing/summary/{yearMonth}',auth:'bearer',window:'current_utc_month_path',decode:upcloudBilling(true)}],
  ['leaseweb',{path:'/invoices/v1/invoices?limit=100&offset=0',auth:'x-lsw-auth',window:'previous_utc_month_invoice_dates',
    history:'month',allowEmpty:true,decode:leasewebInvoices}],
  ['civo',{path:'/v2/quota',auth:'bearer',decode:civoQuota}],
  ['hostinger',{path:'/api/billing/v1/subscriptions',auth:'bearer',decode:hostingerSubscriptions,decodeResponse:hostingerSubscriptions}]
]

export const cloudSupplementalAdapters: readonly (readonly [string, readonly SupplementalAdapter[]])[] = [
  ['vultr',[
    {path:'/v2/billing/history?per_page=100',auth:'bearer',decode:vultrInvoices},
    {path:'/v2/account/bandwidth',auth:'bearer',decode:vultrNetwork}
  ]],
  ['linode',[
    {path:'/v4/account/invoices?page=1&page_size=100',auth:'bearer',decode:linodeInvoices}
  ]],
  ['upcloud',[
    {path:'/1.3/account/billing/summary/{yearMonth}',auth:'bearer',window:'previous_utc_month_path',history:'month',decode:upcloudBilling(false)},
    {path:'/1.3/account/current_network_usage',auth:'bearer',decode:upcloudNetwork}
  ]]
]
