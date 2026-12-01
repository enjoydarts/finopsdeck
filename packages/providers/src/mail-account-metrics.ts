import type { MetricKind, Unit } from '../../plugin-sdk/src/types.ts'

type Metric = readonly [string,Unit,MetricKind]
export const mailAccountMetrics: Readonly<Record<string, readonly Metric[]>> = {
  mailersend:[
    ['cycle_sent','count','period_total'],['cycle_received','count','period_total'],
    ['cycle_limit','count','limit'],['cycle_remaining','count','gauge'],['lifetime_emails_sent','emails','counter'],
    ['resource_used','count','gauge'],['resource_limit','count','limit'],['resource_remaining','count','gauge'],
    ['api_rate_limit_per_minute','requests_per_minute','limit'],['activity_retention_days','days','gauge'],
    ['daily_requests_remaining','requests','gauge'],['cycle_usage','count','gauge'],['account_status','count','gauge'],['account_plan','count','gauge'],
    ['domain_verified','count','gauge'],['domain_sending_paused','count','gauge'],['domain_stat_count','count','gauge'],
    ['domain_not_queued_messages','count','gauge'],['domain_daily_event_count','count','period_total'],['purchased_retention_days','days','gauge'],
    ['purchased_addon','count','gauge'],['daily_event_count','count','period_total']
  ],
  mailgun:[
    ['daily_billable_processed','emails','period_total'],['daily_product_usage','count','period_total'],
    ['daily_event_count','count','period_total']
  ]
}
