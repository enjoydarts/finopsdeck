import {createProviderHttp,instant,object,previousUtcDay,ProviderError,type CollectionPage,type CollectionResource,type Manifest} from '../../plugin-sdk/src/index.ts'
import {adapters} from './collectors.ts'
import {collectReports} from './collection-reports.ts'
import {supplementalAdapters} from './supplemental-adapters.ts'

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i
const namePattern = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/
export const tursoPageSize = 4

export function tursoResourceManifest(manifest: Manifest): Manifest {
  return {...manifest,fields:[...manifest.fields,{id:'databaseId',kind:'text',labelKey:'databaseId',required:true}]}
}

function tursoCredentials(credentials: Record<string,string>) {
  const {databaseId: _legacy,...account} = credentials
  return account
}

export async function listTursoResources(manifest: Manifest,credentials: Record<string,string>,observedAt: string,
  fetcher: typeof fetch = fetch): Promise<{resources: CollectionResource[]}> {
  const endpoint = {auth:'bearer' as const,path:'/v1/organizations/{organization}/databases'}
  const payload = object(await createProviderHttp(manifest,endpoint,tursoCredentials(credentials),fetcher,undefined,observedAt).get())
  if (!Array.isArray(payload.databases)) throw new ProviderError('invalid_response')
  const ids = new Set<string>()
  const names = new Set<string>()
  return {resources:payload.databases.map(value => {
    const {DbId,Name} = object(value)
    if (typeof DbId !== 'string' || !uuid.test(DbId) || typeof Name !== 'string' || !namePattern.test(Name)) {
      throw new ProviderError('invalid_response')
    }
    const id = 'database/' + DbId.toLowerCase()
    if (ids.has(id) || names.has(Name)) throw new ProviderError('invalid_response')
    ids.add(id)
    names.add(Name)
    return {id,name:Name}
  })}
}

export function collectTursoAccountReports(manifest: Manifest,credentials: Record<string,string>,observedAt: string,
  {date,fetcher = fetch}: {date?:string;fetcher?:typeof fetch} = {}): Promise<CollectionPage> {
  if (date !== undefined) return Promise.resolve({observations:[]})
  const account = tursoCredentials(credentials)
  const reports = supplementalAdapters.get('turso')!
  return collectReports(manifest,account,reports.map(adapter => ({adapter,asOf:observedAt,resourceId:'organization/' + account.organization})),fetcher)
}

export async function collectTursoResourcePage(manifest: Manifest,credentials: Record<string,string>,ids: readonly string[],
  observedAt: string,{date,names,fetcher = fetch}: {date?:string;names?:ReadonlyMap<string,string>;fetcher?:typeof fetch} = {}): Promise<CollectionPage> {
  const current = instant(observedAt,true)
  const asOf = date === undefined ? current : new Date(Date.parse(instant(date + 'T00:00:00Z',true)) + 86_400_000).toISOString()
  if (asOf > current || (date !== undefined && previousUtcDay(asOf).periodStart.slice(0,10) !== date)) throw new ProviderError('invalid_timestamp')
  if (ids.length > tursoPageSize || new Set(ids).size !== ids.length) throw new ProviderError('invalid_response')
  const values = tursoCredentials(credentials)
  const scoped = tursoResourceManifest(manifest)
  const usage = adapters.get('turso')!
  const results = await Promise.allSettled(ids.map(async id => {
    const name = names?.get(id)
    if (!name || !namePattern.test(name) || !id.startsWith('database/') || !uuid.test(id.slice(9))) throw new ProviderError('invalid_response')
    const page = await collectReports(scoped,{...values,databaseId:name},[{
      resourceId:id,asOf,adapter:{...usage,resourceId:undefined,decode(row,context) {
        const reported = object(row.database).uuid
        if (typeof reported !== 'string' || 'database/' + reported.toLowerCase() !== id) throw new ProviderError('invalid_response')
        return usage.decode(row,context)
      }}
    }],fetcher)
    return page.observations.map(point => ({...point,observedAt:current}))
  }))
  const observations = results.flatMap(result => result.status === 'fulfilled' ? result.value : [])
  const sources: NonNullable<CollectionPage['sources']> = results.map((result,index) => result.status === 'fulfilled' ? {
    id:ids[index]!,status:result.value.length ? 'available' : 'no_data'
  } : {id:ids[index]!,status:'unavailable',error:result.reason instanceof ProviderError ? result.reason.code : 'upstream_error'})
  return {observations,sources,error:sources.find(source => source.error)?.error}
}

export async function collectTursoInventoryPage(manifest: Manifest,credentials: Record<string,string>,observedAt: string,
  fetcher: typeof fetch,cursor?:string,date?:string): Promise<CollectionPage> {
  if (cursor !== undefined && (!cursor.startsWith('database/') || !uuid.test(cursor.slice(9)))) throw new ProviderError('unsupported_cursor')
  const {resources} = await listTursoResources(manifest,credentials,observedAt,fetcher)
  const unprocessed = resources.filter(resource => !cursor || resource.id > cursor).sort((a,b) => a.id.localeCompare(b.id))
  const selection = unprocessed.slice(0,tursoPageSize)
  const page = await collectTursoResourcePage(manifest,credentials,selection.map(({id}) => id),observedAt,{
    date,fetcher,names:new Map(selection.map(({id,name}) => [id,name]))
  })
  const account = !cursor && date === undefined ? await collectTursoAccountReports(manifest,credentials,observedAt,{fetcher})
    .catch(cause => ({observations:[],error:cause instanceof ProviderError ? cause.code : 'upstream_error' as const})) : null
  return {...page,resources:selection,observations:[...(account?.observations ?? []),...page.observations],error:page.error ?? account?.error,
    nextCursor:unprocessed.length > selection.length ? selection.at(-1)!.id : undefined}
}
