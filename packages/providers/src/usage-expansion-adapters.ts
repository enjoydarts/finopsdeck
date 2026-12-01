import { combineDecimals, decimal, instant, object, previousEstDay, previousUtcDay, ProviderError } from '../../plugin-sdk/src/index.ts'
import type { Adapter, RawMetric, ReadContext } from './collectors.ts'
import {cloudinaryAdmin} from '../cloudinary/admin.ts'
export {cloudinaryHistory} from '../cloudinary/admin.ts'

function mailersend(row: Record<string,unknown>, ctx: ReadContext): RawMetric[] {
  const quota = decimal(row.quota, true)
  const remaining = decimal(row.remaining, true)
  const used = combineDecimals(quota, remaining, 'subtract')
  const resetAt = instant(row.reset)
  const nextMidnight = new Date(Date.parse(ctx.asOf.slice(0,10) + 'T00:00:00Z') + 86_400_000).toISOString()
  if (used.startsWith('-') || resetAt !== nextMidnight) throw new ProviderError('invalid_response')
  return [['daily_requests_used', used, {resetAt}], ['daily_request_limit', quota, {resetAt}]]
}

function moonshot(row: Record<string,unknown>): RawMetric[] {
  if (row.status !== true || decimal(row.code,true) !== '0') throw new ProviderError('invalid_response')
  const data = object(row.data)
  return [['available_balance', data.available_balance, {currency:'USD'}]]
}

function turso(row: Record<string,unknown>, ctx: ReadContext): RawMetric[] {
  const total = object(object(row.database).total)
  const period = previousUtcDay(ctx.asOf)
  return [
    ['daily_rows_read', total.rows_read, period],
    ['daily_rows_written', total.rows_written, period],
    ['daily_bytes_synced', total.bytes_synced, period],
    ...(total.storage_bytes == null ? [] : [['daily_storage_bytes',total.storage_bytes,period]] as const)
  ]
}

function postmark(row: Record<string,unknown>, ctx: ReadContext): RawMetric[] {
  const {date, periodStart, periodEnd} = previousEstDay(ctx.asOf)
  const sent = decimal(row.Sent,true)
  if (!Array.isArray(row.Days) || row.Days.length > 1) throw new ProviderError('invalid_response')
  if (row.Days.length === 0) {
    if (sent !== '0') throw new ProviderError('invalid_response')
  } else {
    const day = object(row.Days[0])
    if (day.Date !== date || decimal(day.Sent,true) !== sent) throw new ProviderError('invalid_response')
  }
  return [['daily_emails_sent',sent,{periodStart,periodEnd}]]
}

export const usageExpansionAdapters: readonly (readonly [string, Adapter])[] = [
  ['mailersend', {path:'/v1/api-quota', auth:'bearer', decode:mailersend}],
  ['moonshot', {path:'/v1/users/me/balance', auth:'bearer', decode:moonshot}],
  ['turso', {
    path:'/v1/organizations/{organization}/databases/{databaseId}/usage', auth:'bearer',
    window:'previous_utc_day_from_to', history:'day', decode:turso,
    resourceId:credentials => 'database/' + credentials.organization + '/' + credentials.databaseId
  }],
  ['cloudinary',cloudinaryAdmin],
  ['postmark', {
    path:'/stats/outbound/sends', auth:'postmark', window:'previous_est_day_dates', history:'day', decode:postmark,
    resourceId:() => 'server'
  }]
]
