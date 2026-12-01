import { decimal, object, previousEstDay, ProviderError } from '../../plugin-sdk/src/index.ts'
import {tursoDatabase} from '../turso/adapter.ts'
import type { Adapter, RawMetric, ReadContext } from './collectors.ts'
import {quotaAdapter} from '../mailersend/data.ts'
import {cloudinaryAdmin} from '../cloudinary/admin.ts'
export {cloudinaryHistory} from '../cloudinary/admin.ts'

function moonshot(row: Record<string,unknown>): RawMetric[] {
  if (row.status !== true || decimal(row.code,true) !== '0') throw new ProviderError('invalid_response')
  const data = object(row.data)
  return [['available_balance', data.available_balance, {currency:'USD'}]]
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
  ['mailersend', quotaAdapter],
  ['moonshot', {path:'/v1/users/me/balance', auth:'bearer', decode:moonshot}],
  ['turso',tursoDatabase],
  ['cloudinary',cloudinaryAdmin],
  ['postmark', {
    path:'/stats/outbound/sends', auth:'postmark', window:'previous_est_day_dates', history:'day', decode:postmark,
    resourceId:() => 'server'
  }]
]
