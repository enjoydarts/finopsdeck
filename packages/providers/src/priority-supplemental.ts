import { object, ProviderError } from '../../plugin-sdk/src/index.ts'
import { betterstackCost, betterstackPricing } from './organization-usage-adapters.ts'
import { anthropicUsage, openaiSpendLimit, openaiUsage } from './report-adapters.ts'
import { openaiSpendAlerts } from './budget-reports.ts'
import { digitalOceanBillingReports } from './digitalocean-billing.ts'
import { railwayDaily, railwayAgent, mistralUsage } from './workspace-usage-reports.ts'
import { openaiUsageFields } from './priority-metrics.ts'
import { scalewayInvoices, scalewayTaxes } from './cloud-cdn-adapters.ts'
import { githubBudgetsAdapter, githubUsageSummaryAdapter } from '../github/billing.ts'
import { dimensionId } from './usage-quantities.ts'
import type { RawMetric, ReadContext, SupplementalAdapter } from './collectors.ts'

function mistralRates(row: Record<string,unknown>): RawMetric[] {
  const metrics: RawMetric[] = [['requests_per_second_limit',row.requests_per_second]]
  if (Array.isArray(row.tokens_limits_by_model)) return metrics // An unkeyed row cannot identify a model.
  for (const [model,raw] of Object.entries(object(row.tokens_limits_by_model))) {
    const limits = object(raw)
    const details = {resourceId:dimensionId('model',model),coverage:'resource' as const}
    for (const [field,id] of [['tokens_per_minute','tokens_per_minute_limit'],['tokens_per_month','tokens_per_month_limit']] as const) {
      if (limits[field] != null) metrics.push([id,limits[field],details])
    }
  }
  return metrics
}

export const prioritySupplemental = new Map<string,readonly SupplementalAdapter[]>([
  ['openai',[{path:'/v1/organization/spend_limit',auth:'bearer',decode:openaiSpendLimit},{path:'/v1/organization/spend_alerts?limit=100',auth:'bearer',decode:openaiSpendAlerts},...Object.keys(openaiUsageFields).map(openaiUsage)]],
  ['anthropic',[{path:'/v1/organizations/analytics/usage?limit=1',auth:'anthropic',window:'previous_utc_day_iso',history:'day',decode:anthropicUsage}]],
  ['github',[githubUsageSummaryAdapter,githubBudgetsAdapter]],
  ['betterstack',[
    {path:'/api/v2/usage',auth:'bearer',window:'previous_utc_day_dates_from_to',history:'day',decode:betterstackCost},
    {path:'/api/v2/pricing',auth:'bearer',decode:betterstackPricing}
  ]],
  ['digitalocean',digitalOceanBillingReports],
  ['scaleway',[
    {path:'/billing/v2beta1/taxes?organization_id={organizationUuid}&page=1&page_size=100',auth:'x-auth-token',window:'current_utc_billing_month',history:'month',decode:scalewayTaxes},
    {path:'/billing/v2beta1/invoices?organization_id={organizationUuid}&page=1&page_size=100',auth:'x-auth-token',history:'month',decode:scalewayInvoices}
  ]],
  ['railway',[railwayDaily,railwayAgent]],
  ['mistral',[mistralUsage,{path:'/v1/admin/rate-limit',auth:'x-api-key',decode:mistralRates}]]
])
