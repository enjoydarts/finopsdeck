import { decimal, instant, object, previousUtcDay, ProviderError } from '../../plugin-sdk/src/index.ts'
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

const sendgridFields = [['emails_used','used'],['email_limit','total'],['emails_remaining','remain']] as const
function sendgrid(row: Record<string,unknown>): RawMetric[] {
  return sendgridFields.flatMap(([key,field]): RawMetric[] => row[field] === undefined ? [] : [[key,row[field]]])
}

export const additionalAdapters: [string,Adapter][] = [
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
