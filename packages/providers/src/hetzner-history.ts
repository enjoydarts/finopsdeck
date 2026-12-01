import { combineDecimals, decimal, instant, JsonNumber, previousUtcDay, ProviderError } from '../../plugin-sdk/src/index.ts'
import {lbMetricsPath,serverMetricsPath} from '../../plugin-sdk/src/hetzner.ts'
import {amount,report} from '../hetzner/data.ts'
import type { Adapter, RawMetric } from './collectors.ts'

const step = 300

export const hetznerHistoricalMetrics = [
  ['cpu','daily_sampled_peak_cpu','percent','gauge'],
  ['disk.0.iops.read','daily_sampled_peak_disk_read_operations','operations_per_second','gauge'],
  ['disk.0.iops.write','daily_sampled_peak_disk_write_operations','operations_per_second','gauge'],
  ['disk.0.bandwidth.read','daily_sampled_peak_disk_read_bandwidth','bytes_per_second','gauge'],
  ['disk.0.bandwidth.write','daily_sampled_peak_disk_write_bandwidth','bytes_per_second','gauge'],
  ['network.0.bandwidth.in','daily_sampled_peak_inbound_bandwidth','bytes_per_second','gauge'],
  ['network.0.bandwidth.out','daily_sampled_peak_outbound_bandwidth','bytes_per_second','gauge']
] as const

const packetFields=[['network.0.pps.in','daily_sampled_peak_packets_in_per_second'],['network.0.pps.out','daily_sampled_peak_packets_out_per_second']] as const
const lbFields=[['open_connections','daily_sampled_peak_open_connections'],['connections_per_second','daily_sampled_peak_connections_per_second'],
  ['requests_per_second','daily_sampled_peak_requests_per_second'],['bandwidth.in','daily_sampled_peak_inbound_bandwidth'],
  ['bandwidth.out','daily_sampled_peak_outbound_bandwidth']] as const
function boundary(v:unknown){if(typeof v!=='string'||/\.\d*[1-9]/.test(v))throw new ProviderError('invalid_response');return instant(v)}
function history(lb:boolean):Adapter{return {
  path:lb?lbMetricsPath:serverMetricsPath,
  auth:'bearer', window:'previous_utc_day_start_end', history:'day', snapshot:false,
  resourceId:credentials => (lb?'load-balancer/':'server/') + credentials.serverId,
  decode(payload, ctx) {
    const period = previousUtcDay(ctx.asOf)
    const start = Date.parse(period.periodStart) / 1_000
    const end = Date.parse(period.periodEnd) / 1_000
    const expected = (end - start) / step
    const metrics = report(report(payload).metrics)
    if (boundary(metrics.start) !== period.periodStart || boundary(metrics.end) !== period.periodEnd ||
        amount(metrics.step,true) !== String(step)) throw new ProviderError('invalid_response')
    const series = report(metrics.time_series)
    const result: RawMetric[] = []
    for (const [field,id] of lb ? lbFields : [...hetznerHistoricalMetrics,...packetFields]) {
      if (series[field] == null) continue
      const values = report(series[field]).values
      if (!Array.isArray(values) || values.length > expected + 1) throw new ProviderError('invalid_response')
      const timestamps = new Set<number>()
      let peak: string | undefined
      for (const point of values) {
        if (!Array.isArray(point) || point.length !== 2) throw new ProviderError('invalid_response')
        if(!(point[0] instanceof JsonNumber)||typeof point[1]!=='string')throw new ProviderError('invalid_response')
        const exact=amount(point[0]),timestamp=Number(exact.split('.')[0])
        if(timestamp<start||timestamp>end||timestamp===end&&exact.includes('.'))throw new ProviderError('invalid_response')
        const bucket=start+Math.floor((timestamp-start)/step)*step
        if(timestamps.has(bucket))throw new ProviderError('invalid_response')
        timestamps.add(bucket)
        const value = decimal(point[1])
        if (value.startsWith('-')) throw new ProviderError('invalid_response')
        if (timestamp < end && (peak === undefined || !combineDecimals(value,peak,'subtract').startsWith('-'))) peak = value
      }
      // The API can include the first sample of the next day. It does not enter the peak or count.
      timestamps.delete(end)
      if (timestamps.size === expected && peak !== undefined) result.push([id,peak,period])
    }
    return result
  }
}}
export const hetznerHistory=history(false)
export const hetznerLoadBalancerHistory=history(true)
