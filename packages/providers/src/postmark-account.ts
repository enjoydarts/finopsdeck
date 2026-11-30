import { createProviderHttp, decimal, instant, object, ProviderError, validateCredentials,
  type CollectionPage, type CollectionSource, type Manifest, type ProviderObservation } from '../../plugin-sdk/src/index.ts'
import { adapters } from './collectors.ts'
import { collectReports } from './collection-reports.ts'
import { supplementalAdapters } from './supplemental-adapters.ts'

type Credentials = Record<string,string>
const idPattern = /^[1-9]\d{0,18}$/
export const postmarkPageSize = 4

export function postmarkServerManifest(manifest: Manifest): Manifest {
  return {...manifest,fields:[{id:'apiKey',labelKey:'apiKey',kind:'secret',required:true}]}
}

function checkAccount(manifest: Manifest, credentials: Credentials) {
  if (manifest.id !== 'postmark' || manifest.allowedOrigins[0] !== 'https://api.postmarkapp.com') throw new ProviderError('invalid_manifest')
  validateCredentials(manifest,credentials)
}

export async function listPostmarkResources(manifest: Manifest, credentials: Credentials, observedAt: string,
  fetcher: typeof fetch = fetch, cursor?: string) {
  checkAccount(manifest,credentials)
  const now = instant(observedAt,true)
  if (cursor !== undefined && !/^[1-9]\d{0,8}$/.test(cursor)) throw new ProviderError('unsupported_cursor')
  const offset = Number(cursor ?? 0)
  const path = '/servers?count=' + postmarkPageSize + '&offset=' + offset
  const payload = object(await createProviderHttp(manifest,{auth:'postmark-account',path},credentials,fetcher,undefined,now).get())
  const total = Number(decimal(payload.TotalCount,true))
  if (!Number.isSafeInteger(total) || total < 0 || !Array.isArray(payload.Servers) || payload.Servers.length > postmarkPageSize ||
      (offset < total && !payload.Servers.length)) throw new ProviderError('invalid_response')
  const ids = new Set<string>()
  const resources = payload.Servers.map(value => {
    const row = object(value)
    const id = decimal(row.ID,true)
    if (!idPattern.test(id) || ids.has(id) || typeof row.Name !== 'string' || !row.Name.trim() || row.Name.length > 256) {
      throw new ProviderError('invalid_response')
    }
    ids.add(id)
    // The provider's inventory also contains API tokens and webhook configuration. Only ID and name leave this call.
    return {id:'server/' + id,name:row.Name}
  })
  const next = offset + resources.length
  if (resources.length && next > total) throw new ProviderError('invalid_response')
  return {resources,...(next < total ? {nextCursor:String(next)} : {})}
}

async function readServer(manifest: Manifest, credentials: Credentials, resourceId: string, asOf: string, fetcher: typeof fetch) {
  const id = resourceId.slice(7)
  const server = object(await createProviderHttp(manifest,{auth:'postmark-account',path:'/servers/' + id},credentials,fetcher,undefined,asOf).get())
  if (decimal(server.ID,true) !== id) throw new ProviderError('invalid_response')
  if (!Array.isArray(server.ApiTokens) || !server.ApiTokens.length) throw new ProviderError('unauthorized')
  const token = server.ApiTokens[0]
  if (typeof token !== 'string' || !/^[!-~]{1,4096}$/.test(token)) throw new ProviderError('invalid_response')
  // Both adapters use fixed GET /stats/outbound paths on Postmark. The transient server credential never leaves this stack.
  const primary = adapters.get('postmark')!
  const overview = supplementalAdapters.get('postmark')![0]!
  return collectReports(postmarkServerManifest(manifest),{apiKey:token},[primary,overview].map(adapter => ({
    adapter:{...adapter,resourceId:() => resourceId},asOf,resourceId
  })),fetcher)
}

export async function collectPostmarkResourcePage(manifest: Manifest, credentials: Credentials, ids: readonly string[],
  observedAt: string, options: {date?:string;fetcher?:typeof fetch} = {}): Promise<CollectionPage> {
  checkAccount(manifest,credentials)
  const now = instant(observedAt,true)
  if (ids.length > postmarkPageSize || ids.some(id => !id.startsWith('server/') || !idPattern.test(id.slice(7))) ||
      new Set(ids).size !== ids.length) throw new ProviderError('invalid_response')
  // Postmark reports fixed EST dates. The previous reporting day ends at 05:00 UTC.
  const asOf = options.date === undefined ? now :
    new Date(Date.parse(instant(options.date + 'T05:00:00Z',true)) + 86_400_000).toISOString()
  if (asOf > now) return {observations:[]}
  const observations: ProviderObservation[] = []
  const sources: CollectionSource[] = []
  for (const id of ids) {
    try {
      const page = await readServer(manifest,credentials,id,asOf,options.fetcher ?? fetch)
      observations.push(...page.observations.map(point => ({...point,observedAt:now})))
      sources.push({id,status:page.observations.length ? 'available' : 'no_data',...(page.error ? {error:page.error} : {})})
    } catch (error) {
      sources.push({id,status:'unavailable',error:error instanceof ProviderError ? error.code : 'upstream_error'})
    }
  }
  const error = sources.find(source => source.error)?.error
  return {observations,sources,...(error ? {error} : {})}
}

export async function collectPostmarkAccountPage(manifest: Manifest, credentials: Credentials, now: string,
  fetcher: typeof fetch, cursor?: string, date?: string): Promise<CollectionPage> {
  const inventory = await listPostmarkResources(manifest,credentials,now,fetcher,cursor)
  const page = await collectPostmarkResourcePage(manifest,credentials,inventory.resources.map(row => row.id),now,{date,fetcher})
  return {...page,...inventory}
}
