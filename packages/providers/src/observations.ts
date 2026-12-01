import { decimal, ProviderError, type ProviderObservation } from '../../plugin-sdk/src/index.ts'
import type { RawMetric, ReadContext } from './collectors.ts'

export function isCostObservation(point: Pick<ProviderObservation, 'kind' | 'metricId'>): boolean {
  return point.kind === 'cost' || point.metricId === 'datadog.projected_cost' || point.metricId === 'vercel.daily_effective_cost'
}

export function observations(ctx: ReadContext, metrics: RawMetric[]): ProviderObservation[] {
  const {manifest, asOf, resourceId} = ctx
  if (!metrics.length) throw new ProviderError('invalid_response')
  return metrics.map(([key, rawValue, details]) => {
    const metric = manifest.metrics.find(m => m.id === manifest.id + '.' + key)
    if (!metric) throw new ProviderError('invalid_manifest')
    const id = details?.resourceId ?? resourceId
    const unit = details?.unit ?? metric.unit
    const firecrawlTokenEquivalent = unit === 'tokens' &&
      ['firecrawl.remaining_tokens','firecrawl.plan_tokens','firecrawl.period_token_equivalent'].includes(metric.id)
    const count = !firecrawlTokenEquivalent && ['emails','requests','commands','characters','bytes','rows','tokens','images','days','count'].includes(unit)
    const value = decimal(rawValue,count)
    const signedFirecrawlBalance = ['firecrawl.remaining_credits','firecrawl.remaining_tokens'].includes(metric.id)
    const signedFocusQuantity = unit === 'units' && ['vercel.daily_consumed_quantity','vercel.daily_pricing_quantity'].includes(metric.id)
    const signedDiemBalance = metric.id === 'venice.diem_balance' && unit === 'diem'
    const signedVariance = unit==='percent'&&['sumologic.child_usage_change_percent','sumologic.child_usage_wow_change_percent'].includes(metric.id)
    if (value.startsWith('-') && unit !== 'money' && !signedFocusQuantity && !signedDiemBalance && !signedVariance && !signedFirecrawlBalance) throw new ProviderError('invalid_response')
    return {
      metricId:metric.id, kind:metric.kind, unit, value, resourceId:id,
      observedAt:asOf, source:manifest.synthetic ? 'fixture' : 'api', quality:manifest.synthetic ? 'manual' : 'actual',
      coverage:id === 'account' || id.startsWith('organization/') || id.startsWith('workspace/')
        ? 'account' : 'resource',
      completeness:'complete', ...details
    }
  })
}
