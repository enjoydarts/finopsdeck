import { decimal, object, ProviderError } from '../../plugin-sdk/src/index.ts'
import type { Adapter, RawMetric, ReadContext } from './collectors.ts'
import {bunnyStatistics} from '../bunny/adapter.ts'
import {falBalance} from '../fal/adapter.ts'

function hetzner(row: Record<string,unknown>, ctx: ReadContext): RawMetric[] {
  const server = object(row.server)
  if ('server/' + decimal(server.id,true) !== ctx.resourceId) throw new ProviderError('invalid_response')
  const metrics: RawMetric[] = []
  if (server.outgoing_traffic != null) metrics.push(['outbound_traffic_bytes',server.outgoing_traffic])
  metrics.push(['included_traffic_bytes',server.included_traffic])
  if (server.ingoing_traffic != null) metrics.push(['inbound_traffic_bytes',server.ingoing_traffic])
  return metrics
}

export const cloudCdnAdapters: readonly (readonly [string, Adapter])[] = [
  ['fal',falBalance],
  ['hetzner', {path:'/v1/servers/{serverId}', auth:'bearer', decode:hetzner,
    resourceId:credentials => 'server/' + credentials.serverId}],
  ['bunny',bunnyStatistics]
]
