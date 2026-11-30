import {
  createProviderHttp, object, ProviderError, type CollectionPage, type Manifest, type ProviderErrorCode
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
  let error: ProviderErrorCode | undefined
  let retryAt = 0
  let completed = false
  // Keep simultaneous outbound connections below the Worker runtime limit.
  for (let offset = 0; offset < reports.length; offset += 4) {
    const results = await Promise.allSettled(reports.slice(offset,offset + 4).map(async ({adapter,asOf,resourceId}) => {
      const http = createProviderHttp(manifest,adapter,values,fetcher,undefined,asOf)
      const payload = await http.get()
      const ctx = {manifest,asOf,resourceId:adapter.resourceId?.(values) ?? resourceId,billingCurrency:values.billingCurrency,
        ...(manifest.id === 'oci' ? {tenancyOcid:values.tenancyOcid} : {})}
      const raw = adapter.decodeResponse ? adapter.decodeResponse(payload,ctx) : adapter.decode(object(payload),ctx)
      return raw.length ? observations(ctx,raw) : []
    }))
    for (const result of results) {
      if (result.status === 'fulfilled') {
        completed = true
        points.push(...result.value)
      } else {
        error ??= errorCode(result.reason)
        if (result.reason instanceof ProviderError && result.reason.retryAt) retryAt = Math.max(retryAt,result.reason.retryAt)
      }
    }
  }
  if (!completed || (!points.length && error)) throw new ProviderError(error ?? 'invalid_response',retryAt || undefined)
  return {observations:points, ...(error ? {error} : {}), ...(retryAt ? {retryAt} : {})}
}
