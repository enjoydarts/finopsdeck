import {
  createProviderHttp, instant, object, ProviderError, type CollectionPage, type CollectionSource, type Manifest, type ProviderErrorCode, type WithdrawnCost
} from '../../plugin-sdk/src/index.ts'
import { observations, type Adapter } from './collectors.ts'
import type {ResourceMetricRefresh} from '../../plugin-sdk/src/types.ts'
import { anthropicLegacyCost, anthropicLegacyUsage } from './anthropic-legacy.ts'
import { anthropicEnterpriseLegacyCost, anthropicEnterpriseLegacyUsage } from './anthropic-enterprise-legacy.ts'

export interface CollectionReport {
  adapter: Adapter
  asOf: string
  resourceId: string
  collectedAt?: string
  receivedAt?: () => string
  identityOnly?: true
  /** Compatibility reads using the same reporting window as this primary Anthropic report. */
  anthropicCompatibility?: {console:Adapter; enterprise:Adapter}
}

const errorCode = (error: unknown): ProviderErrorCode => error instanceof ProviderError ? error.code : 'upstream_error'
const retryable = new Set<ProviderErrorCode>(['rate_limited','timeout','upstream_error'])
const anthropicCompatibility = new Map<string,{console:Adapter; enterprise:Adapter}>([
  ['/v1/organizations/analytics/cost',{console:anthropicLegacyCost,enterprise:anthropicEnterpriseLegacyCost}],
  ['/v1/organizations/analytics/usage',{console:anthropicLegacyUsage,enterprise:anthropicEnterpriseLegacyUsage}]
])

