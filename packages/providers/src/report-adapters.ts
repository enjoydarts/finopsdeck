import { combineDecimals, decimal, instant, object, previousUtcDay, ProviderError } from '../../plugin-sdk/src/index.ts'
import type { Adapter, RawMetric, ReadContext } from './collectors.ts'

const currencies = new Set(Intl.supportedValuesOf('currency'))
function currency(value: unknown): string {
  if (typeof value !== 'string' || !currencies.has(value.toUpperCase())) throw new ProviderError('invalid_response')
  return value.toUpperCase()
}
function singleRow(rows: unknown): Record<string,unknown> {
  if (!Array.isArray(rows) || rows.length !== 1) throw new ProviderError('invalid_response')
  return object(rows[0])
}
function onePage(payload: Record<string,unknown>) {
  if (payload.has_more !== false || payload.next_page !== null) throw new ProviderError('invalid_response')
  return singleRow(payload.data)
}
function openai(payload: Record<string,unknown>, ctx: ReadContext): RawMetric[] {
  const window = previousUtcDay(ctx.asOf)
  const bucket = onePage(payload)
  if (payload.object !== 'page' || bucket.object !== 'bucket' ||
      decimal(bucket.start_time,true) !== String(Date.parse(window.periodStart) / 1000) ||
      decimal(bucket.end_time,true) !== String(Date.parse(window.periodEnd) / 1000)) throw new ProviderError('invalid_response')
  const result = singleRow(bucket.results)
  if (result.object !== 'organization.costs.result') throw new ProviderError('invalid_response')
  const amount = object(result.amount)
  return [['daily_cost',amount.value,{...window,currency:currency(amount.currency)}]]
}
function anthropic(payload: Record<string,unknown>, ctx: ReadContext): RawMetric[] {
  const window = previousUtcDay(ctx.asOf)
  const row = onePage(payload)
  if (instant(row.starting_at) !== window.periodStart || instant(row.ending_at) !== window.periodEnd) throw new ProviderError('invalid_response')
  const updated = instant(payload.data_refreshed_at)
  if (updated < window.periodEnd) throw new ProviderError('invalid_response')
  const cost = object(row.cost)
  if (cost.currency !== 'USD') throw new ProviderError('invalid_response')
  // The endpoint returns decimal cents. Shift the decimal point exactly two places.
  const usd = decimal(decimal(cost.amount) + 'e-2')
  const details = {...window,providerUpdatedAt:updated}
  return [['daily_cost',usd,{...details,currency:'USD'}], ['daily_requests',cost.requests,details]]
}

function vercel(payload: Record<string,unknown>, ctx: ReadContext): RawMetric[] {
  if (!Array.isArray(payload.rows)) throw new ProviderError('invalid_response')
  const window = previousUtcDay(ctx.asOf)
  const totals = new Map<string,string>()
  for (const entry of payload.rows) {
    const row = object(entry)
    if (instant(row.ChargePeriodStart) !== window.periodStart || instant(row.ChargePeriodEnd) !== window.periodEnd) {
      throw new ProviderError('invalid_response')
    }
    const unit = currency(row.BillingCurrency)
    totals.set(unit,combineDecimals(totals.get(unit) ?? '0',decimal(row.BilledCost),'add'))
  }
  return [...totals].map(([unit,total]) => ['daily_billed_cost',total,{...window,currency:unit}])
}

const attachmentMetrics = new Map([['accepted','accepted_attachment_bytes'],['rate_limited','rate_limited_attachment_bytes']])
function sentry(payload: Record<string,unknown>, ctx: ReadContext): RawMetric[] {
  const window = previousUtcDay(ctx.asOf)
  const intervals = payload.intervals
  if (instant(payload.start) !== window.periodStart || instant(payload.end) !== window.periodEnd ||
      !Array.isArray(intervals) || (intervals.length !== 1 && intervals.length !== 2) ||
      instant(intervals[0]) !== window.periodStart || (intervals.length === 2 && instant(intervals[1]) !== window.periodEnd) ||
      !Array.isArray(payload.groups)) throw new ProviderError('invalid_response')
  const values = new Map<string,unknown>()
  for (const entry of payload.groups) {
    const group = object(entry)
    const by = object(group.by)
    if (by.category !== 'attachment' || typeof by.outcome !== 'string') throw new ProviderError('invalid_response')
    if (!attachmentMetrics.has(by.outcome)) continue
    const series = object(group.series)['sum(quantity)']
    if (values.has(by.outcome) || !Array.isArray(series) || series.length !== intervals.length) throw new ProviderError('invalid_response')
    // An inclusive end can return a midnight bucket for the next day. Only the requested day's bucket counts.
    values.set(by.outcome,series[0])
  }
  return [...attachmentMetrics].flatMap(([key,id]): RawMetric[] => values.has(key) ? [[id,values.get(key),window]] : [])
}

const sendgridFields = [['emails_used','used'],['email_limit','total'],['emails_remaining','remain']] as const
function sendgrid(row: Record<string,unknown>): RawMetric[] {
  return sendgridFields.flatMap(([key,field]): RawMetric[] => row[field] === undefined ? [] : [[key,row[field]]])
}

export const additionalAdapters: [string,Adapter][] = [
  ['vercel',{auth:'bearer',path:'/v1/billing/charges?orgId={organizationId}',responseFormat:'jsonl',window:'previous_utc_day_from_to',decode:vercel}],
  ['sentry',{auth:'bearer',path:'/api/0/organizations/{organization}/stats_v2/?project={projectId}&category=attachment&field=sum(quantity)&groupBy=category&groupBy=outcome&interval=1d',
    window:'previous_utc_day_start_end',decode:sentry}],
  ['cloudflare',{
    auth:'bearer',path:'/client/v4/accounts/{accountId}/d1/database/{databaseId}?fields=file_size',
    decode(payload) {
      if (payload.success !== true || !Array.isArray(payload.errors) || payload.errors.length) throw new ProviderError('invalid_response')
      return [['d1_storage',object(payload.result).file_size]]
    }
  }],
  ['openai',{auth:'bearer',path:'/v1/organization/costs?bucket_width=1d&limit=1', window:'previous_utc_day_unix',decode:openai}],
  ['anthropic',{auth:'anthropic',path:'/v1/organizations/analytics/cost?limit=1', window:'previous_utc_day_iso',decode:anthropic}],
  ['twilio',{
    auth:'twilio',path:'/2010-04-01/Accounts/{accountSid}/Balance.json',
    decode(row) { return [['account_balance',row.balance,{currency:currency(row.currency)}]] }
  }],
  ['sendgrid',{auth:'bearer',path:'/v3/user/credits',decode:sendgrid}]
]
