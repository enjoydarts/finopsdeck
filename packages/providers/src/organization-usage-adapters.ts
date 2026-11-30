import { currency, decimal, instant, object, previousUtcDay, ProviderError } from '../../plugin-sdk/src/index.ts'
import type { Adapter, RawMetric, ReadContext } from './collectors.ts'

function betterstack(row: Record<string,unknown>, ctx: ReadContext): RawMetric[] {
  const day = previousUtcDay(ctx.asOf).periodStart.slice(0,10)
  const meta = object(row.meta)
  if (meta.product !== 'logs' || meta.dimension !== 'volume' || meta.resolution !== 'day' ||
      meta.unit !== 'bytes' || meta.from !== day || meta.to !== day ||
      !Array.isArray(row.data) || !row.data.length) throw new ProviderError('invalid_response')

  let total = 0n
  const sourceIds = new Set<string>()
  for (const raw of row.data) {
    const item = object(raw)
    if (item.type !== 'usage_logs_volume_item' || typeof item.id !== 'string' || !item.id || sourceIds.has(item.id)) {
      throw new ProviderError('invalid_response')
    }
    sourceIds.add(item.id)
    const values = object(item.attributes).values
    if (!Array.isArray(values) || values.length !== 1) throw new ProviderError('invalid_response')
    const value = object(values[0])
    if (value.date !== day || value.finalized !== true) throw new ProviderError('invalid_response')
    total += BigInt(decimal(value.value,true))
  }
  // Better Stack supplies a calendar date without a reporting timezone.
  return [['previous_day_log_bytes',total.toString()]]
}

function mistral(row: Record<string,unknown>): RawMetric[] {
  const limits = object(row.limits)
  const code = currency(limits.currency)
  const completion = object(limits.completion)
  if (typeof completion.monthly_limit_reached !== 'boolean' ||
      (completion.no_monthly_limit !== undefined && typeof completion.no_monthly_limit !== 'boolean')) {
    throw new ProviderError('invalid_response')
  }
  const metrics: RawMetric[] = []
  if (completion.total_usage != null) metrics.push(['current_spend_against_limit',completion.total_usage,{currency:code}])
  if (completion.no_monthly_limit !== true && completion.usage_limit != null) {
    const amount = decimal(completion.usage_limit)
    if (amount.startsWith('-')) throw new ProviderError('invalid_response')
    metrics.push(['monthly_spend_limit',amount,{currency:code}])
  }
  return metrics
}

const qdrantFields = [
  ['disk','cluster_disk_bytes'],
  ['ram','cluster_ram_bytes']
] as const

function qdrant(row: Record<string,unknown>, ctx: ReadContext): RawMetric[] {
  const now = Date.parse(ctx.asOf)
  const earliest = new Date(now - 3_600_000).toISOString()
  const metrics: RawMetric[] = []
  for (const [field,metric] of qdrantFields) {
    const samples = row[field]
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
      const value = decimal(sample.value === undefined ? '0' : sample.value,true)
      if (!latest || timestamp > latest.timestamp) latest = {timestamp,value}
    }
    if (latest) metrics.push([metric,latest.value,{providerUpdatedAt:latest.timestamp}])
  }
  return metrics
}

export const organizationUsageAdapters: readonly (readonly [string,Adapter])[] = [
  ['betterstack',{path:'/api/v2/usage/logs?dimension=volume&resolution=day',auth:'bearer',
    window:'previous_utc_day_dates_from_to',decode:betterstack}],
  ['mistral',{path:'/v1/admin/spend-limit',auth:'x-api-key',decode:mistral}],
  ['qdrant',{path:'/api/monitoring/v1/accounts/{accountUuid}/cluster/{clusterId}/usage-metrics',
    auth:'qdrant',window:'recent_utc_hour_since_until',decode:qdrant,
    resourceId:credentials => 'cluster/' + credentials.clusterId!.toLowerCase()}]
]
