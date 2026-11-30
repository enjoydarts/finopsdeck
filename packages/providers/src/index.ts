export * from './public.ts'
export { ProviderError, type CollectionPage, type CollectionResource, type ProviderErrorCode } from '../../plugin-sdk/src/types.ts'
export { cloudflareAccountMetricIds } from '../cloudflare/finops.ts'
import { createProviderHttp, instant, object, ProviderError, validateCredentials, type CollectionPage, type ProviderContext, type ProviderObservation, type ProviderPlugin } from '../../plugin-sdk/src/index.ts'
import { cloudflarePlugin, collectCloudflarePage, collectCloudflareHistorical } from '../cloudflare/adapter.ts'
import { findProvider } from './catalog.ts'
import type {ProviderSyncRequest} from '../../plugin-sdk/src/metric-definitions.ts'
export type {ProviderSyncRequest} from '../../plugin-sdk/src/metric-definitions.ts'
import { adapters, observations } from './collectors.ts'
import { collectReports, type CollectionReport } from './collection-reports.ts'
import {collectUpstashAccountPage,collectUpstashResourcePage,listUpstashResources,upstashPageSize,upstashHistoryDays,upstashResourceManifest} from './upstash-account.ts'
export {listUpstashResources,collectUpstashResourcePage,upstashPageSize} from './upstash-account.ts'
import { supplementalAdapters } from './supplemental-adapters.ts'

function resourceFor(id: string, credentials: Record<string,string>) {
  if (id === 'github') return 'organization/' + credentials.organization!.toLowerCase()
  if (id === 'vercel') return 'organization/' + credentials.organizationId
  if (id === 'neon' || id === 'sentry') return 'project/' + credentials.projectId
  if (credentials.databaseId) return 'redis/' + credentials.databaseId
  return 'account'
}

export function findPlugin(id: string): ProviderPlugin | undefined {
  const manifest = findProvider(id)
  if (!manifest) return undefined
  if (id === 'cloudflare') return cloudflarePlugin(manifest)
  const adapter = adapters.get(id)
  if (!manifest.synthetic && !adapter) throw new ProviderError('invalid_manifest')
  async function snapshot(ctx: ProviderContext) {
    const read = {manifest:manifest!, asOf:instant(ctx.now,true), resourceId:ctx.resourceId}
    if (manifest!.synthetic) return observations(read, [['sample_balance','42.50',{currency:'USD'}]])
    const payload = object(await ctx.http.get())
    return observations(read, adapter!.decode(payload, read))
  }
  return {
    manifest,
    async validate(ctx) {
      await snapshot(ctx)
      return {ok:true}
    },
    async discover(ctx, cursor) {
      if (cursor !== undefined) throw new ProviderError('unsupported_cursor')
      const observed = await snapshot(ctx)
      const capabilities = manifest.capabilities.filter(cap => observed.some(row => {
        if (cap === 'balance') return row.kind === 'balance'
        if (cap === 'cost') return row.kind === 'cost'
        if (cap === 'quota') return row.kind === 'limit'
        return ['counter','period_total','gauge'].includes(row.kind)
      }))
      return {capabilities, resources:observed.length ? [{id:ctx.resourceId, coverage:observed[0]!.coverage}] : []}
    },
    async collect(ctx, jobId, cursor) {
      if (cursor !== undefined) throw new ProviderError('unsupported_cursor')
      if (jobId !== manifest.jobs[0]!.id) throw new ProviderError('invalid_manifest')
      return {observations:await snapshot(ctx)}
    }
  }
}

/** Collect one snapshot page using only the provider's reviewed route. */
export async function collectProviderPage(id: string, credentials: Record<string,string>, asOf: string, cursor?: string, fetcher: typeof fetch = fetch): Promise<CollectionPage> {
  const plugin = findPlugin(id)
  if (!plugin) throw new ProviderError('unknown_provider')
  const now = instant(asOf,true)
  if (id === 'cloudflare') return collectCloudflarePage(plugin,credentials,now,cursor,fetcher)
  if (id === 'upstash' && !Object.hasOwn(credentials,'databaseId')) return collectUpstashAccountPage(plugin.manifest,credentials,now,fetcher,cursor)
  const manifest = id === 'upstash' ? upstashResourceManifest(plugin.manifest) : plugin.manifest
  const adapter = adapters.get(id)
  const supplemental = supplementalAdapters.get(id)?.filter(report => report.snapshot !== false) ?? []
  if (adapter && supplemental.length && cursor === undefined) {
    validateCredentials(manifest,credentials)
    const resourceId = adapter.resourceId?.(credentials) ?? resourceFor(id,credentials)
    return collectReports(manifest,credentials,[adapter,...supplemental].map(adapter => ({
      adapter,asOf:now,resourceId
    })),fetcher)
  }
  const http = adapter
    ? createProviderHttp(manifest,adapter,credentials,fetcher,undefined,now)
    : {get:async () => { throw new ProviderError('invalid_manifest') }}
  if (!adapter) validateCredentials(manifest,credentials)
  const resourceId = adapter?.resourceId?.(credentials) ?? resourceFor(id,credentials)
  return plugin.collect({now,resourceId,http}, 'snapshot',cursor)
}

function historyAdapters(id: string) {
  const primary = adapters.get(id)
  return [...(primary ? [primary] : []), ...(supplementalAdapters.get(id) ?? [])].filter(report => report.history)
}

