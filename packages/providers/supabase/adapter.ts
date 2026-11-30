import { decimal, instant, JsonNumber, object, ProviderError } from '../../plugin-sdk/src/index.ts'
import type { Adapter } from '../src/collectors.ts'

function bytes(value: unknown): string {
  if (!(value instanceof JsonNumber)) throw new ProviderError('invalid_response')
  return decimal(value, true)
}

export const supabaseAdapter: Adapter = {
  path:'/v1/projects/{projectId}/config/disk/util',
  auth:'bearer',
  resourceId:credentials => 'project/' + credentials.projectId,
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
