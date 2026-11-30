import { decimal, instant, object, previousUtcDay, ProviderError } from '../../plugin-sdk/src/index.ts'
import { previousUtcMonth } from '../../plugin-sdk/src/time.ts'
import type { Adapter, RawMetric, ReadContext } from './collectors.ts'

const railwayQuery = `query WorkspaceUsageContext($workspaceId: String!) {
  workspace(workspaceId: $workspaceId) {
    id
    customer {
      currentUsage
      billingPeriod { start end }
      usageLimit { hardLimit }
    }
  }
}`

function railway(row: Record<string,unknown>, ctx: ReadContext): RawMetric[] {
  // GraphQL can return partial data and errors together in an HTTP 200.
  if (row.errors !== undefined && (!Array.isArray(row.errors) || row.errors.length)) throw new ProviderError('invalid_response')
  const workspace = object(object(row.data).workspace)
  if (typeof workspace.id !== 'string' || 'workspace/' + workspace.id.toLowerCase() !== ctx.resourceId) {
    throw new ProviderError('invalid_response')
  }
  const customer = object(workspace.customer)
  const period = object(customer.billingPeriod)
  const periodStart = instant(period.start)
  const periodEnd = instant(period.end)
  if (ctx.asOf < periodStart || ctx.asOf >= periodEnd) throw new ProviderError('invalid_response')
  const details = {currency:'USD',periodStart,periodEnd}
  const value = decimal(customer.currentUsage)
  if (value.startsWith('-')) throw new ProviderError('invalid_response')
  const metrics: RawMetric[] = [['current_period_resource_cost',value,details]]
  if (customer.usageLimit != null) {
    const cap = object(customer.usageLimit).hardLimit
    if (cap != null) {
      const limit = decimal(cap,true)
      if (limit !== '0') metrics.push(['compute_hard_limit',limit,details])
    }
  }
  return metrics
}

const algoliaFields = [
  ['total_search_requests','daily_search_requests'],
  ['data_size','daily_index_data_size']
] as const

function algolia(row: Record<string,unknown>, ctx: ReadContext): RawMetric[] {
  const period = previousUtcDay(ctx.asOf)
  const metrics: RawMetric[] = []
  for (const [field,metric] of algoliaFields) {
    const points = row[field]
    // The API omits metrics for which it has no data.
    if (points === undefined) continue
    if (!Array.isArray(points) || points.length !== 1) throw new ProviderError('invalid_response')
    const point = object(points[0])
    const time = Number(decimal(point.t,true))
    if (time < Date.parse(period.periodStart) || time >= Date.parse(period.periodEnd)) throw new ProviderError('invalid_response')
    metrics.push([metric,point.v,period])
  }
  return metrics
}

function mailjet(row: Record<string,unknown>): RawMetric[] {
  if (decimal(row.Count,true) !== '1' || decimal(row.Total,true) !== '1' ||
      !Array.isArray(row.Data) || row.Data.length !== 1) throw new ProviderError('invalid_response')
  const counts = object(row.Data[0])
  if (counts.Timeslice !== '' || decimal(counts.APIKeyID,true) === '0') throw new ProviderError('invalid_response')
  return [['lifetime_messages_sent',counts.MessageSentCount]]
}

const grafanaMetrics = new Map([
  ['hl','previous_month_logs_charge'],
  ['hm','previous_month_metrics_charge']
])

function grafana(row: Record<string,unknown>, ctx: ReadContext): RawMetric[] {
  if (!Array.isArray(row.items)) throw new ProviderError('invalid_response')
  const period = previousUtcMonth(ctx.asOf)
  const inclusiveEnd = new Date(Date.parse(period.periodEnd) - 1_000).toISOString()
  const metrics: RawMetric[] = []
  const seen = new Set<string>()
  for (const value of row.items) {
    const item = object(value)
    if (typeof item.dimensionId !== 'string') throw new ProviderError('invalid_response')
    const metric = grafanaMetrics.get(item.dimensionId)
    if (!metric) continue
    const end = instant(item.periodEnd)
    if (seen.has(metric) || instant(item.periodStart) !== period.periodStart || (end !== inclusiveEnd && end !== period.periodEnd)) {
      throw new ProviderError('invalid_response')
    }
    seen.add(metric)
    metrics.push([metric,item.amountDue,{currency:'USD',...period}])
  }
  return metrics
}

export const billingUsageAdapters: readonly (readonly [string,Adapter])[] = [
  ['railway',{path:'/graphql/v2',auth:'bearer',
    graphql:{query:railwayQuery,operationName:'WorkspaceUsageContext',variables:['workspaceId']},
    decode:railway,resourceId:credentials => 'workspace/' + credentials.workspaceId!.toLowerCase()}],
  ['algolia',{path:'/1/usage/total_search_requests,data_size?granularity=daily',auth:'algolia',
    window:'previous_utc_day_start_end_date',decode:algolia,resourceId:credentials => 'application/' + credentials.applicationId}],
  ['mailjet',{path:'/v3/REST/statcounters?CounterSource=ApiKey&CounterTiming=Message&CounterResolution=Lifetime',
    auth:'mailjet',decode:mailjet,resourceId:credentials => 'api-key/' + credentials.keyId}],
  ['grafana',{path:'/api/orgs/{organization}/billed-usage',auth:'bearer',window:'previous_utc_month_parts',
    decode:grafana,resourceId:credentials => 'organization/' + credentials.organization!.toLowerCase()}]
]
