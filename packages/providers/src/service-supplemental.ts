import {overview} from '../postmark/data.ts'
import { openRouterActivity } from '../openrouter/adapter.ts'
import {twilioAccountUsage,twilioBillingGroupUsage,twilioInclusiveUsage} from '../twilio/adapter.ts'
import type { SupplementalAdapter } from './collectors.ts'

export const serviceSupplemental = new Map<string,readonly SupplementalAdapter[]>([
  ['twilio',[twilioAccountUsage,twilioInclusiveUsage,twilioBillingGroupUsage]],
  ['openrouter',[openRouterActivity]],
  ['postmark',[{
    path:'/stats/outbound',auth:'postmark',history:'day',window:'previous_est_day_dates',decode:(row,ctx)=>overview(row,ctx.asOf)
  }]]
])
