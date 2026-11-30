import { currency, decimal, instant, object, previousUtcDay, ProviderError, utcCalendarMonth } from '../../plugin-sdk/src/index.ts'
import type { Adapter, RawMetric, ReadContext } from './collectors.ts'

function fal(row: Record<string,unknown>): RawMetric[] {
  const credits = object(row.credits)
  const balance = decimal(credits.current_balance)
  if (balance.startsWith('-')) throw new ProviderError('invalid_response')
  return [['available_credits',balance,{currency:currency(credits.currency)}]]
}

function hetzner(row: Record<string,unknown>, ctx: ReadContext): RawMetric[] {
  const server = object(row.server)
  if ('server/' + decimal(server.id,true) !== ctx.resourceId) throw new ProviderError('invalid_response')
  const metrics: RawMetric[] = []
  if (server.outgoing_traffic != null) metrics.push(['outbound_traffic_bytes',server.outgoing_traffic])
  metrics.push(['included_traffic_bytes',server.included_traffic])
  return metrics
}

function bunny(row: Record<string,unknown>, ctx: ReadContext): RawMetric[] {
  const period = previousUtcDay(ctx.asOf)
  return [
    ['daily_bandwidth_bytes',row.TotalBandwidthUsed,period],
    ['daily_requests_served',row.TotalRequestsServed,period]
  ]
}

function moneyInNanos(money: Record<string,unknown>): bigint {
  // The numeric fields use Protocol Buffer scalar defaults when omitted.
  const unitsText = decimal(money.units ?? '0')
  const nanosText = decimal(money.nanos ?? '0')
  if (unitsText.includes('.') || nanosText.includes('.')) throw new ProviderError('invalid_response')
  const units = BigInt(unitsText)
  const nanos = BigInt(nanosText)
  if (units < -9_223_372_036_854_775_808n || units > 9_223_372_036_854_775_807n ||
      nanos < -999_999_999n || nanos > 999_999_999n || units * nanos < 0n) throw new ProviderError('invalid_response')
  return units * 1_000_000_000n + nanos
}

function scaleway(row: Record<string,unknown>, ctx: ReadContext): RawMetric[] {
  // A full page does not establish that the API included all consumption lines.
  if (!Array.isArray(row.consumptions) || row.consumptions.length >= 100 ||
      decimal(row.total_count,true) !== String(row.consumptions.length)) throw new ProviderError('invalid_response')
  const period = utcCalendarMonth(ctx.asOf)
  const providerUpdatedAt = row.updated_at == null ? undefined : instant(row.updated_at)
  const totals = new Map<string,bigint>()
  for (const entry of row.consumptions) {
    const consumption = object(entry)
    if (typeof consumption.consumer_id !== 'string' ||
        'organization/' + consumption.consumer_id.toLowerCase() !== ctx.resourceId) throw new ProviderError('invalid_response')
    const money = object(consumption.value)
    const code = currency(money.currency_code)
    totals.set(code, (totals.get(code) ?? 0n) + moneyInNanos(money))
  }
  return [...totals].map(([code,nanos]) => ['current_month_consumption',decimal(nanos.toString() + 'e-9'),{
    ...period,currency:code,providerUpdatedAt
  }])
}

export const cloudCdnAdapters: readonly (readonly [string, Adapter])[] = [
  ['fal', {path:'/v1/account/billing?expand=credits', auth:'key', decode:fal}],
  ['hetzner', {path:'/v1/servers/{serverId}', auth:'bearer', decode:hetzner,
    resourceId:credentials => 'server/' + credentials.serverId}],
  ['bunny', {path:'/statistics?loadBandwidthUsed=true&loadRequestsServed=true', auth:'accesskey',
    window:'previous_utc_day_inclusive', decode:bunny}],
  ['scaleway', {path:'/billing/v2beta1/consumptions?organization_id={organizationUuid}&page=1&page_size=100', auth:'x-auth-token',
    window:'current_utc_billing_month', decode:scaleway,
    resourceId:credentials => 'organization/' + credentials.organizationUuid!.toLowerCase()}]
]
