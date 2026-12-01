import {overview} from '../postmark/data.ts'
import { object, previousUtcDay, ProviderError } from '../../plugin-sdk/src/index.ts'
import { openRouterActivity } from '../openrouter/adapter.ts'
import {twilioAccountUsage,twilioBillingGroupUsage,twilioInclusiveUsage} from '../twilio/adapter.ts'
import type { RawMetric, ReadContext, SupplementalAdapter } from './collectors.ts'
import { sendGridCounters } from './service-metrics.ts'

const invalid = () => new ProviderError('invalid_response')

function sendGridStats(report: unknown, ctx: ReadContext): RawMetric[] {
  if (!Array.isArray(report) || report.length > 1) throw invalid()
  if (!report.length) return []
  const {periodStart,periodEnd} = previousUtcDay(ctx.asOf)
  const day = object(report[0])
  if (day.date !== periodStart.slice(0,10) || !Array.isArray(day.stats) || day.stats.length !== 1) throw invalid()
  const counts = object(object(day.stats[0]).metrics)
  return sendGridCounters.flatMap(field => counts[field] == null ? [] : [['daily_' + field,counts[field],{periodStart,periodEnd}]])
}

export const serviceSupplemental = new Map<string,readonly SupplementalAdapter[]>([
  ['twilio',[twilioAccountUsage,twilioInclusiveUsage,twilioBillingGroupUsage]],
  ['sendgrid',[{
    path:'/v3/stats?aggregated_by=day',auth:'bearer',window:'previous_utc_day_sendgrid',history:'day',
    decode:() => { throw invalid() },decodeResponse:sendGridStats
  }]],
  ['openrouter',[openRouterActivity]],
  ['postmark',[{
    path:'/stats/outbound',auth:'postmark',history:'day',window:'previous_est_day_dates',decode:(row,ctx)=>overview(row,ctx.asOf)
  }]]
])
