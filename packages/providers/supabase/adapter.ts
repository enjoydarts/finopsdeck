import { decimal, instant, JsonNumber, object, ProviderError } from '../../plugin-sdk/src/index.ts'
import type { Adapter, RawMetric } from '../src/collectors.ts'
import { supabaseServiceFields } from '../src/platform-metrics.ts'

function bytes(value: unknown): string {
  if (!(value instanceof JsonNumber)) throw new ProviderError('invalid_response')
  return decimal(value, true)
}

const resourceId = (credentials: Readonly<Record<string,string>>) => 'project/' + credentials.projectId

export const supabaseAdapter: Adapter = {
  path:'/v1/projects/{projectId}/config/disk/util',
  auth:'bearer',
  resourceId,
  decode(payload) {
    const metrics = object(payload.metrics)
    const details = {providerUpdatedAt:instant(payload.timestamp)}
    const used = bytes(metrics.fs_used_bytes)
    const available = bytes(metrics.fs_avail_bytes)
    const total = bytes(metrics.fs_size_bytes)
    // Reserved filesystem blocks can make available space smaller than total minus used.
    if (BigInt(used) + BigInt(available) > BigInt(total)) throw new ProviderError('invalid_response')
    return [
      ['filesystem_used_bytes',used,details],
      ['filesystem_available_bytes',available,details],
      ['filesystem_total_bytes',total,details]
    ]
  }
}

export const supabaseUsageReads: readonly Adapter[] = [
  {
    path:'/v1/projects/{projectId}/analytics/endpoints/usage.api-counts?interval=1hr',
    auth:'bearer', resourceId,
    decode(payload, ctx) {
      if (payload.error != null || !Array.isArray(payload.result)) throw new ProviderError('invalid_response')
      const timestamps = new Set<string>()
      let latest: {timestamp: string, values: Record<string,unknown>} | undefined
      for (const raw of payload.result) {
        const values = object(raw)
        const timestamp = instant(values.timestamp)
        if (timestamp > ctx.asOf || timestamps.has(timestamp)) throw new ProviderError('invalid_response')
        timestamps.add(timestamp)
        if (!latest || timestamp > latest.timestamp) latest = {timestamp,values}
      }
      if (!latest) return []
      const {timestamp,values} = latest
      const details = {providerUpdatedAt:timestamp}
      return supabaseServiceFields.flatMap(([field,id]): RawMetric[] => values[field] == null ? [] : [[id,values[field],details]])
    }
  },
  {
    path:'/v1/projects/{projectId}/analytics/endpoints/usage.api-requests-count',
    auth:'bearer', resourceId,
    decode(payload) {
      if (payload.error != null || !Array.isArray(payload.result) || payload.result.length > 1) throw new ProviderError('invalid_response')
      return payload.result.map(row => ['api_requests',object(row).count])
    }
  }
]
