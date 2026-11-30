import { createProviderHttp, instant, object, ProviderError, type CollectionPage, type Manifest } from '../../plugin-sdk/src/index.ts'
import { observations, type RawMetric } from './collectors.ts'

// Provisioning API billing_usage returns plans with date-only subscription cycles.
// https://cloudinary.com/documentation/provisioning_api#tag/Billing-Usage
export async function collectCloudinaryAccount(manifest: Manifest, credentials: Record<string,string>,
  observedAt: string, fetcher: typeof fetch = fetch): Promise<CollectionPage> {
  if (manifest.id !== 'cloudinary' || manifest.allowedOrigins[0] !== 'https://api.cloudinary.com') throw new ProviderError('invalid_manifest')
  const asOf = instant(observedAt,true)
  const id = credentials.provisioningAccountId
  if (!id || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(id) || credentials.cloudName !== undefined) throw new ProviderError('invalid_credentials')
  const report = await createProviderHttp(manifest,{
    auth:'cloudinary',path:'/v1_1/provisioning/accounts/' + id + '/billing_usage'
  },credentials,fetcher,undefined,asOf).get()
  if (!Array.isArray(report)) throw new ProviderError('invalid_response')
  const day = asOf.slice(0,10)
  let resourceId: string | undefined
  const metrics: RawMetric[] = []
  for (const rawPlan of report) {
    const plan = object(rawPlan)
    if (!Array.isArray(plan.metric_usage)) throw new ProviderError('invalid_response')
    for (const rawMetric of plan.metric_usage) {
      const metric = object(rawMetric)
      if (metric.metric !== 'credit') continue
      if (!Array.isArray(metric.cycles)) throw new ProviderError('invalid_response')
      for (const rawCycle of metric.cycles) {
        const cycle = object(rawCycle)
        const start = instant(String(cycle.from_day) + 'T00:00:00Z').slice(0,10)
        const end = instant(String(cycle.to_day) + 'T00:00:00Z').slice(0,10)
        if (start > end) throw new ProviderError('invalid_response')
        if (day < start || day > end) continue
        // Multiple overlapping plans cannot establish a unique account total.
        if (resourceId !== undefined) throw new ProviderError('invalid_response')
        // Retain the provider's civil date labels without inventing a reset timestamp or source timezone.
        resourceId = 'account/credit-cycle/' + start + '/' + end
        const scope = {coverage:'account' as const}
        if (cycle.usage != null) metrics.push(['credits_used',cycle.usage,scope])
        if (metric.limit != null) metrics.push(['credit_limit',metric.limit,scope])
      }
    }
  }
  const points = metrics.length && resourceId ? observations({manifest,asOf,resourceId},metrics) : []
  return {observations:points,sources:[{id:'billing_usage',status:points.length ? 'available' : 'no_data'}]}
}
