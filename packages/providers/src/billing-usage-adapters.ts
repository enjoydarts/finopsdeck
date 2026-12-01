import {railwayWorkspace} from '../railway/adapter.ts'
import { combineDecimals, decimal, instant, object, previousUtcDay, ProviderError } from '../../plugin-sdk/src/index.ts'
import { previousUtcMonth } from '../../plugin-sdk/src/time.ts'
import { dimensionId } from './usage-quantities.ts'
import type { Adapter, RawMetric, ReadContext } from './collectors.ts'
import { algoliaUsageFields } from './platform-metrics.ts'
import { mailjetCounters } from './service-metrics.ts'

function algolia(row: Record<string,unknown>, ctx: ReadContext): RawMetric[] {
  const period = previousUtcDay(ctx.asOf)
  const metrics: RawMetric[] = []
  for (const [field,metric] of algoliaUsageFields) {
    const points = row[field]
    // The API omits metrics for which it has no data.
    if (points === undefined) continue
    if (!Array.isArray(points) || points.length !== 1) throw new ProviderError('invalid_response')
    const point = object(points[0])
    const time = Number(decimal(point.t,true))
    if (time < Date.parse(period.periodStart) || time >= Date.parse(period.periodEnd)) throw new ProviderError('invalid_response')
    metrics.push([metric,point.v,period])
  }
  const search = metrics.find(([id]) => id === 'daily_search_requests')
  const suggestions = metrics.find(([id]) => id === 'daily_query_suggestions_search_requests')
  if (search && suggestions) {
    const billable = decimal(combineDecimals(decimal(search[1],true),decimal(suggestions[1],true),'subtract'),true)
    metrics.push(['daily_billed_search_requests',billable,period])
  }
  return metrics
}

function mailjet(row: Record<string,unknown>): RawMetric[] {
  if (decimal(row.Count,true) !== '1' || decimal(row.Total,true) !== '1' ||
      !Array.isArray(row.Data) || row.Data.length !== 1) throw new ProviderError('invalid_response')
  const counts = object(row.Data[0])
  if (counts.Timeslice !== '' || decimal(counts.APIKeyID,true) === '0') throw new ProviderError('invalid_response')
  const metrics: RawMetric[] = [['lifetime_messages_sent',counts.MessageSentCount]]
  for (const [field,id] of mailjetCounters) if (counts[field] != null) metrics.push([id,counts[field]])
  return metrics
}

const grafanaMetrics = new Map<string, {id:string;name:string}>([
  ['hl',{id:'previous_month_logs_charge',name:'Logs'}],
  ['hm',{id:'previous_month_metrics_charge',name:'Metrics'}]
])

function grafana(row: Record<string,unknown>, ctx: ReadContext): RawMetric[] {
  if (!Array.isArray(row.items)) throw new ProviderError('invalid_response')
  const period = previousUtcMonth(ctx.asOf)
  const inclusiveEnd = new Date(Date.parse(period.periodEnd) - 1_000).toISOString()
  const metrics: RawMetric[] = []
  const seen = new Set<string>()
  for (const value of row.items) {
    const item = object(value)
    const dimension = item.dimensionId
    if (typeof dimension !== 'string' || !dimension.trim()) throw new ProviderError('invalid_response')
    const resourceId = dimensionId(ctx.resourceId,dimension)
    const end = instant(item.periodEnd)
    if (seen.has(dimension) || instant(item.periodStart) !== period.periodStart || (end !== inclusiveEnd && end !== period.periodEnd)) {
      throw new ProviderError('invalid_response')
    }
    seen.add(dimension)
    // Each top-level row is the organization result for this dimension. Its nested stack usage can overlap.
    if (item.amountDue != null) {
      const metric = grafanaMetrics.get(dimension)
      const name = typeof item.dimensionName === 'string' ? item.dimensionName.trim() : ''
      metrics.push([metric?.id ?? 'previous_month_product_charge',item.amountDue,{
        ...period,currency:'USD',costEvidence:{billingAccountId:ctx.resourceId,serviceName:metric?.name ?? (name || dimension)},
        ...(metric ? {} : {resourceId,coverage:'resource'})
      }])
    }
    for (const [field,id] of [['includedUsage','previous_month_included'],['totalUsage','previous_month_used'],['overage','previous_month_overage']] as const) {
      if (item[field] == null) continue
      if (typeof item.unit !== 'string' || !item.unit.trim()) throw new ProviderError('invalid_response')
      metrics.push([id,item[field],{...period,resourceId:dimensionId(resourceId,item.unit),coverage:'resource'}])
    }
  }
  return metrics
}

export const billingUsageAdapters: readonly (readonly [string,Adapter])[] = [
  ['railway',railwayWorkspace],
  ['algolia',{path:'/1/usage/' + algoliaUsageFields.map(([field]) => field).join(',') + '?granularity=daily',auth:'algolia',
    window:'previous_utc_day_start_end_date',history:'day',decode:algolia,resourceId:credentials => 'application/' + credentials.applicationId}],
  ['mailjet',{path:'/v3/REST/statcounters?CounterSource=ApiKey&CounterTiming=Message&CounterResolution=Lifetime',
    auth:'mailjet',decode:mailjet,resourceId:credentials => 'api-key/' + credentials.keyId}],
  ['grafana',{path:'/api/orgs/{organization}/billed-usage',auth:'bearer',window:'previous_utc_month_parts',history:'month',
    allowEmpty:true,decode:grafana,resourceId:credentials => 'organization/' + credentials.organization!.toLowerCase()}]
]
