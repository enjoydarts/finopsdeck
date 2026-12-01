import {supabaseObject as object} from '../supabase/response.ts'
import {createProviderHttp,instant,ProviderError,validateCredentials,type CollectionPage,type CollectionResource,
  type CollectionSource,type Manifest,type ProviderObservation} from '../../plugin-sdk/src/index.ts'
import {supabaseOrganizationSlug,supabaseProjectRef} from '../../plugin-sdk/src/supabase.ts'
import {supabaseAdapter,supabaseCount,supabaseEntitlementIds,supabaseEntitlements,supabasePlan,supabaseProjectRefresh,supabaseUsageReads} from '../supabase/adapter.ts'
import {observations as normalize} from './observations.ts'
import {collectReports} from './collection-reports.ts'

const projectResource = /^project\/[a-z]{20}$/
export const supabasePageSize = 2
type Credentials = Record<string,string>
type InventoryPage = Pick<CollectionPage,'nextCursor'|'sources'|'error'|'retryAt'|'refreshResourceMetrics'> & {resources:CollectionResource[]; observations?:readonly ProviderObservation[]}
type Position = {slug:string;offset:number;count?:number;anchor?:string;fallback?:boolean}

function accountCredentials(manifest: Manifest,credentials: Credentials) {
  if (manifest.id!=='supabase' || !manifest.allowedOrigins.includes('https://api.supabase.com')) throw new ProviderError('invalid_manifest')
  const {projectId:_legacyProject,...account} = credentials
  validateCredentials(manifest,account)
  return account
}

export function supabaseResourceManifest(manifest: Manifest): Manifest {
  return {...manifest,fields:[...manifest.fields,{id:'projectId',kind:'text',labelKey:'projectId',required:true}]}
}

function position(cursor: string | undefined): Position | undefined {
  if (cursor===undefined) return undefined
  const [mode,slug,offset,count,anchor,...extra] = cursor.split('.')
  if (extra.length || !slug || !(supabaseOrganizationSlug.test(slug) || mode==='f' && slug==='*')) throw new ProviderError('unsupported_cursor')
  if (mode==='f' && offset && supabaseProjectRef.test(offset) && count===undefined) return {slug,offset:0,anchor:offset,fallback:true}
  if (mode==='o' && offset===undefined) return {slug,offset:0}
  if (mode==='p' && offset && count && anchor && /^\d+$/.test(offset) && /^\d+$/.test(count) &&
      Number.isSafeInteger(Number(offset)) && Number.isSafeInteger(Number(count)) && Number(offset)<Number(count) &&
      supabaseProjectRef.test(anchor)) return {slug,offset:Number(offset),count:Number(count),anchor}
  throw new ProviderError('unsupported_cursor')
}

function resource(value: unknown): CollectionResource {
  const {ref,name}=object(value)
  if (typeof ref!=='string' || !supabaseProjectRef.test(ref) || typeof name!=='string' || !name.trim()) throw new ProviderError('invalid_response')
  return {id:'project/'+ref,name}
}
function unique(resources: CollectionResource[]) {
  if (new Set(resources.map(p=>p.id)).size!==resources.length) throw new ProviderError('invalid_response')
  return resources
}
function forbidden(error: unknown) {
  return error instanceof ProviderError && error.httpStatus===403
}

