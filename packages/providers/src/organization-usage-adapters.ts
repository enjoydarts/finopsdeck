import { currency, decimal, instant, object, previousUtcDay, ProviderError } from '../../plugin-sdk/src/index.ts'
import { dimensionId, headroom, nonnegative } from './usage-quantities.ts'
import type { Adapter, RawMetric, ReadContext } from './collectors.ts'
import { qdrantUsageFields } from './platform-metrics.ts'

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
  return [['previous_day_log_bytes',total.toString(),{reportedDate:day}]]
}

export function betterstackCost(row: Record<string,unknown>, ctx: ReadContext): RawMetric[] {
  const day = previousUtcDay(ctx.asOf).periodStart.slice(0,10)
  const meta = object(row.meta)
  if (meta.from !== day || meta.to !== day || !Array.isArray(row.data)) throw new ProviderError('invalid_response')
  const seen = new Set<string>()
  return row.data.map((entry): RawMetric => {
    const item = object(entry)
    const resourceId = dimensionId('product',item.id)
    if (item.type !== 'usage_product' || seen.has(resourceId)) throw new ProviderError('invalid_response')
    seen.add(resourceId)
    return ['previous_day_product_cost',object(item.attributes).cost,{resourceId,coverage:'resource',currency:'USD',reportedDate:day}]
  })
}
export function betterstackPricing(row: Record<string,unknown>): RawMetric[] {
  if (!Array.isArray(row.data)) throw new ProviderError('invalid_response')
  const seen = new Set<string>()
  return row.data.flatMap((entry): RawMetric[] => {
    const item = object(entry)
    const attrs = object(item.attributes)
    const id = dimensionId('price',item.id)
    if (item.type !== 'price' || attrs.currency !== 'USD' || seen.has(id)) throw new ProviderError('invalid_response')
    seen.add(id)
    const period = attrs.period ?? 'once'
    const details = {resourceId:dimensionId(id,attrs.unit ?? 'flat',period),coverage:'resource' as const}
    const metrics: RawMetric[] = []
    if (attrs.price != null) metrics.push(['plan_price',nonnegative(attrs.price),{...details,currency:'USD'}])
    if (attrs.quantity != null) metrics.push(['price_quantity',nonnegative(attrs.quantity),details])
    if (attrs.included != null) {
      const unit = attrs.included_unit ?? attrs.unit
      const included = {...details,resourceId:dimensionId(id,unit,period)}
      if (unit === 'USD') metrics.push(['included_spend',nonnegative(attrs.included),{...included,currency:'USD'}])
      else metrics.push(['included_quantity',nonnegative(attrs.included),included])
    }
    return metrics
  })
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
    if (completion.total_usage != null) metrics.push(['spend_limit_remaining',headroom(amount,nonnegative(completion.total_usage)),{currency:code}])
  }
  if (completion.usage != null) metrics.push(['api_spend_against_limit',completion.usage,{currency:code}])
  if (completion.vibe_usage != null) metrics.push(['vibe_spend_against_limit',completion.vibe_usage,{currency:code}])
  return metrics
}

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
  ['betterstack',{path:'/api/v2/usage/logs?dimension=volume&resolution=day',auth:'bearer',
    window:'previous_utc_day_dates_from_to',history:'day',decode:betterstack}],
  ['mistral',{path:'/v1/admin/spend-limit',auth:'x-api-key',decode:mistral}],
  ['qdrant',{path:'/api/monitoring/v1/accounts/{accountUuid}/cluster/{clusterId}/usage-metrics',
    auth:'qdrant',window:'recent_utc_hour_since_until',decode:qdrant,
    resourceId:credentials => 'cluster/' + credentials.clusterId!.toLowerCase()}]
]
