import type { MetricKind, Unit } from '../../plugin-sdk/src/types.ts'

type Metric = readonly [string,Unit,MetricKind]
export const mailAccountMetrics: Readonly<Record<string, readonly Metric[]>> = {
  mailersend:[
    ['cycle_sent','count','period_total'],['cycle_received','count','period_total'],
    ['cycle_limit','count','limit'],['cycle_remaining','count','gauge'],['lifetime_emails_sent','emails','counter'],
    ['resource_used','count','gauge'],['resource_limit','count','limit'],['resource_remaining','count','gauge'],
    ['requests_per_minute_limit','requests','limit'],['retention_days','count','limit'],
    ['purchased_addon','count','gauge'],['daily_event_count','count','period_total']
  ],
  mailgun:[
    ['daily_billable_processed','emails','period_total'],['daily_product_usage','count','period_total'],
    ['daily_event_count','count','period_total']
  ]
}