async function inventory(manifest: Manifest,credentials: Credentials,observedAt: string,fetcher: typeof fetch,
  cursor: string | undefined,limit: 2|100): Promise<InventoryPage> {
  const account=accountCredentials(manifest,credentials)
  const asOf=instant(observedAt,true)
  const pinnedCursor=cursor?.match(/^([0-9a-f]{64}):(.+)$/)
  const next=position(pinnedCursor?.[2] ?? cursor)
  if (next && Boolean(pinnedCursor)!==(next.slug!=='*')) throw new ProviderError('unsupported_cursor')
  const get=(path:string)=>createProviderHttp(manifest,{path,auth:'bearer'},account,fetcher,undefined,asOf).get()
  async function scopedFallback(slug:string,afterOrg?:string): Promise<InventoryPage> {
    const sources:CollectionSource[]=[{id:slug==='*'?'supabase-organizations':'organization/'+slug+'/supabase-projects',
      status:'unavailable',error:'unauthorized'}]
    let rows:unknown
    try {
      rows=await get('/v1/projects')
    } catch (error) {
      if (!forbidden(error) || slug==='*') throw error
      sources.push({id:'supabase-created-projects',status:'unavailable',error:'unauthorized'})
      return {resources:[],nextCursor:afterOrg,error:'unauthorized',sources}
    }
    if (!Array.isArray(rows)) throw new ProviderError('invalid_response')
    const projects=unique(rows.flatMap(value=>{
      const row=object(value)
      if (slug!=='*' && (typeof row.organization_slug!=='string' || !supabaseOrganizationSlug.test(row.organization_slug))) throw new ProviderError('invalid_response')
      return slug==='*' || row.organization_slug===slug ? [resource(row)] : []
    })).sort((a,b)=>a.id.localeCompare(b.id))
    const remaining=next?.fallback ? projects.filter(p=>p.id>'project/'+next.anchor) : projects
    const pageLimit=limit===2 && slug!=='*' && !next?.fallback ? 1 : limit
    const resources=remaining.slice(0,pageLimit)
    const nextCursor=resources.length<remaining.length ? 'f.'+slug+'.'+resources.at(-1)!.id.slice(8) : afterOrg
    sources.push({id:'supabase-created-projects',status:resources.length?'available':'no_data'})
    return {resources,nextCursor,error:'unauthorized',sources}
  }
  if (next?.slug==='*') return scopedFallback('*')
  let organizations:unknown
  try {
    organizations=await get('/v1/organizations')
  } catch (error) {
    if (!forbidden(error) || next) throw error
    return scopedFallback('*')
  }
  if (!Array.isArray(organizations)) throw new ProviderError('invalid_response')
  const nativeIds=new Map<string,unknown>()
  const names=new Map<string,string>()
  const slugs=organizations.map(value=>{
    const {slug,id,name}=object(value)
    if (typeof slug!=='string' || !supabaseOrganizationSlug.test(slug)) throw new ProviderError('invalid_response')
    nativeIds.set(slug,id)
    names.set(slug,typeof name==='string' && name.trim() ? name : slug)
    return slug
  }).sort()
  if (new Set(slugs).size!==slugs.length) throw new ProviderError('invalid_response')
  // Adding or removing a membership during offset pagination invalidates the whole inventory.
  const digest=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(slugs.join('.')))
  const membership=Array.from(new Uint8Array(digest),byte=>byte.toString(16).padStart(2,'0')).join('')
  if (pinnedCursor && pinnedCursor[1]!==membership) throw new ProviderError('invalid_response')
  const pin=(page:InventoryPage):InventoryPage=>page.nextCursor ? {...page,nextCursor:membership+':'+page.nextCursor} : page
  const slug=next?.slug ?? slugs[0]
  if (slug===undefined) return {resources:[],sources:[{id:'supabase-organizations',status:'no_data'}]}
  const index=slugs.indexOf(slug)
  if (index<0) throw new ProviderError('invalid_response')
  const afterOrg=slugs[index+1] ? 'o.'+slugs[index+1] : undefined
  if (next?.fallback) return pin(await scopedFallback(slug,afterOrg))
  const offset=next?.offset ?? 0
  async function withOrganizationReports(page:InventoryPage):Promise<InventoryPage> {
    if (next?.anchor) return pin(page)
    const resourceId='organization/'+slug
    const path='/v1/organizations/'+slug
    const reports=[
      {source:'supabase-entitlements',path:path+'/entitlements',decode:supabaseEntitlements},
      {source:'supabase-plan',path,decode:(payload:unknown)=>supabasePlan(payload,nativeIds.get(slug!),resourceId)}
    ]
    const observations:ProviderObservation[]=[]
    const refreshResourceMetrics:NonNullable<CollectionPage['refreshResourceMetrics']>[number][]=[]
    const sources:CollectionSource[]=[...(page.sources ?? [])]
    let retryAt=page.retryAt ?? 0
    for (const report of reports) {
      const id=resourceId+'/'+report.source
      try {
        const raw=report.decode(await get(report.path))
        if (raw.length) observations.push(...normalize({manifest,asOf,resourceId},raw))
        const plan=report.source==='supabase-plan'
        refreshResourceMetrics.push(plan ? {resourceId:resourceId+'/plan',metricIds:['supabase.organization_plan_active'],descendants:true}
          : {resourceId,metricIds:supabaseEntitlementIds})
        sources.push({id,status:raw.length?'available':'no_data'})
      } catch(cause) {
        const error=cause instanceof ProviderError ? cause : new ProviderError('upstream_error')
        retryAt=Math.max(retryAt,error.retryAt ?? 0)
        sources.push({id,status:'unavailable',error:error.code})
      }
    }
    const resources=limit===100 ? [...page.resources,{id:resourceId,name:names.get(slug!)!}] : page.resources
    return pin({...page,resources,observations,sources,refreshResourceMetrics,retryAt:retryAt || undefined})
  }
  let payload:unknown
  try {
    payload=await get('/v1/organizations/'+slug+'/projects?limit='+limit+'&offset='+offset+'&sort=created_asc')
  } catch (error) {
    if (!forbidden(error)) throw error
    return withOrganizationReports(await scopedFallback(slug,afterOrg))
  }
  const {projects,pagination}=object(payload,true)
  const meta=object(pagination)
  const count=Number(supabaseCount(meta.count))
  if (!Number.isSafeInteger(count) || (next?.count!==undefined && next.count!==count) ||
    supabaseCount(meta.limit)!==String(limit) || supabaseCount(meta.offset)!==String(offset) ||
    !Array.isArray(projects) || projects.length!==Math.min(limit,count-offset)) throw new ProviderError('invalid_response')
  const resources=unique(projects.map(resource))
  // Re-read the preceding boundary row to detect unstable offset pages, including after deletions.
  if (next?.anchor && resources.shift()?.id!=='project/'+next.anchor) throw new ProviderError('invalid_response')
  const nextOffset=offset+projects.length-1
  const nextCursor=offset+projects.length<count ? 'p.'+slug+'.'+nextOffset+'.'+count+'.'+resources.at(-1)!.id.slice(8) : afterOrg
  return withOrganizationReports({resources,nextCursor,sources:[{id:'organization/'+slug+'/supabase-projects',status:resources.length?'available':'no_data'}]})
}

