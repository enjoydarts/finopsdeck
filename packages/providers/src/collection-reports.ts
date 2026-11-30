import {
  createProviderHttp, object, ProviderError, type CollectionPage, type CollectionSource, type Manifest, type ProviderErrorCode
} from '../../plugin-sdk/src/index.ts'
import { observations, type Adapter } from './collectors.ts'

export interface CollectionReport {
  adapter: Adapter
  asOf: string
  resourceId: string
}

const errorCode = (error: unknown): ProviderErrorCode => error instanceof ProviderError ? error.code : 'upstream_error'

export async function collectReports(
  manifest: Manifest, values: Record<string,string>, reports: readonly CollectionReport[], fetcher: typeof fetch
): Promise<CollectionPage> {
  if (!reports.length || reports.length > manifest.jobs[0]!.maxRequests) throw new ProviderError('invalid_manifest')
  const points: CollectionPage['observations'][number][] = []
  const sources: CollectionSource[] = []
  const trackSources = manifest.id === 'openai' || manifest.id === 'anthropic'
  let error: ProviderErrorCode | undefined
  let retryAt = 0
  let completed = false
  // Keep simultaneous outbound connections below the Worker runtime limit.
  for (let offset = 0; offset < reports.length; offset += 4) {
    const batch = reports.slice(offset,offset + 4)
    const results = await Promise.allSettled(batch.map(async ({adapter,asOf,resourceId}) => {
      let status: number | undefined
      const observedFetch: typeof fetch = async (input,init) => {
        const response = await fetcher(input,init)
        status = response.status
        return response
      }
      try {
        const http = createProviderHttp(manifest,adapter,values,trackSources ? observedFetch : fetcher,undefined,asOf)
        const payload = await http.get()
        const ctx = {manifest,asOf,resourceId:adapter.resourceId?.(values) ?? resourceId,billingCurrency:values.billingCurrency,
          ...(manifest.id === 'oci' ? {tenancyOcid:values.tenancyOcid} : {})}
        const raw = adapter.decodeResponse ? adapter.decodeResponse(payload,ctx) : adapter.decode(object(payload),ctx)
        return raw.length ? observations(ctx,raw) : []
      } catch (cause) {
        // The reviewed endpoint template and HTTP status contain no account IDs, secrets or response bodies.
        if (trackSources) console.warn('provider_report_failed',manifest.id,adapter.path.split('?')[0],errorCode(cause),status ?? null)
        throw cause
      }
    }))
    for (const [index,result] of results.entries()) {
      const id = batch[index]!.adapter.path.split('?')[0]!
      if (result.status === 'fulfilled') {
        completed = true
        points.push(...result.value)
        if (trackSources) sources.push({id,status:result.value.length ? 'available' : 'no_data'})
      } else {
        const code = errorCode(result.reason)
        error ??= code
        if (trackSources) sources.push({id,status:'unavailable',error:code})
        if (result.reason instanceof ProviderError && result.reason.retryAt) retryAt = Math.max(retryAt,result.reason.retryAt)
      }
    }
  }
  if (!completed || (!points.length && error)) throw new ProviderError(error ?? 'invalid_response',retryAt || undefined)
  return {observations:points, ...(error ? {error} : {}), ...(retryAt ? {retryAt} : {}), ...(trackSources ? {sources} : {})}
}
