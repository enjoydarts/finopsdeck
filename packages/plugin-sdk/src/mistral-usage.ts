import {previousUtcDay} from './time.ts'

export const mistralGroupBy = ['usage_type','billing_metric','billing_group'] as const
export const mistralPageSize = 100
export const mistralMaxPages = 4
export function mistralUsageQuery(asOf:string,detail:boolean,offset:number) {
  const {periodStart,periodEnd}=previousUtcDay(asOf)
  return {start:periodStart,end:periodEnd,time_bucket:'day',...(detail ? {group_by:mistralGroupBy} : {}),
    include_aggregates:!detail,include_nb_api_calls:true,limit:detail ? mistralPageSize : 1,offset}
}
