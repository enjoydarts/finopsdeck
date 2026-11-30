import { currency, decimal, instant, object, previousUtcDay, ProviderError } from '../../../plugin-sdk/src/index.ts'
import type { Adapter, RawMetric, ReadContext, SupplementalAdapter } from '../../src/collectors.ts'
import { dimensionId } from '../../src/usage-quantities.ts'

const usd = {currency:'USD'} as const

function cents(value: unknown): string {
  const integer = decimal(value)
  if (integer.includes('.')) throw new ProviderError('invalid_response')
  return decimal(integer + 'e-2')
}

function dateFromHeroku(value: unknown): string {
  const date = typeof value === 'string' && /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(value)
  if (!date) throw new ProviderError('invalid_response')
  return instant(date[3] + '-' + date[1] + '-' + date[2] + 'T00:00:00Z')
}

function herokuInvoices(payload: unknown, ctx: ReadContext): RawMetric[] {
  if (!Array.isArray(payload) || payload.length > 200) throw new ProviderError('invalid_response')
  const code = currency(ctx.billingCurrency)
  const seen = new Set<string>()
  return payload.flatMap((entry): RawMetric[] => {
    const invoice = object(entry)
    const periodStart = dateFromHeroku(invoice.period_start)
    const periodEnd = new Date(Date.parse(dateFromHeroku(invoice.period_end)) + 86_400_000).toISOString()
    const providerUpdatedAt = instant(invoice.updated_at)
    const resourceId = dimensionId('invoice',invoice.id)
    if (periodStart >= periodEnd || periodEnd > ctx.asOf || providerUpdatedAt > ctx.asOf || seen.has(resourceId)) {
      throw new ProviderError('invalid_response')
    }
    seen.add(resourceId)
    const details = {periodStart,periodEnd,providerUpdatedAt,resourceId,coverage:'resource' as const,currency:code}
    const total = decimal(invoice.total)
    return [
      ['invoice_total',total,{...details,costEvidence:{billedCost:total}}],
      ['invoice_charges',invoice.charges_total,details],['invoice_credits',invoice.credits_total,details]
    ]
  })
}

function northflankCredits(payload: Record<string,unknown>): RawMetric[] {
  const data = object(payload.data)
  const total = object(data.total)
  const details = {currency:currency(data.currency),
    ...(data.lastSyncedAt == null ? {} : {providerUpdatedAt:instant(data.lastSyncedAt)})}
  return [
    ['available_credit',total.available,details],['pending_credit',total.pending,details],
    ['customer_balance_adjustment',object(data.customerBalance).amount,details]
  ]
}

function timestamp(value: unknown) {
  const seconds = Number(decimal(value,true))
  if (!Number.isSafeInteger(seconds) || seconds > 253402300799) throw new ProviderError('invalid_response')
  return new Date(seconds * 1000).toISOString()
}

function northflankUsage(payload: Record<string,unknown>, ctx: ReadContext): RawMetric[] {
  const period = previousUtcDay(ctx.asOf)
  const data = object(payload.data)
  const window = object(data.window)
  const pagination = object(payload.pagination)
  if (data.scope != null || data.granularity !== 'day' || timestamp(window.start) !== period.periodStart ||
      timestamp(window.end) !== period.periodEnd || pagination.hasNextPage !== false ||
      !Array.isArray(data.usage) || data.usage.length > 1 ||
      decimal(pagination.count,true) !== String(data.usage.length)) throw new ProviderError('invalid_response')
  if (!data.usage.length) return []
  const row = object(data.usage[0])
  if (timestamp(row.timestamp) !== period.periodStart) throw new ProviderError('invalid_response')
  return [['daily_cost',row.total,{...period,currency:currency(row.currency)}]]
}

