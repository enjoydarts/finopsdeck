import { additionalAdapters } from './report-adapters.ts'
import { decimal, instant, object, readDecimalFields, ProviderError, type Endpoint, type Manifest, type ProviderObservation } from '../../plugin-sdk/src/index.ts'

type Details = Pick<ProviderObservation,'currency' | 'providerUpdatedAt' | 'periodStart' | 'periodEnd' | 'resetAt'>
export interface ReadContext {
  readonly manifest: Manifest
  readonly asOf: string
  readonly resourceId: string
}
export type RawMetric = readonly [key: string, value: unknown, details?: Details]
type Decoder = (payload: Record<string,unknown>, ctx: ReadContext) => RawMetric[]
export interface Adapter extends Endpoint { decode: Decoder }

function subtract(left: string, right: string): string {
  const scale = Math.max(left.split('.')[1]?.length ?? 0, right.split('.')[1]?.length ?? 0)
  function scaled(value: string): bigint {
    const [whole, fraction = ''] = value.split('.')
    return BigInt(whole + fraction.padEnd(scale, '0'))
  }
  const difference = scaled(left) - scaled(right)
  const magnitude = (difference < 0n ? -difference : difference).toString().padStart(scale + 1, '0')
  const digits = scale ? magnitude.slice(0,-scale) + '.' + magnitude.slice(-scale) : magnitude
  return (difference < 0n ? '-' : '') + digits
}

function calendarMonth(reference: string) {
  const start = new Date(reference.slice(0,7) + '-01T00:00:00.000Z')
  const end = new Date(start)
  end.setUTCMonth(start.getUTCMonth() + 1)
  return {periodStart:start.toISOString(), periodEnd:end.toISOString()}
}

const balanceFields = ['total_balance','granted_balance','topped_up_balance'].map(id => ({id, path: [id]}))

function deepseek(payload: Record<string,unknown>): RawMetric[] {
  if (!Array.isArray(payload.balance_infos) || payload.balance_infos.length > 2 || typeof payload.is_available !== 'boolean') throw new ProviderError('invalid_response')
  const seen = new Set<string>()
  const metrics: RawMetric[] = []
  for (const info of payload.balance_infos) {
    const row = object(info)
    const currency = row.currency
    if ((currency !== 'USD' && currency !== 'CNY') || seen.has(currency)) throw new ProviderError('invalid_response')
    seen.add(currency)
    for (const [key, value] of readDecimalFields(row, balanceFields)) {
      metrics.push([key, value, {currency}])
    }
  }
  return metrics
}

function openrouter(payload: Record<string,unknown>): RawMetric[] {
  const row = object(payload.data)
  const purchased = decimal(row.total_credits)
  const used = decimal(row.total_usage)
  const usd = {currency:'USD'}
  return [['credits_purchased', purchased, usd], ['credits_used', used, usd], ['remaining_credits', subtract(purchased,used), usd]]
}

function resend(payload: Record<string,unknown>, ctx: ReadContext): RawMetric[] {
  if (payload.object !== 'usage') throw new ProviderError('invalid_response')
  const emails = object(payload.emails)
  const metrics: RawMetric[] = []
  for (const window of ['daily','monthly'] as const) {
    const row = object(emails[window])
    const details: Details = {}
    if (row.resets_at != null) details.resetAt = instant(row.resets_at)
    if (window === 'monthly') {
      const reference = details.resetAt ? new Date(Date.parse(details.resetAt) - 1).toISOString() : ctx.asOf
      Object.assign(details, calendarMonth(reference))
    }
    metrics.push([window + '_emails', row.used, details])
    if (row.limit !== null) metrics.push([window + '_limit', row.limit, details])
  }
  return metrics
}

function upstash(row: Record<string,unknown>): RawMetric[] {
  // The endpoint labels these as today's counters without defining a reset timestamp.
  return [...readDecimalFields(row, [
    {id:'daily_commands', path:['daily_net_commands']},
    {id:'daily_reads', path:['daily_read_requests']},
    {id:'daily_writes', path:['daily_write_requests']}
  ])]
}

function digitalocean(row: Record<string,unknown>): RawMetric[] {
  const details: Details = {currency:'USD'}
  if (row.generated_at != null) details.providerUpdatedAt = instant(row.generated_at)
  const metrics: RawMetric[] = []
  if (row.account_balance !== undefined) metrics.push(['account_balance', row.account_balance, details])
  if (row.month_to_date_usage !== undefined) metrics.push(['month_to_date_usage', row.month_to_date_usage, {
    ...details, ...(details.providerUpdatedAt ? calendarMonth(details.providerUpdatedAt) : {})
  }])
  return metrics
}

function elevenlabs(row: Record<string,unknown>): RawMetric[] {
  const details: Details = {}
  if (row.next_character_count_reset_unix != null) {
    const resetMs = Number(decimal(row.next_character_count_reset_unix,true)) * 1000
    if (!Number.isSafeInteger(resetMs) || resetMs >= 253402300800000) throw new ProviderError('invalid_response')
    details.resetAt = new Date(resetMs).toISOString()
  }
  return [['characters_used', row.character_count, details], ['character_limit', row.character_limit, details]]
}

export const adapters = new Map<string,Adapter>([
  ...additionalAdapters,
  ['deepseek', {path:'/user/balance', auth:'bearer', decode:deepseek}],
  ['openrouter', {path:'/api/v1/credits', auth:'bearer', decode:openrouter}],
  ['resend', {path:'/usage', auth:'bearer', decode:resend}],
  ['upstash', {path:'/v2/redis/stats/{databaseId}?period=1h', auth:'basic', decode:upstash}],
  ['digitalocean', {path:'/v2/customers/my/balance', auth:'bearer', decode:digitalocean}],
  ['elevenlabs', {path:'/v1/user/subscription', auth:'xi-api-key', decode:elevenlabs}]
])

export function observations(ctx: ReadContext, metrics: RawMetric[]): ProviderObservation[] {
  const {manifest, asOf, resourceId} = ctx
  if (!metrics.length) throw new ProviderError('invalid_response')
  return metrics.map(([key, rawValue, details]) => {
    const metric = manifest.metrics.find(m => m.id === manifest.id + '.' + key)
    if (!metric) throw new ProviderError('invalid_manifest')
    return {
      metricId:metric.id, kind:metric.kind, unit:metric.unit, value:decimal(rawValue, metric.unit !== 'money'),
      resourceId, observedAt:asOf, source:manifest.synthetic ? 'fixture' : 'api', quality:manifest.synthetic ? 'manual' : 'actual',
      coverage:resourceId === 'account' ? 'account' : 'resource', completeness:'complete', ...details
    }
  })
}
