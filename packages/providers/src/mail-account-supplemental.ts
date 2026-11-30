import { combineDecimals, decimal, object, previousUtcDay, ProviderError } from '../../plugin-sdk/src/index.ts'
import type { RawMetric, ReadContext, SupplementalAdapter } from './collectors.ts'
import { headroom } from './usage-quantities.ts'

const detail = (resourceId: string) => ({resourceId,coverage:'resource' as const})
const count = (value: unknown) => decimal(value,true)
function cap(value: unknown): string | undefined {
  return value == null || decimal(value) === '-1' ? undefined : count(value)
}

function mailersendAccount(body: Record<string,unknown>): RawMetric[] {
  const account = object(body.data)
  const metrics: RawMetric[] = []
  const addons = object(account.addons ?? {})
  const approved = account.status === 'approved'
  if (!['pending','approved','rejected','suspended'].includes(String(account.status))) throw new ProviderError('invalid_response')
  for (const [medium,raw] of [['email',account.emails],['sms',addons.sms],['whatsapp',addons.whatsapp]] as const) {
    if (raw == null) continue
    const record = object(raw)
    const details = detail('channel/'+medium)
    const limit = cap(record.limit)
    const sent = count(record.sent)
    const received = record.received == null ? undefined : count(record.received)
    if (medium !== 'email' || approved) metrics.push(['cycle_sent',sent,details])
    else if (account.status === 'pending') metrics.push(['lifetime_emails_sent',sent,details])
    if (received !== undefined) metrics.push(['cycle_received',received,details])
    if (limit === undefined) continue
    metrics.push(['cycle_limit',limit,details])
    if (medium === 'whatsapp') metrics.push(['cycle_remaining',headroom(limit,sent),details])
    else if ((medium === 'sms' || approved) && received !== undefined) {
      metrics.push(['cycle_remaining',headroom(limit,combineDecimals(sent,received,'add')),details])
    }
  }
  const resources = object(account.resources ?? {})
  for (const name of ['domains','users','free_accountant_seat','templates','smtp_users','api_tokens','webhooks']) {
    if (resources[name] == null) continue
    const resource = object(resources[name])
    const used = count(resource.used)
    const limit = cap(resource.limit)
    const details = detail('resource/'+name)
    metrics.push(['resource_used',used,details])
    if (limit !== undefined) metrics.push(['resource_limit',limit,details],['resource_remaining',headroom(limit,used),details])
  }
  const rates = object(account.rate_limits ?? {})
  for (const key of ['general','email','bulk_email','activity']) {
    const limit = cap(rates[key])
    if (limit !== undefined) metrics.push(['requests_per_minute_limit',limit,detail('rate/'+key)])
  }
  for (const key of ['phone_numbers','domain_spaces','data_retention_days','dedicated_ips']) {
    if (addons[key] != null) metrics.push(['purchased_addon',count(addons[key]),detail('addon/'+key)])
  }
  if (account.data_retention_days != null) metrics.push(['retention_days',count(account.data_retention_days)])
  return metrics
}

const events = ['queued','sent','delivered','soft_bounced','hard_bounced','deferred','opened','clicked','unsubscribed',
  'spam_complaints','survey_opened','survey_submitted','opened_unique','clicked_unique','suppressed']
function mailersendAnalytics(body: Record<string,unknown>, ctx: ReadContext): RawMetric[] {
  const response = object(body.data)
  const period = previousUtcDay(ctx.asOf)
  const start = String(Date.parse(period.periodStart)/1000)
  const end = String(Date.parse(period.periodEnd)/1000-1)
  if (response.group_by !== 'days' || count(response.date_from) !== start || count(response.date_to) !== end ||
      !Array.isArray(response.stats) || response.stats.length !== 1) throw new ProviderError('invalid_response')
  const stats = object(response.stats[0])
  if (count(stats.date) !== start) throw new ProviderError('invalid_response')
  return events.flatMap((event): RawMetric[] => stats[event] == null ? [] :
    [['daily_event_count',count(stats[event]),{...detail('event/'+event),...period}]])
}

const usageCounts = [
  'processed_count','archived_count','email_validation_count','email_validation_bulk_count','email_validation_list_count',
  'email_validation_mailgun_count','email_validation_mailjet_count','email_validation_public_count','email_validation_single_count','email_validation_valid_count',
  'accessibility_count','accessibility_failed_count','domain_blocklist_monitoring_count','email_preview_count','email_preview_failed_count',
  'image_validation_count','image_validation_failed_count','ip_blocklist_monitoring_count','link_validation_count','link_validation_failed_count',
  'spam_content_check_count','spam_content_check_failed_count','seed_test_count'
]
const deliveryCounts = ['accepted_incoming_count','accepted_outgoing_count','sent_count','delivered_count','failed_count','bounced_count',
  'opened_count','clicked_count','unsubscribed_count','complained_count']

function mailgunReport(type: 'usage' | 'event', fields: string[]): SupplementalAdapter {
  return {
    path:type === 'usage' ? '/v1/analytics/usage/metrics' : '/v1/analytics/metrics',auth:'mailgun',history:'day',
    json(asOf) {
      const {periodStart,periodEnd} = previousUtcDay(asOf)
      // Mailgun expects RFC 2822 dates. Keep both bounds inside the same day.
      const format = (at: number) => new Date(at).toUTCString().replace('GMT','+0000')
      return {start:format(Date.parse(periodStart)),end:format(Date.parse(periodEnd)-1000),resolution:'day',
        dimensions:['time'],metrics:fields,include_subaccounts:true,include_aggregates:true}
    },
    decode(body,ctx) {
      const period = previousUtcDay(ctx.asOf)
      if (body.resolution !== 'day' || typeof body.start !== 'string' || typeof body.end !== 'string' ||
          Date.parse(body.start) !== Date.parse(period.periodStart) || Date.parse(body.end) !== Date.parse(period.periodEnd)-1000) {
        throw new ProviderError('invalid_response')
      }
      let values: Record<string,unknown>
      const aggregates = body.aggregates == null ? undefined : object(body.aggregates)
      if (aggregates?.metrics != null && Object.keys(object(aggregates.metrics)).length) {
        values = object(aggregates.metrics)
      } else {
        const page = object(body.pagination)
        if (!Array.isArray(body.items) || count(page.skip) !== '0' || count(page.total) !== String(body.items.length) ||
            body.items.length > 1) throw new ProviderError('invalid_response')
        if (!body.items.length) return []
        values = object(object(body.items[0]).metrics)
      }
      return fields.flatMap((key): RawMetric[] => {
        if (values[key] == null) return []
        if (key === 'processed_count') return [['daily_billable_processed',count(values[key]),period]]
        const id = type === 'usage' ? 'daily_product_usage' : 'daily_event_count'
        return [[id,count(values[key]),{...period,...detail(type+'/'+key)}]]
      })
    }
  }
}
export const mailAccountSupplemental = new Map<string,readonly SupplementalAdapter[]>([
  ['mailersend',[{path:'/v1/account',auth:'bearer',decode:mailersendAccount},
    {path:'/v1/analytics/date?group_by=days&'+events.map(event=>'event%5B%5D='+event).join('&'),
      auth:'bearer',window:'previous_utc_day_mailersend',history:'day',decode:mailersendAnalytics}]],
  ['mailgun',[mailgunReport('usage',usageCounts.slice(0,10)),mailgunReport('usage',usageCounts.slice(10,20)),
    mailgunReport('usage',usageCounts.slice(20)),mailgunReport('event',deliveryCounts)]]
])
