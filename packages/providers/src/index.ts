export * from './public.ts'
export { ProviderError, type ProviderErrorCode } from '../../plugin-sdk/src/types.ts'
import { createProviderHttp, instant, object, ProviderError, validateCredentials, type ProviderContext, type ProviderObservation, type ProviderPlugin } from '../../plugin-sdk/src/index.ts'
import { findProvider } from './catalog.ts'
import { adapters, observations } from './collectors.ts'

export function findPlugin(id: string): ProviderPlugin | undefined {
  const manifest = findProvider(id)
  if (!manifest) return undefined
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

/** Collect a single snapshot, with a new request budget for this connection and run. */
export async function collectProvider(id: string, credentials: Record<string,string>, asOf: string, fetcher: typeof fetch = fetch): Promise<readonly ProviderObservation[]> {
  const plugin = findPlugin(id)
  if (!plugin) throw new ProviderError('unknown_provider')
  const now = instant(asOf,true)
  const adapter = adapters.get(id)
  const http = adapter
    ? createProviderHttp(plugin.manifest,adapter,credentials,fetcher,undefined,now)
    : {get:async () => { throw new ProviderError('invalid_manifest') }}
  if (!adapter) validateCredentials(plugin.manifest,credentials)
  let resourceId = 'account'
  if (credentials.databaseId) resourceId = (id === 'cloudflare' ? 'd1/' : 'redis/') + credentials.databaseId
  if (id === 'github') resourceId = 'organization/' + credentials.organization!.toLowerCase()
  if (id === 'vercel') resourceId = 'organization/' + credentials.organizationId
  if (id === 'neon' || id === 'sentry') resourceId = 'project/' + credentials.projectId
  if (adapter?.resourceId) resourceId = adapter.resourceId(credentials)
  const page = await plugin.collect({now,resourceId,http}, 'snapshot')
  return page.observations
}