export async function collectReports(
  manifest: Manifest, values: Record<string,string>, reports: readonly CollectionReport[], fetcher: typeof fetch,
  mode: 'snapshot'|'history' = 'snapshot'
): Promise<CollectionPage> {
  const consoleAdminKey = values.apiKey?.startsWith('sk-ant-admin01-')
  const possibleFallbacks = manifest.id === 'anthropic'
    ? reports.filter(({adapter}) => anthropicCompatibility.has(adapter.path.split('?')[0]!)).length * (consoleAdminKey ? 1 : 2) : 0
  const requestBudget = reports.reduce((total,{adapter}) => total + (adapter.pagination?.maxRequests ?? 1),possibleFallbacks)
  if (!reports.length || requestBudget > manifest.jobs[0]!.maxRequests) throw new ProviderError('invalid_manifest')
  const points: CollectionPage['observations'][number][] = []
  const historical: CollectionPage['observations'][number][] = []
  const withdrawnCosts: WithdrawnCost[] = []
  const resourceRefresh: ResourceMetricRefresh[] = []
  const sources: CollectionSource[] = []
  const refreshed = mode === 'snapshot' && reports.some(({adapter}) => adapter.refreshMetrics) ? new Set<string>() : undefined
  const trackBillingSources = ['pdfco','aircloud','algolia','nanogpt','resend','apify','atlas_cloud','betterstack','brightdata','circleci','civo','cloudinary','deepseek','digitalocean','dnsimple','elevenlabs',
    'fal','gandi','gitlab','heroku','hyperstack','ionos_cloud','mailersend','mailgun','mailjet','matmul_cloud','mistral','northflank','novita','railway','runpod','scaleway',
    'sentry','siliconflow','sumologic','supabase','turso','twilio','upcloud','venice','vultr','wasabi'].includes(manifest.id)
  const logResponseStatus = manifest.id === 'openai' || manifest.id === 'anthropic'
  const trackSources = logResponseStatus || trackBillingSources
  const prioritizeRetries = manifest.id === 'anthropic' || manifest.id === 'qdrant' || trackBillingSources
  let error: ProviderErrorCode | undefined
  let errorHttpStatus: number | undefined
  let planHttpStatus: number | undefined
  let retryAt = 0
  let completed = false
  let billingAccountId: string | undefined
  async function read({adapter,asOf,resourceId,collectedAt,receivedAt,identityOnly}: CollectionReport) {
    let status: number | undefined
    const observedFetch: typeof fetch = async (input,init) => {
      const response = await fetcher(input,init)
      status = response.status
      return response
    }
    try {
      const http = createProviderHttp(manifest,adapter,values,logResponseStatus ? observedFetch : fetcher,undefined,asOf)
      const payload = await (adapter.pagination ? adapter.pagination.read(http,asOf) : http.get())
      const receipt = receivedAt ? instant(receivedAt(),true) : undefined
      const requestedWindow = manifest.id === 'twilio' ||
        ['elevenlabs','mailgun','mailjet','mailersend'].includes(manifest.id) && adapter.history === 'day'
      const ctx = {manifest,asOf:requestedWindow ? asOf : receipt ?? asOf,
        collectedAt:requestedWindow ? receipt ?? collectedAt : collectedAt,
        resourceId:adapter.resourceId?.(values) ?? resourceId,billingCurrency:values.billingCurrency,
        ...(manifest.id === 'oci' ? {tenancyOcid:values.tenancyOcid} : {})}
      const raw = adapter.decodeResponse ? adapter.decodeResponse(payload,ctx) : adapter.decode(object(payload),ctx)
      const archive = adapter.decodeSnapshotArchive?.(object(payload),ctx) ?? []
      let embedded:CollectionPage|undefined
      if(mode==='snapshot'&&!identityOnly&&adapter.embeddedReport){
        const id=adapter.embeddedReport.source
        try {
          const details=adapter.embeddedReport.decode(object(payload),ctx)
          embedded={observations:details.metrics.length?observations(ctx,details.metrics):[],refreshResourceMetrics:details.refresh,
            sources:[{id,status:details.metrics.length?'available':'no_data'}]}
        } catch(cause) {
          const error=errorCode(cause)
          embedded={observations:[],sources:[{id,status:'unavailable',error}],error}
        }
      }
      return {points:!identityOnly && raw.length ? observations(ctx,raw) : [],historical:archive.length ? observations(ctx,archive) : [],
        embedded,
        refresh:mode==='snapshot'&&!identityOnly?adapter.decodeResourceRefresh?.(object(payload),ctx):undefined,
        withdrawnCosts:adapter.decodeWithdrawnCosts?.(object(payload),ctx) ?? [],
        billingAccountId:adapter.decodeBillingAccountId?.(object(payload))}
    } catch (cause) {
      // Only reviewed paths, status and normalized codes are recorded for diagnostics.
      if (logResponseStatus) console.warn('provider_report_failed',manifest.id,adapter.path.split('?')[0],errorCode(cause),status ?? null)
      throw cause
    }
  }
  // Keep simultaneous outbound connections below the Worker runtime limit.
  for (let offset = 0; offset < reports.length; offset += 4) {
    const batch = reports.slice(offset,offset + 4)
    const sourceIds = batch.map(({adapter}) => adapter.source ?? adapter.path.split('?')[0]!)
    const results = await Promise.allSettled(batch.map(async (report,index) => {
      try {
        return await read(report)
      } catch (cause) {
        const compatible = manifest.id === 'anthropic' && cause instanceof ProviderError && cause.httpStatus === 404
          ? anthropicCompatibility.get(sourceIds[index]!) : undefined
        if (!compatible) throw cause
        const legacy = report.anthropicCompatibility ?? compatible
        const readCompatibility = (adapter: Adapter) => {
          sourceIds[index] = adapter.path.split('?')[0]!
          return read({...report,adapter})
        }
        if (consoleAdminKey) return readCompatibility(legacy.console)
        try {
          return await readCompatibility(legacy.enterprise)
        } catch (enterpriseError) {
          if (!(enterpriseError instanceof ProviderError) || ![401,403,404].includes(enterpriseError.httpStatus ?? 0)) throw enterpriseError
          return readCompatibility(legacy.console)
        }
      }
    }))
    if (manifest.id === 'wasabi') {
      const account = results[sourceIds.indexOf('wasabi-account-stats')]
      const bucketIndex = sourceIds.indexOf('wasabi-bucket-stats')
      const bucket = results[bucketIndex]
      if (account?.status === 'fulfilled' && bucket?.status === 'fulfilled' &&
          account.value.billingAccountId && bucket.value.billingAccountId &&
          account.value.billingAccountId !== bucket.value.billingAccountId) {
        results[bucketIndex] = {status:'rejected',reason:new ProviderError('invalid_response')}
      }
    }
    for (const [index,result] of results.entries()) {
      const id = sourceIds[index]!
      const {adapter} = batch[index]!
      const status = result.status === 'rejected' && result.reason instanceof ProviderError ? result.reason.httpStatus : undefined
      const noResource = adapter.optionalNotFound && status === 404
      if ((result.status === 'fulfilled' || noResource) && !batch[index]!.identityOnly) {
        for (const metric of adapter.refreshMetrics ?? []) refreshed?.add(manifest.id + '.' + metric)
      }
      if (result.status === 'fulfilled') {
        if (!batch[index]!.identityOnly) completed = true
        points.push(...result.value.points)
        historical.push(...result.value.historical)
        withdrawnCosts.push(...result.value.withdrawnCosts)
        if(result.value.refresh) resourceRefresh.push(...result.value.refresh)
        billingAccountId ??= result.value.billingAccountId
        if (trackSources) sources.push({
          id,status:result.value.points.length || result.value.historical.length || (id !== 'matmul-ledger' && result.value.withdrawnCosts.length) ||
            result.value.billingAccountId ? 'available' : 'no_data'
        })
        const embedded=result.value.embedded
        if(embedded){
          points.push(...embedded.observations)
          resourceRefresh.push(...embedded.refreshResourceMetrics??[])
          if(trackSources) sources.push(...embedded.sources??[])
          error??=embedded.error
        }
      } else {
        if (noResource) {
          completed = true
          if (trackSources) sources.push({id,status:'no_data'})
          if(mode==='snapshot'&&!batch[index]!.identityOnly) resourceRefresh.push(...adapter.notFoundResourceRefresh??[])
          continue
        }
        const code = errorCode(result.reason)
        if(trackSources&&mode==='snapshot'&&!batch[index]!.identityOnly&&adapter.embeddedReport) sources.push({id:adapter.embeddedReport.source,status:'unavailable',error:code})
        const planRequired = (manifest.id === 'dnsimple' && status === 412) ||
          (manifest.id === 'mistral' && values.mistralScope === 'standard' && status === 402)
        if (planRequired) planHttpStatus = status
        if (trackSources) sources.push(planRequired ? {id,status:'unavailable',restriction:'plan_required'} : {id,status:'unavailable',error:code})
        if (planRequired || batch[index]!.identityOnly || adapter.optionalPermission && status === 403) continue
        if (!error || (prioritizeRetries && (code === 'rate_limited' || retryable.has(code) && !retryable.has(error)))) {
          error = code
          errorHttpStatus = status
        }
        if (result.reason instanceof ProviderError && result.reason.retryAt) retryAt = Math.max(retryAt,result.reason.retryAt)
      }
    }
  }
  if (!completed || (!points.length && !historical.length && !withdrawnCosts.length && !refreshed?.size && !resourceRefresh.length && error)) {
    const planRestricted = !error && planHttpStatus !== undefined
    throw new ProviderError(error ?? (planRestricted ? 'upstream_error' : 'invalid_response'),retryAt || undefined,
      errorHttpStatus ?? (planRestricted ? planHttpStatus : undefined),trackBillingSources || manifest.id === 'anthropic' ? sources : undefined)
  }
  const identifiedMetric = manifest.id === 'atlas_cloud' ? 'atlas_cloud.daily_model_cost' :
    manifest.id === 'brightdata' ? 'brightdata.daily_cost' : undefined
  const identifiedPoints = identifiedMetric && billingAccountId ?
    points.map(point => point.metricId === identifiedMetric
      ? {...point,costEvidence:{...point.costEvidence,billingAccountId}} : point) : points
  return {observations:identifiedPoints, ...(historical.length ? {historicalObservations:historical} : {}),
    ...(resourceRefresh.length ? {refreshResourceMetrics:resourceRefresh} : {}),
    ...(withdrawnCosts.length ? {withdrawnCosts} : {}),
    ...(error ? {error} : {}), ...(retryAt ? {retryAt} : {}), ...(trackSources ? {sources} : {}),
    ...(refreshed ? {refreshMetricIds:[...refreshed]} : {})}
}
