import {createProviderHttp,instant,previousUtcDay,ProviderError,type CollectionPage,type CollectionResource,type CollectionSource,type Manifest} from '../../plugin-sdk/src/index.ts'
import {tursoInventoryPath} from '../../plugin-sdk/src/turso.ts'
import {applyTursoSubscription,checked,envelope} from '../turso/adapter.ts'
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

async function readInventory(manifest: Manifest,credentials: Record<string,string>,observedAt: string,fetcher:typeof fetch) {
  const endpoint = {auth:'bearer' as const,path:tursoInventoryPath}
  const rows = envelope(await createProviderHttp(manifest,endpoint,tursoCredentials(credentials),fetcher,undefined,observedAt).get(),'databases')
  if (!Array.isArray(rows)) throw new ProviderError('invalid_response')
  const ids = new Set<string>()
  const names = new Set<string>()
  return rows.map(value => {
    const {DbId,Name} = checked(value)
    if (typeof DbId !== 'string' || !uuid.test(DbId) || typeof Name !== 'string' || !namePattern.test(Name)) {
      throw new ProviderError('invalid_response')
    }
    const id = 'database/' + DbId.toLowerCase()
    if (ids.has(id) || names.has(Name)) throw new ProviderError('invalid_response')
    ids.add(id)
    names.add(Name)
    return {id,name:Name}
  })
}

export async function listTursoResources(manifest: Manifest,credentials: Record<string,string>,observedAt: string,
  fetcher: typeof fetch = fetch): Promise<{resources: CollectionResource[];sources:CollectionSource[]}> {
  const id='turso-database-inventory'
  try {
    const resources=await readInventory(manifest,credentials,observedAt,fetcher)
    return {resources,sources:[{id,status:resources.length?'available':'no_data'}]}
  } catch(cause) {
    const error=cause instanceof ProviderError?cause:new ProviderError('upstream_error')
    throw new ProviderError(error.code,error.retryAt,error.httpStatus,[{id,status:'unavailable',error:error.code}])
  }
}

export function collectTursoAccountReports(manifest: Manifest,credentials: Record<string,string>,observedAt: string,
  {date,fetcher = fetch,receivedAt}: {date?:string;fetcher?:typeof fetch;receivedAt?:()=>string} = {}): Promise<CollectionPage> {
  if (date !== undefined) return Promise.resolve({observations:[]})
  const account = tursoCredentials(credentials)
  const reports = supplementalAdapters.get('turso')!
  return collectReports(manifest,account,reports.map(adapter => ({adapter,asOf:observedAt,receivedAt,resourceId:'organization/' + account.organization})),fetcher).then(applyTursoSubscription)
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
      resourceId:id,asOf,adapter:usage
    }],fetcher,date===undefined?'snapshot':'history')
    return {...page,observations:page.observations.map(point => ({...point,observedAt:current}))}
  }))
  const observations = results.flatMap(result => result.status === 'fulfilled' ? result.value.observations : [])
  const refreshResourceMetrics = results.flatMap(r=>r.status==='fulfilled'?r.value.refreshResourceMetrics??[]:[])
  const sources: NonNullable<CollectionPage['sources']> = results.map((result,index) => result.status === 'fulfilled' ? {
    id:ids[index]!,status:result.value.observations.length ? 'available' : 'no_data'
  } : {id:ids[index]!,status:'unavailable',error:result.reason instanceof ProviderError ? result.reason.code : 'upstream_error'})
  const retryAt=Math.max(0,...results.map(r=>r.status==='rejected'&&r.reason instanceof ProviderError?r.reason.retryAt??0:0))
  return {observations,sources,...(refreshResourceMetrics.length?{refreshResourceMetrics}:{}),
    error:sources.find(s=>s.error==='rate_limited')?.error??sources.find(s=>s.error)?.error,retryAt:retryAt||undefined}
}

export async function collectTursoInventoryPage(manifest: Manifest,credentials: Record<string,string>,observedAt: string,
  fetcher: typeof fetch,cursor?:string,date?:string,receivedAt?:()=>string): Promise<CollectionPage> {
  if (cursor !== undefined && (!cursor.startsWith('database/') || !uuid.test(cursor.slice(9)))) throw new ProviderError('unsupported_cursor')
  const [inventory,report]=await Promise.allSettled([listTursoResources(manifest,credentials,observedAt,fetcher),
    !cursor && date===undefined ? collectTursoAccountReports(manifest,credentials,observedAt,{fetcher,receivedAt}) : Promise.resolve(null)])
  const failure=(cause:unknown)=>cause instanceof ProviderError ? cause : new ProviderError('upstream_error')
  const account=report.status==='fulfilled'?report.value:{observations:[],sources:failure(report.reason).sources,error:failure(report.reason).code,retryAt:failure(report.reason).retryAt}
  if(inventory.status==='rejected'){
    const cause=failure(inventory.reason)
    const sources=[...(account?.sources??[]),...(cause.sources??[])]
    const retryAt=Math.max(cause.retryAt??0,account?.retryAt??0)||undefined
    const error=account?.error==='rate_limited'?account.error:cause.code
    if(report.status==='rejected'||!account) throw new ProviderError(error,retryAt,cause.httpStatus,sources)
    return {...account,sources,error,retryAt}
  }
  const {resources}=inventory.value
  const unprocessed = resources.filter(resource => !cursor || resource.id > cursor).sort((a,b) => a.id.localeCompare(b.id))
  const selection = unprocessed.slice(0,tursoPageSize)
  const page = await collectTursoResourcePage(manifest,credentials,selection.map(({id}) => id),observedAt,{
    date,fetcher,names:new Map(selection.map(({id,name}) => [id,name]))
  })
  const refreshResourceMetrics=[...(account?.refreshResourceMetrics??[]),...(page.refreshResourceMetrics??[])]
  return {...account,...page,resources:selection,observations:[...(account?.observations ?? []),...page.observations],
    ...(refreshResourceMetrics.length?{refreshResourceMetrics}:{}),
    sources:[...(account?.sources??[]),...inventory.value.sources,...(page.sources??[])],
    error:account?.error==='rate_limited'?account.error:page.error??account?.error,retryAt:Math.max(page.retryAt??0,account?.retryAt??0)||undefined,
    nextCursor:unprocessed.length > selection.length ? selection.at(-1)!.id : undefined}
}
