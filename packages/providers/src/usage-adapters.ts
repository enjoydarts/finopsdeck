import { instant, object, previousUtcDay, ProviderError } from '../../plugin-sdk/src/index.ts'
import { githubAiUsageAdapter } from '../github/billing.ts'
import type { Adapter, RawMetric, ReadContext } from './collectors.ts'
import { neonConsumptionFields } from './platform-metrics.ts'

function single(value: unknown) {
  if (!Array.isArray(value) || value.length !== 1) throw new ProviderError('invalid_response')
  return object(value[0])
}

const neonMetrics = new Map<string,string>(neonConsumptionFields.map(([field,id]) => [field,id]))

export function neonAiGatewayDegraded(flags: unknown) {
  if (flags === undefined) return false
  if (!Array.isArray(flags) || flags.some(flag=>flag !== 'ai_gateway')) throw new ProviderError('invalid_response')
  return flags.length > 0
}

function neonDayBoundary(value: unknown) {
  const normalized = instant(value)
  if (typeof value === 'string' && /\.\d{3}\d*[1-9]/.test(value)) throw new ProviderError('invalid_response')
  return normalized
}

export function neonProjectConsumption(project: Record<string,unknown>, ctx: ReadContext, allowEmpty = false): RawMetric[] | null {
  if (typeof project.project_id !== 'string' || 'project/' + project.project_id !== ctx.resourceId) throw new ProviderError('invalid_response')
  if (allowEmpty && Array.isArray(project.periods) && !project.periods.length) return null
  const period = single(project.periods)
  if (allowEmpty && Array.isArray(period.consumption) && !period.consumption.length) return null
  const bucket = single(period.consumption)
  const window = previousUtcDay(ctx.asOf)
  if (neonDayBoundary(bucket.timeframe_start) !== window.periodStart || neonDayBoundary(bucket.timeframe_end) !== window.periodEnd ||
    !Array.isArray(bucket.metrics)) throw new ProviderError('invalid_response')
  const values = new Map<string,unknown>()
  for (const entry of bucket.metrics) {
    const row = object(entry)
    if (typeof row.metric_name !== 'string' || !neonMetrics.has(row.metric_name) || values.has(row.metric_name)) {
      throw new ProviderError('invalid_response')
    }
    values.set(row.metric_name,row.value)
  }
  // The API can omit individual metrics. Emit only the ones that it actually measured.
  return [...neonMetrics].flatMap(([name,id]): RawMetric[] => values.has(name) ? [[id,values.get(name),window]] : [])
}

function neon(report: Record<string,unknown>, ctx: ReadContext): RawMetric[] {
  if (neonAiGatewayDegraded(report.degraded_sources)) throw new ProviderError('upstream_error')
  return neonProjectConsumption(single(report.projects),ctx) ?? []
}

export const waveAdapters: [string,Adapter][] = [
  ['github',githubAiUsageAdapter],
  ['neon',{auth:'bearer',path:'/api/v2/consumption_history/v2/projects?granularity=daily&org_id={organizationId}&project_ids={projectId}&metrics=' +
    [...neonMetrics.keys()].join(','),window:'previous_utc_day_from_to',history:'day',decode:neon}]
]