function northflankInvoices(payload: Record<string,unknown>, ctx: ReadContext): RawMetric[] {
  const data = object(payload.data)
  if (!Array.isArray(data.invoices) || data.invoices.length > 50) throw new ProviderError('invalid_response')
  const seen = new Set<string>()
  return data.invoices.flatMap((entry): RawMetric[] => {
    const invoice = object(entry)
    if (invoice.scope != null) throw new ProviderError('invalid_response')
    if (invoice.status === 'draft' || invoice.status === 'void') return []
    if (!['open','payment_failed','paid','uncollectible'].includes(String(invoice.status))) throw new ProviderError('invalid_response')
    const period = object(invoice.period)
    const periodStart = timestamp(period.start)
    const periodEnd = timestamp(period.end)
    const resourceId = dimensionId('invoice',invoice.id)
    if (periodStart >= periodEnd || periodEnd > ctx.asOf || seen.has(resourceId)) throw new ProviderError('invalid_response')
    seen.add(resourceId)
    return [['invoice_total',invoice.total,{periodStart,periodEnd,resourceId,coverage:'resource',currency:currency(invoice.currency)}]]
  })
}

function matmulBilling(payload: Record<string,unknown>): RawMetric[] {
  const window = object(payload.window_24h)
  const limits = object(payload.limits)
  const result: RawMetric[] = [
    ['credit_balance',cents(payload.balance_cents),usd],['spent_last_24h',cents(window.spent_24h_cents),usd],
    ['purchased_last_24h',cents(window.purchased_24h_cents),usd]
  ]
  if (limits.daily_spend_limit_cents != null) result.push(['daily_spend_limit',cents(limits.daily_spend_limit_cents),usd])
  if (limits.max_instances != null) result.push(['instance_limit',decimal(limits.max_instances,true)])
  return result
}

const aircloudId: NonNullable<Adapter['resourceId']> = credentials => 'account/' + credentials.billingAccountUuid!.toLowerCase()

function aircloudBalance(payload: Record<string,unknown>, ctx: ReadContext): RawMetric[] {
  const values = object(payload.balance)
  if (typeof values.account_id !== 'string' || 'account/' + values.account_id.toLowerCase() !== ctx.resourceId) {
    throw new ProviderError('invalid_response')
  }
  const details = {currency:currency(values.currency),coverage:'account' as const}
  return [
    ['available_balance',values.balance,details],['ledger_balance',values.ledger_balance,details],
    ['unposted_usage_cost',values.unposted_usage_amount,details]
  ]
}

function aircloudDaily(payload: Record<string,unknown>, ctx: ReadContext): RawMetric[] {
  const period = previousUtcDay(ctx.asOf)
  const row = object(payload.summary)
  if (instant(row.from_) !== period.periodStart || instant(row.to) !== period.periodEnd) throw new ProviderError('invalid_response')
  const details = {...period,coverage:'account' as const}
  return [
    ['daily_cost',row.total_amount,{...details,currency:currency(row.currency)}],
    ['daily_billable_seconds',row.total_seconds,details]
  ]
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
  ['heroku',{path:'/account/invoices',auth:'heroku',allowEmpty:true,decode:herokuInvoices,decodeResponse:herokuInvoices}],
  ['northflank',{path:'/v1/billing/credit-balance',auth:'bearer',decode:northflankCredits}],
  ['matmul_cloud',{path:'/v1/billing/',auth:'bearer',decode:matmulBilling}],
  ['aircloud',{path:'/v1/billing/balance?account_id={billingAccountUuid}',auth:'bearer',resourceId:aircloudId,decode:aircloudBalance}],
  ['getblock',{path:'/api/v1/balance',auth:'bearer',decode:getblockBalance}],
  ['hanzo',{path:'/v1/billing/balance',auth:'bearer',decode:hanzoBalance}]
]

export const platformCloudSupplementalAdapters: readonly (readonly [string, readonly SupplementalAdapter[]])[] = [
  ['northflank',[
    {path:'/v1/billing/usage?granularity=day',auth:'bearer',window:'previous_utc_day_start_end_time_unix_camel',history:'day',decode:northflankUsage},
    {path:'/v1/billing/invoices?perPage=50',auth:'bearer',decode:northflankInvoices}
  ]],
  ['aircloud',[{path:'/v1/billing/accounts/{billingAccountUuid}/usage',auth:'bearer',resourceId:aircloudId,
    window:'previous_utc_day_from_underscore_to',history:'day',decode:aircloudDaily}]]
]
