import {mailjetSupplemental} from '../mailjet/adapter.ts'
import { decimal, object, previousUtcDay, ProviderError } from '../../plugin-sdk/src/index.ts'
import type { RawMetric, ReadContext, SupplementalAdapter } from './collectors.ts'

const brevoFields = ['requests','delivered','hardBounces','softBounces','invalid','blocked','opens','uniqueOpens',
  'clicks','uniqueClicks','spamReports','unsubscribed']
function brevoHistory(body: Record<string,unknown>, ctx: ReadContext): RawMetric[] {
  if (!Array.isArray(body.reports) || body.reports.length > 1) throw new ProviderError('invalid_response')
  if (!body.reports.length) return []
  const record = object(body.reports[0])
  const date = previousUtcDay(ctx.asOf).periodStart.slice(0,10)
  if (record.date !== date) throw new ProviderError('invalid_response')
  return brevoFields.flatMap((key): RawMetric[] => record[key] == null ? [] :
    [['daily_event_count',decimal(record[key],true),{resourceId:'event/'+key,coverage:'resource',reportedDate:date}]])
}

export const serviceHistorySupplemental = new Map<string,readonly SupplementalAdapter[]>([
  ['brevo',[{auth:'brevo',path:'/v3/smtp/statistics/reports?limit=2',window:'previous_utc_day_brevo',
    snapshot:false,history:'day',decode:brevoHistory}]],
  ['mailjet',mailjetSupplemental]
])
