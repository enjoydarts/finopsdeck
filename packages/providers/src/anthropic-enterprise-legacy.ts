import {decimal, instant, ProviderError} from '../../plugin-sdk/src/index.ts'
import {legacyCostDollars,legacyDailyReport,legacyTokenMetrics} from './anthropic-legacy.ts'
import type {Adapter,RawMetric,ReadContext} from './collectors.ts'

const usageDimensions = ['claude_tag_category','claude_tag_user_id','context_window','inference_geo','model','product',
  'rbac_group_id','slack_channel_id','speed']
const costDimensions = [...usageDimensions,'cost_type','token_type']

function enterpriseDay(payload:Record<string,unknown>,ctx:ReadContext,dimensions:readonly string[]) {
  const {row,period} = legacyDailyReport(payload,ctx,dimensions)
  const updated = payload.data_refreshed_at === null ? null : instant(payload.data_refreshed_at)
  if (!row) return
  if (updated === null) throw new ProviderError('invalid_response')
  if (updated < period.periodEnd) return
  return {row,details:{...period,providerUpdatedAt:updated}}
}

export const anthropicEnterpriseLegacyCost:Adapter = {
  auth:'anthropic-legacy',window:'previous_utc_day_iso',history:'day',allowEmpty:true,
  path:'/v1/organizations/analytics/cost_report?bucket_width=1d&limit=1',
  decode(payload,ctx) {
    const day = enterpriseDay(payload,ctx,costDimensions)
    if (!day) return []
    const {row,details} = day
    const metrics:RawMetric[] = [['daily_cost',legacyCostDollars(row),{...details,currency:'USD',
      costEvidence:{reportSource:'anthropic-enterprise-cost-report'}}]]
    if (row.requests != null) metrics.push(['daily_requests',decimal(row.requests,true),details])
    return metrics
  }
}
export const anthropicEnterpriseLegacyUsage:Adapter = {
  auth:'anthropic-legacy',window:'previous_utc_day_iso',history:'day',allowEmpty:true,
  path:'/v1/organizations/analytics/usage_report?bucket_width=1d&limit=1',
  decode(payload,ctx) {
    const day = enterpriseDay(payload,ctx,usageDimensions)
    if (!day) return []
    const {row,details} = day
    const metrics = legacyTokenMetrics(row,details)
    if (row.requests != null) metrics.push(['daily_usage_requests',decimal(row.requests,true),details])
    return metrics
  }
}
