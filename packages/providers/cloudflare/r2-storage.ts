import {JsonNumber, object, ProviderError, type Endpoint, type ProviderObservation} from '../../plugin-sdk/src/index.ts'
import {observations} from '../src/observations.ts'
import type {RawMetric, ReadContext} from '../src/collectors.ts'

export const cloudflareR2StorageEndpoint: Endpoint = {
  auth:'bearer',
  path:'/client/v4/accounts/{accountId}/r2/metrics'
}

const classes = {standard:'standard',infrequentAccess:'infrequent_access'}
const states = ['published','uploaded'] as const
const quantities = {metadataSize:'metadata_bytes',objects:'objects',payloadSize:'payload_bytes'}

export function cloudflareR2Storage(value: unknown, ctx: ReadContext): ProviderObservation[] {
  const envelope = object(value)
  const {success, errors, messages} = envelope
  if (success !== true || !Array.isArray(errors) || errors.length !== 0 ||
    (messages !== undefined && (!Array.isArray(messages) || messages.some(message => typeof message !== 'string')))) {
    throw new ProviderError('invalid_response')
  }

  const result = object(envelope.result)
  const metrics: RawMetric[] = []
  // The API reports each class, state, and quantity separately without an additivity guarantee.
  for (const [field, storageClass] of Object.entries(classes)) {
    if (!Object.hasOwn(result,field)) continue
    const storage = object(result[field])
    for (const state of states) {
      if (!Object.hasOwn(storage,state)) continue
      const snapshot = object(storage[state])
      for (const [name, metric] of Object.entries(quantities)) {
        if (!Object.hasOwn(snapshot,name)) continue
        const quantity = snapshot[name]
        if (!(quantity instanceof JsonNumber)) throw new ProviderError('invalid_response')
        metrics.push([`r2_storage_${storageClass}_${state}_${metric}`,quantity,{
          coverage:'account',completeness:'unknown'
        }])
      }
    }
  }
  return metrics.length ? observations({...ctx,asOf:ctx.collectedAt ?? ctx.asOf},metrics) : []
}
