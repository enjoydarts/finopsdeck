import {sent as postmark} from '../postmark/data.ts'
import { decimal, object, ProviderError } from '../../plugin-sdk/src/index.ts'
import {tursoDatabase} from '../turso/adapter.ts'
import type { Adapter, RawMetric } from './collectors.ts'
import {quotaAdapter} from '../mailersend/data.ts'
import {cloudinaryAdmin} from '../cloudinary/admin.ts'
export {cloudinaryHistory} from '../cloudinary/admin.ts'

function moonshot(row: Record<string,unknown>): RawMetric[] {
  if (row.status !== true || decimal(row.code,true) !== '0') throw new ProviderError('invalid_response')
  const data = object(row.data)
  return [['available_balance', data.available_balance, {currency:'USD'}]]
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
