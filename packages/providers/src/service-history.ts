import { decimal, object, previousUtcDay, ProviderError } from '../../plugin-sdk/src/index.ts'
import type { RawMetric, ReadContext, SupplementalAdapter } from './collectors.ts'

const brevoFields = ['requests','delivered','hardBounces','softBounces','invalid','blocked','opens','uniqueOpens',
  'clicks','uniqueClicks','spamReports','unsubscribed']
const mailjetFields = ['EventClickCount','EventOpenedCount','EventSpamCount','EventUnsubscribedCount',
  'EventWorkflowExitedCount','MessageBlockedCount','MessageClickedCount','MessageDeferredCount','MessageHardBouncedCount',
  'MessageOpenedCount','MessageQueuedCount','MessageSentCount','MessageSoftBouncedCount','MessageSpamCount',
  'MessageUnsubscribedCount','MessageWorkflowExitedCount']

function brevoHistory(body: Record<string,unknown>, ctx: ReadContext): RawMetric[] {
  if (!Array.isArray(body.reports) || body.reports.length > 1) throw new ProviderError('invalid_response')
  if (!body.reports.length) return []
  const record = object(body.reports[0])
  const date = previousUtcDay(ctx.asOf).periodStart.slice(0,10)
  if (record.date !== date) throw new ProviderError('invalid_response')
  return brevoFields.flatMap((key): RawMetric[] => record[key] == null ? [] :
    [['daily_event_count',decimal(record[key],true),{resourceId:'event/'+key,coverage:'resource',reportedDate:date}]])
}

function mailjetHistory(body: Record<string,unknown>, ctx: ReadContext): RawMetric[] {
  const report = body.StatCounters == null ? body : object(body.StatCounters)
  if (!Array.isArray(report.Data) || report.Data.length > 1 || decimal(report.Count,true) !== String(report.Data.length) ||
      decimal(body.Total ?? report.Total,true) !== String(report.Data.length)) throw new ProviderError('invalid_response')
  if (!report.Data.length) return []
  const record = object(report.Data[0])
  const period = previousUtcDay(ctx.asOf)
  if (decimal(record.APIKeyID,true) === '0' || decimal(record.Timeslice,true) !== String(Date.parse(period.periodStart)/1000)) {
    throw new ProviderError('invalid_response')
  }
  return mailjetFields.flatMap((key): RawMetric[] => record[key] == null ? [] :
    [['daily_event_count',decimal(record[key],true),{resourceId:'event/'+key,coverage:'resource',...period}]])
}

export const serviceHistorySupplemental = new Map<string,readonly SupplementalAdapter[]>([
  ['brevo',[{auth:'brevo',path:'/v3/smtp/statistics/reports?limit=2',window:'previous_utc_day_brevo',
    snapshot:false,history:'day',decode:brevoHistory}]],
  ['mailjet',[{auth:'mailjet',path:'/v3/REST/statcounters?CounterSource=ApiKey&CounterTiming=Event&CounterResolution=Day&Limit=2',
    window:'previous_utc_day_mailjet',snapshot:false,history:'day',decode:mailjetHistory}]]
])
