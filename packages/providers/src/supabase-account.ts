import {createProviderHttp,instant,object,ProviderError,validateCredentials,type CollectionPage,type CollectionResource,
  type CollectionSource,type Manifest,type ProviderObservation} from '../../plugin-sdk/src/index.ts'
import {supabaseAdapter,supabaseUsageReads} from '../supabase/adapter.ts'
import {collectReports} from './collection-reports.ts'

const projectRef = /^[a-z]{1,128}$/
const projectResource = /^project\/[a-z]{1,128}$/
export const supabasePageSize = 4

function accountCredentials(manifest: Manifest,credentials: Record<string,string>) {
  if (manifest.id !== 'supabase' || manifest.allowedOrigins[0] !== 'https://api.supabase.com') throw new ProviderError('invalid_manifest')
  const {projectId: _legacyProject,...account} = credentials
  validateCredentials(manifest,account)
  return account
}

export function supabaseResourceManifest(manifest: Manifest): Manifest {
  return {...manifest,fields:[...manifest.fields,{id:'projectId',kind:'text',labelKey:'projectId',required:true}]}
}

export async function listSupabaseResources(manifest: Manifest,credentials: Record<string,string>,observedAt: string,
  fetcher: typeof fetch = fetch): Promise<CollectionResource[]> {
  const account = accountCredentials(manifest,credentials)
  const endpoint = {auth:'bearer',path:'/v1/projects'} as const
  const result = await createProviderHttp(manifest,endpoint,account,fetcher,undefined,instant(observedAt,true)).get()
  if (!Array.isArray(result)) throw new ProviderError('invalid_response')
  const seen = new Set<string>()
  const projects = result.map(value => {
    const row = object(value)
    // Project URLs use the public ref. Management API responses can also contain an internal ID and host.
    if (typeof row.ref !== 'string' || !projectRef.test(row.ref) || seen.has(row.ref) ||
      typeof row.name !== 'string' || !row.name.trim()) throw new ProviderError('invalid_response')
    seen.add(row.ref)
    return {id:'project/' + row.ref,name:row.name}
  })
  return projects.sort((a,b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
}

export async function collectSupabaseResourcePage(manifest: Manifest,credentials: Record<string,string>,
  resourceIds: readonly string[],observedAt: string,options: {fetcher?:typeof fetch} = {}): Promise<CollectionPage> {
  const account = accountCredentials(manifest,credentials)
  if (resourceIds.length > supabasePageSize || new Set(resourceIds).size !== resourceIds.length ||
    resourceIds.some(id => !projectResource.test(id))) throw new ProviderError('invalid_response')
  const asOf = instant(observedAt,true)
  const scoped = supabaseResourceManifest(manifest)
  const observations: ProviderObservation[] = []
  const sources: CollectionSource[] = []
  // Each project has three concurrent requests. Keep projects sequential within this job.
  for (const id of resourceIds) {
    try {
      const credentials = {...account,projectId:id.slice('project/'.length)}
      const reports = [supabaseAdapter,...supabaseUsageReads].map(adapter => ({adapter,asOf,resourceId:id}))
      const page = await collectReports(scoped,credentials,reports,options.fetcher ?? fetch)
      observations.push(...page.observations)
      sources.push({id,status:page.observations.length ? 'available' : 'no_data',...(page.error ? {error:page.error} : {})})
    } catch (error) {
      sources.push({id,status:'unavailable',error:error instanceof ProviderError ? error.code : 'upstream_error'})
    }
  }
  const error = sources.find(source => source.error)?.error
  return {observations,sources,...(error ? {error} : {})}
}

export async function collectSupabaseAccountPage(manifest: Manifest,credentials: Record<string,string>,observedAt: string,
  fetcher: typeof fetch,cursor?:string): Promise<CollectionPage> {
  if (cursor !== undefined && !projectResource.test(cursor)) throw new ProviderError('unsupported_cursor')
  const inventory = await listSupabaseResources(manifest,credentials,observedAt,fetcher)
  const remaining = cursor ? inventory.filter(project => project.id > cursor) : inventory
  const resources = remaining.slice(0,supabasePageSize)
  const page = await collectSupabaseResourcePage(manifest,credentials,resources.map(resource => resource.id),observedAt,{fetcher})
  return {...page,resources,...(remaining.length > resources.length ? {nextCursor:resources.at(-1)!.id} : {})}
}
