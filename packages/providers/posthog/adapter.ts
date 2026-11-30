import {decimal, instant, object, ProviderError} from '../../plugin-sdk/src/index.ts'
import type {Adapter, RawMetric} from '../src/collectors.ts'

export const posthogBillingPath = '/api/organizations/{organizationUuid}/billing/'
export const posthogOrigins = {us:'https://us.posthog.com',eu:'https://eu.posthog.com'} as const

export function readPosthogSpend(payload: Record<string,unknown>) {
  const metrics: RawMetric[] = []
  const period = payload.billing_period === null ? null : object(payload.billing_period)
  const details: NonNullable<RawMetric[2]> = {currency:'USD'}
  if (period) {
    const start = period.current_period_start === null ? undefined : instant(period.current_period_start)
    const end = period.current_period_end === null ? undefined : instant(period.current_period_end)
    if (start && end) {
      if (start >= end) throw new ProviderError('invalid_response')
      details.periodStart = start
      details.periodEnd = end
    }
  }
  const reportedDate = payload.usage_reported_through
  if (reportedDate != null) {
    if (typeof reportedDate !== 'string') throw new ProviderError('invalid_response')
    details.reportedDate = instant(reportedDate + 'T00:00:00Z').slice(0,10)
  }
  if (payload.current_total_amount_usd !== null) {
    metrics.push(['current_period_spend',decimal(payload.current_total_amount_usd),details])
  }
  if (payload.current_total_amount_usd_after_discount !== null) {
    metrics.push(['current_period_spend_after_discount',decimal(payload.current_total_amount_usd_after_discount),details])
  }
  return {metrics,details}
}

export const posthogAdapter: Adapter = {
  auth:'bearer',path:posthogBillingPath + 'spend/',history:'day',
  resourceId:credentials => 'organization/' + credentials.organizationUuid!.toLowerCase(),
  decode:payload => readPosthogSpend(payload).metrics
}