export function listSupabaseResourcePage(manifest: Manifest,credentials: Credentials,observedAt: string,
  fetcher: typeof fetch=fetch,cursor?:string): Promise<InventoryPage> {
  return inventory(manifest,credentials,observedAt,fetcher,cursor,100)
}

export async function listSupabaseResources(manifest: Manifest,credentials: Credentials,observedAt: string,
  fetcher: typeof fetch=fetch): Promise<CollectionResource[]> {
  const resources:CollectionResource[]=[]
  const seenResources=new Set<string>()
  const visited=new Set<string>()
  let cursor:string|undefined
  do {
    const result=await listSupabaseResourcePage(manifest,credentials,observedAt,fetcher,cursor)
    for (const resource of result.resources) {
      if (!projectResource.test(resource.id)) continue
      if (seenResources.has(resource.id)) throw new ProviderError('invalid_response')
      seenResources.add(resource.id)
      resources.push(resource)
    }
    cursor=result.nextCursor
    if (cursor && visited.has(cursor)) throw new ProviderError('invalid_response')
    if (cursor) visited.add(cursor)
  } while (cursor)
  return resources.sort((a,b)=>a.id.localeCompare(b.id))
}

export async function collectSupabaseResourcePage(manifest: Manifest,credentials: Credentials,
  resourceIds: readonly string[],observedAt: string,options: {fetcher?:typeof fetch;receivedAt?:()=>string} = {}): Promise<CollectionPage> {
  const account=accountCredentials(manifest,credentials)
  if (resourceIds.length>supabasePageSize || new Set(resourceIds).size!==resourceIds.length ||
    resourceIds.some(id=>!projectResource.test(id))) throw new ProviderError('invalid_response')
  const asOf=instant(observedAt,true)
  const scoped=supabaseResourceManifest(manifest)
  const observations:ProviderObservation[]=[]
  const sources:CollectionSource[]=[]
  const refreshResourceMetrics:NonNullable<CollectionPage['refreshResourceMetrics']>[number][]=[]
  let error:CollectionPage['error']
  let retryAt=0
  for (const id of resourceIds) {
    let page:CollectionPage
    try {
      const values={...account,projectId:id.slice(8)}
      const reports=[supabaseAdapter,...supabaseUsageReads].map(adapter=>({adapter,asOf,resourceId:id,receivedAt:options.receivedAt}))
      page=await collectReports(scoped,values,reports,options.fetcher ?? fetch)
    } catch(cause) {
      const e=cause instanceof ProviderError ? cause : new ProviderError('upstream_error')
      page={observations:[],error:e.code,retryAt:e.retryAt,sources:e.sources}
    }
    observations.push(...page.observations)
    refreshResourceMetrics.push(...supabaseProjectRefresh(id,page.sources ?? []))
    const available=page.observations.length>0
    const anyRead=page.sources?.some(source=>source.status!=='unavailable')
    sources.push({id,status:available?'available':anyRead||!page.error?'no_data':'unavailable',...(page.error?{error:page.error}:{})})
    sources.push(...(page.sources ?? []).map(source=>({...source,id:id+'/'+source.id})))
    const code=page.error
    if (code && (!error || code==='rate_limited' || ['timeout','upstream_error'].includes(code) && !['rate_limited','timeout','upstream_error'].includes(error))) error=code
    retryAt=Math.max(retryAt,page.retryAt ?? 0)
  }
  return {observations,sources,refreshResourceMetrics,...(error?{error}:{}),...(retryAt?{retryAt}:{})}
}

export async function collectSupabaseAccountPage(manifest: Manifest,credentials: Credentials,observedAt: string,
  fetcher: typeof fetch,cursor?:string,receivedAt?:()=>string): Promise<CollectionPage> {
  const list=await inventory(manifest,credentials,observedAt,fetcher,cursor,2)
  const page=await collectSupabaseResourcePage(manifest,credentials,list.resources.map(r=>r.id),observedAt,{fetcher,receivedAt})
  return {...page,observations:[...(list.observations ?? []),...page.observations],
    refreshResourceMetrics:[...(list.refreshResourceMetrics ?? []),...(page.refreshResourceMetrics ?? [])],resources:list.resources,nextCursor:list.nextCursor,
    error:list.error==='rate_limited' ? list.error : page.error ?? list.error,retryAt:Math.max(page.retryAt ?? 0,list.retryAt ?? 0) || undefined,sources:[...(list.sources ?? []),...(page.sources ?? [])]}
}
