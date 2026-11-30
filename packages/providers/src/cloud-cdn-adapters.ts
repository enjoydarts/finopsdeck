import { currency, decimal, instant, object, previousUtcDay, ProviderError } from '../../plugin-sdk/src/index.ts'
import type { Adapter, RawMetric, ReadContext } from './collectors.ts'
import { bunnyDailyChartFields, bunnyDailyFields } from './platform-metrics.ts'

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
  if (server.ingoing_traffic != null) metrics.push(['inbound_traffic_bytes',server.ingoing_traffic])
  return metrics
}

function bunny(row: Record<string,unknown>, ctx: ReadContext): RawMetric[] {
  const period = previousUtcDay(ctx.asOf)
  return [
    ['daily_bandwidth_bytes',row.TotalBandwidthUsed,period],
    ['daily_requests_served',row.TotalRequestsServed,period],
    ...bunnyDailyFields.flatMap(([field,id]): RawMetric[] => row[field] == null ? [] : [[id,row[field],period]]),
    ...bunnyDailyChartFields.flatMap(([field,id]): RawMetric[] => {
      if (row[field] == null) return []
      const buckets = Object.entries(object(row[field]))
      if (!buckets.length) return []
      let total = 0n
      for (const [date,value] of buckets) {
        const timestamp = instant(/^\d{4}-\d\d-\d\d$/.test(date) ? date + 'T00:00:00Z' : date)
        if (timestamp < period.periodStart || timestamp >= period.periodEnd) throw new ProviderError('invalid_response')
        total += BigInt(decimal(value,true))
      }
      return [[id,total.toString(),period]]
    })
  ]
}

export const cloudCdnAdapters: readonly (readonly [string, Adapter])[] = [
  ['fal', {path:'/v1/account/billing?expand=credits', auth:'key', decode:fal}],
  ['hetzner', {path:'/v1/servers/{serverId}', auth:'bearer', decode:hetzner,
    resourceId:credentials => 'server/' + credentials.serverId}],
  ['bunny', {path:'/statistics?loadBandwidthUsed=true&loadRequestsServed=true&loadOriginTraffic=true&loadOriginResponseTimes=true&loadOriginShieldBandwidth=true&loadErrors=true', auth:'accesskey',
    window:'previous_utc_day_inclusive', history:'day', decode:bunny}]
]
