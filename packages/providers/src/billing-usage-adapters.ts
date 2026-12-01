import {railwayWorkspace} from '../railway/adapter.ts'
import { decimal, instant, object, previousUtcDay, ProviderError } from '../../plugin-sdk/src/index.ts'
import { previousUtcMonth } from '../../plugin-sdk/src/time.ts'
import { dimensionId } from './usage-quantities.ts'
import type { Adapter, RawMetric, ReadContext } from './collectors.ts'
import {algoliaUsage} from '../algolia/adapter.ts'
import {mailjetLifetime} from '../mailjet/adapter.ts'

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
  ['algolia',algoliaUsage],
  ['mailjet',mailjetLifetime],
  ['grafana',{path:'/api/orgs/{organization}/billed-usage',auth:'bearer',window:'previous_utc_month_parts',history:'month',
    allowEmpty:true,decode:grafana,resourceId:credentials => 'organization/' + credentials.organization!.toLowerCase()}]
]
