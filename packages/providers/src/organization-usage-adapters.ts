import {betterstackLogs} from '../betterstack/adapter.ts'
import { decimal, instant, object, ProviderError } from '../../plugin-sdk/src/index.ts'
import { mistralOverage } from '../mistral/adapter.ts'
import type { Adapter, RawMetric, ReadContext } from './collectors.ts'
import { qdrantUsageFields } from './platform-metrics.ts'

function qdrant(row: Record<string,unknown>, ctx: ReadContext): RawMetric[] {
  const now = Date.parse(ctx.asOf)
  const earliest = new Date(now - 3_600_000).toISOString()
  const metrics: RawMetric[] = []
  for (const [field,metric,unit] of qdrantUsageFields) {
    const samples = row[field] ?? row[field.replace(/[A-Z]/g, letter => '_' + letter.toLowerCase())]
    if (samples === undefined) continue
    if (!Array.isArray(samples)) throw new ProviderError('invalid_response')
    let latest: {timestamp: string, value: string} | undefined
    const timestamps = new Set<string>()
    for (const raw of samples) {
      const sample = object(raw)
      const timestamp = instant(sample.timestamp)
      if (timestamp < earliest || timestamp > ctx.asOf || timestamps.has(timestamp)) {
        throw new ProviderError('invalid_response')
      }
      timestamps.add(timestamp)
      // An existing protobuf point can omit its scalar value when it is zero.
      const value = decimal(sample.value === undefined ? '0' : sample.value,unit === 'bytes')
      if (value.startsWith('-') || (unit === 'percent' && Number(value) > 100)) throw new ProviderError('invalid_response')
      if (!latest || timestamp > latest.timestamp) latest = {timestamp,value}
    }
    if (latest) metrics.push([metric,latest.value,{providerUpdatedAt:latest.timestamp}])
  }
  return metrics
}

export const organizationUsageAdapters: readonly (readonly [string,Adapter])[] = [
  ['betterstack',betterstackLogs],
  ['mistral',mistralOverage],
  ['qdrant',{path:'/api/monitoring/v1/accounts/{accountUuid}/cluster/{clusterId}/usage-metrics',
    auth:'qdrant',window:'recent_utc_hour_since_until',decode:qdrant,
    resourceId:credentials => 'cluster/' + credentials.clusterId!.toLowerCase()}]
]
