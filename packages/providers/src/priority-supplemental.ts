import { object, ProviderError } from '../../plugin-sdk/src/index.ts'
import { previousUtcMonth } from '../../plugin-sdk/src/time.ts'
import { decodeFreeTierUsage } from '../aws/adapter.ts'
import { betterstackCost, betterstackPricing } from './organization-usage-adapters.ts'
import { anthropicUsage, openaiSpendLimit, openaiUsage } from './report-adapters.ts'
import { openaiSpendAlerts, githubBudgets, digitaloceanPrepayment, digitaloceanLedger } from './budget-reports.ts'
import { railwayDaily, railwayAgent, mistralUsage } from './workspace-usage-reports.ts'
import { openaiUsageFields } from './priority-metrics.ts'
import { scalewayInvoices, scalewayTaxes } from './cloud-cdn-adapters.ts'
import { githubSummary } from './usage-adapters.ts'
import { dimensionId } from './usage-quantities.ts'
import type { RawMetric, ReadContext, SupplementalAdapter } from './collectors.ts'

function digitaloceanInvoices(row: Record<string,unknown>, ctx: ReadContext): RawMetric[] {
  if (!Array.isArray(row.invoices)) throw new ProviderError('invalid_response')
  const period = previousUtcMonth(ctx.asOf)
  const seen = new Set<string>()
  return row.invoices.flatMap((raw): RawMetric[] => {
    const invoice = object(raw)
    if (typeof invoice.invoice_period !== 'string' || !/^\d{4}-(0[1-9]|1[0-2])$/.test(invoice.invoice_period)) throw new ProviderError('invalid_response')
    if (invoice.invoice_period !== period.periodStart.slice(0,7)) return []
    const resourceId = dimensionId('invoice',invoice.invoice_uuid)
    if (seen.has(resourceId)) throw new ProviderError('invalid_response')
    seen.add(resourceId)
    return [['invoice_total',invoice.amount,{...period,resourceId,coverage:'resource',currency:'USD'}]]
  })
}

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
  ['aws',[{path:'/',auth:'aws-freetier',responseFormat:'aws-json',awsOperation:'GetFreeTierUsage',decode:decodeFreeTierUsage}]],
  ['openai',[{path:'/v1/organization/spend_limit',auth:'bearer',decode:openaiSpendLimit},{path:'/v1/organization/spend_alerts?limit=100',auth:'bearer',decode:openaiSpendAlerts},...Object.keys(openaiUsageFields).map(openaiUsage)]],
  ['anthropic',[{path:'/v1/organizations/analytics/usage?limit=1',auth:'anthropic',window:'previous_utc_day_iso',history:'day',decode:anthropicUsage}]],
  ['github',[{path:'/organizations/{organization}/settings/billing/usage/summary',auth:'github',window:'previous_utc_day_parts',history:'day',decode:githubSummary},
    {path:'/organizations/{organization}/settings/billing/budgets?per_page=100',auth:'github',decode:githubBudgets}]],
  ['betterstack',[
    {path:'/api/v2/usage',auth:'bearer',window:'previous_utc_day_dates_from_to',history:'day',decode:betterstackCost},
    {path:'/api/v2/pricing',auth:'bearer',decode:betterstackPricing}
  ]],
  ['digitalocean',[{path:'/v2/customers/my/invoices?per_page=200',auth:'bearer',history:'month',decode:digitaloceanInvoices},
    {path:'/v2/customers/my/prepayment_config',auth:'bearer',decode:digitaloceanPrepayment},
    {path:'/v2/customers/my/billing_history?per_page=200',auth:'bearer',history:'day',decode:digitaloceanLedger}]],
  ['scaleway',[
    {path:'/billing/v2beta1/taxes?organization_id={organizationUuid}&page=1&page_size=100',auth:'x-auth-token',window:'current_utc_billing_month',history:'month',decode:scalewayTaxes},
    {path:'/billing/v2beta1/invoices?organization_id={organizationUuid}&page=1&page_size=100',auth:'x-auth-token',history:'month',decode:scalewayInvoices}
  ]],
  ['railway',[railwayDaily,railwayAgent]],
  ['mistral',[mistralUsage,{path:'/v1/admin/rate-limit',auth:'x-api-key',decode:mistralRates}]]
])
