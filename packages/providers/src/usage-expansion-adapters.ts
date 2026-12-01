import {sent as postmark} from '../postmark/data.ts'
import {moonshotBalanceAdapter} from '../moonshot/adapter.ts'
import {tursoDatabase} from '../turso/adapter.ts'
import type { Adapter } from './collectors.ts'
import {quotaAdapter} from '../mailersend/data.ts'
import {cloudinaryAdmin} from '../cloudinary/admin.ts'
export {cloudinaryHistory} from '../cloudinary/admin.ts'

export const usageExpansionAdapters: readonly (readonly [string, Adapter])[] = [
  ['mailersend', quotaAdapter],
  ['moonshot', moonshotBalanceAdapter],
  ['turso',tursoDatabase],
  ['cloudinary',cloudinaryAdmin],
  ['postmark', {
    path:'/stats/outbound/sends', auth:'postmark', window:'previous_est_day_dates', history:'day', decode:postmark,
    resourceId:() => 'server'
  }]
]