export function providerHistoryCadence(id: string): 'day' | 'month' | undefined {
  if (id === 'cloudflare') return 'day'
  const reports = historyAdapters(id)
  return reports.some(report => report.history === 'day') ? 'day' : reports.length ? 'month' : undefined
}

export function providerHistoryFloor(id: string, now: number) {
  const documentedRetention: Record<string,number> = {
    cloudflare:90, openrouter:30, neon:60, upstash:upstashHistoryDays, cloudinary:90, mailersend:183
  }
  const days = documentedRetention[id]
  return days ? new Date(now - days * 86_400_000).toISOString().slice(0,10) : undefined
}

export async function collectProviderHistory(
  id: string, credentials: Record<string,string>, date: string, observedAt: string, fetcher: typeof fetch = fetch, cursor?:string
): Promise<CollectionPage> {
  const declared = findProvider(id)
  if (!declared) throw new ProviderError('unknown_provider')
  const start = instant(date + 'T00:00:00Z',true)
  const end = new Date(Date.parse(start) + 86_400_000).toISOString()
  const now = instant(observedAt,true)
  if (end > now) throw new ProviderError('invalid_timestamp')
  const oldest = providerHistoryFloor(id,Date.parse(now))
  if (oldest && date < oldest) return {observations:[]}
  if (id === 'upstash' && !Object.hasOwn(credentials,'databaseId')) return collectUpstashAccountPage(declared,credentials,now,fetcher,cursor,date)
  if (cursor !== undefined) throw new ProviderError('unsupported_cursor')
  const manifest = id === 'upstash' ? upstashResourceManifest(declared) : declared
  const isMonthEnd = end.slice(8,10) === '01'
  const resourceId = adapters.get(id)?.resourceId?.(credentials) ?? resourceFor(id,credentials)
  const reports = id === 'cloudflare' ? [] : historyAdapters(id).flatMap((adapter): CollectionReport[] => {
      if (adapter.history === 'month' && !isMonthEnd) return []
      const asOf = adapter.window === 'current_utc_billing_month' ? start :
        adapter.window === 'previous_est_day_dates' ? new Date(Date.parse(end) + 21_600_000).toISOString() : end
      if (asOf > now) return []
      return [{adapter,asOf,resourceId}]
    })
  if (id !== 'cloudflare' && !reports.length) return {observations:[]}
  const result = id === 'cloudflare' ? await collectCloudflareHistorical(manifest,credentials,end,fetcher)
    : await collectReports(manifest,credentials,reports,fetcher)
  return {
    ...result,observations:result.observations.filter(point => point.reportedDate === date || (
      point.periodStart && point.periodEnd && point.periodStart < point.periodEnd && point.periodEnd <= now &&
      point.periodEnd > start && point.periodStart < end
    )).map(point => ({...point,observedAt:now}))
  }
}

/** Collect observations for a snapshot within a bounded number of requests. */
export async function collectProvider(id: string, credentials: Record<string,string>, asOf: string, fetcher: typeof fetch = fetch): Promise<readonly ProviderObservation[]> {
  if (id === 'upstash' && !Object.hasOwn(credentials,'databaseId')) {
    const manifest = findProvider(id)!
    const resources = await listUpstashResources(manifest,credentials,asOf,fetcher)
    const points: ProviderObservation[] = []
    for (let index = 0; index < resources.length; index += upstashPageSize) {
      const ids = resources.slice(index,index + upstashPageSize).map(resource => resource.id)
      const page = await collectUpstashResourcePage(manifest,credentials,ids,asOf,{fetcher})
      if (!page.observations.length && page.error) throw new ProviderError(page.error)
      points.push(...page.observations)
    }
    return points
  }
  if (id !== 'cloudflare') return (await collectProviderPage(id,credentials,asOf,undefined,fetcher)).observations

  const points: ProviderObservation[] = []
  const seen = new Set<string>()
  let cursor: string | undefined
  for (let request = 0; request < 10; request++) {
    const page = await collectProviderPage(id,credentials,asOf,cursor,fetcher)
    for (const resource of page.resources ?? []) {
      if (seen.has(resource.id)) throw new ProviderError('invalid_response')
      seen.add(resource.id)
    }
    points.push(...page.observations)
    cursor = page.nextCursor
    if (cursor === undefined) return points
  }
  throw new ProviderError('upstream_error')
}

/** One cancellable collection partition. Historical partitions use a closed UTC date. */
export async function syncProviderPage(id: string, credentials: Record<string,string>, request: ProviderSyncRequest,
  fetcher: typeof fetch = fetch): Promise<CollectionPage> {
  const signal = request.signal
  signal?.throwIfAborted()
  const read: typeof fetch = signal ? (input,init) => fetcher(input,{
    ...init,signal:init?.signal ? AbortSignal.any([signal,init.signal]) : signal
  }) : fetcher
  try {
    if (request.kind === 'snapshot') return await collectProviderPage(id,credentials,request.observedAt,request.cursor,read)
    if (request.kind === 'history') return await collectProviderHistory(id,credentials,request.date,request.observedAt,read,request.cursor)
    throw new ProviderError('invalid_response')
  } finally {
    // A partial source response or a transport timeout can coincide with a caller cancellation.
    signal?.throwIfAborted()
  }
}
