import {previousUtcDay} from './time.ts'
import {ProviderError} from './types.ts'

export const elevenlabsPaths={
  subscription:'/v1/user/subscription',
  cost:'/v1/workspace/analytics/usage',
  credits:'/v1/workspace/analytics/query/usage-by-product-over-time'
} as const
export type ElevenlabsView='workspace'|'product'|'credits'
export function elevenlabsUsageRequest(view:ElevenlabsView,asOf:string) {
  const {periodStart,periodEnd}=previousUtcDay(asOf)
  const start_time=Date.parse(periodStart),end_time=Date.parse(periodEnd)
  if(start_time<1577836800000)throw new ProviderError('invalid_timestamp')
  const window={start_time,end_time,interval_seconds:86_400}
  if(view==='credits')return {...window,group_by:['product_type'],time_zone:'UTC'}
  return {...window,group_by:view==='workspace'?['reporting_workspace_id','fiat_currency']:['product_type','fiat_charge_type','fiat_currency']}
}
