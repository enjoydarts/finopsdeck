export * from './public.ts'
export { ProviderError, type CollectionPage, type CollectionResource, type ProviderErrorCode } from '../../plugin-sdk/src/types.ts'
export { cloudflareAccountMetricIds } from '../cloudflare/finops.ts'
import { createProviderHttp, instant, object, ProviderError, validateCredentials, type CollectionPage, type ProviderContext, type ProviderObservation, type ProviderPlugin } from '../../plugin-sdk/src/index.ts'
import { cloudflarePlugin, collectCloudflarePage } from '../cloudflare/adapter.ts'
import { findProvider } from './catalog.ts'
import { adapters, observations } from './collectors.ts'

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
      return {capabilities, resources:[{id:ctx.resourceId, coverage:observed[0]!.coverage}]}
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
  const adapter = adapters.get(id)
  const http = adapter
    ? createProviderHttp(plugin.manifest,adapter,credentials,fetcher,undefined,now)
    : {get:async () => { throw new ProviderError('invalid_manifest') }}
  if (!adapter) validateCredentials(plugin.manifest,credentials)
  let resourceId = 'account'
  if (credentials.databaseId) resourceId = 'redis/' + credentials.databaseId
  if (id === 'github') resourceId = 'organization/' + credentials.organization!.toLowerCase()
  if (id === 'vercel') resourceId = 'organization/' + credentials.organizationId
  if (id === 'neon' || id === 'sentry') resourceId = 'project/' + credentials.projectId
  if (adapter?.resourceId) resourceId = adapter.resourceId(credentials)
  return plugin.collect({now,resourceId,http}, 'snapshot',cursor)
}

/** Collect observations for a snapshot within a bounded number of requests. */
export async function collectProvider(id: string, credentials: Record<string,string>, asOf: string, fetcher: typeof fetch = fetch): Promise<readonly ProviderObservation[]> {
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
