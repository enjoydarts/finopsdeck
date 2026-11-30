import { combineDecimals, decimal, instant, object, previousUtcDay, ProviderError } from '../../plugin-sdk/src/index.ts'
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

export const hetznerHistory: Adapter = {
  path:'/v1/servers/{serverId}/metrics?type=cpu&type=disk&type=network&step=' + step,
  auth:'bearer', window:'previous_utc_day_start_end', history:'day', snapshot:false,
  resourceId:credentials => 'server/' + credentials.serverId,
  decode(payload, ctx) {
    const period = previousUtcDay(ctx.asOf)
    const start = Date.parse(period.periodStart) / 1_000
    const end = Date.parse(period.periodEnd) / 1_000
    const expected = (end - start) / step
    const metrics = object(payload.metrics)
    if (instant(metrics.start) !== period.periodStart || instant(metrics.end) !== period.periodEnd ||
        decimal(metrics.step,true) !== String(step)) throw new ProviderError('invalid_response')
    const series = object(metrics.time_series)
    const result: RawMetric[] = []
    for (const [field,id] of hetznerHistoricalMetrics) {
      if (series[field] == null) continue
      const values = object(series[field]).values
      if (!Array.isArray(values) || values.length > expected + 1) throw new ProviderError('invalid_response')
      const timestamps = new Set<number>()
      let peak: string | undefined
      for (const point of values) {
        if (!Array.isArray(point) || point.length !== 2) throw new ProviderError('invalid_response')
        const timestamp = Number(decimal(point[0],true))
        if (timestamp < start || timestamp > end || (timestamp - start) % step !== 0 ||
            timestamps.has(timestamp)) throw new ProviderError('invalid_response')
        timestamps.add(timestamp)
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
}
