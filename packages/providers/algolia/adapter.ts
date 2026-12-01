import {createProviderHttp,instant,object,ProviderError,validateCredentials,type CollectionPage,type CollectionResource,
  type CollectionSource,type Manifest,type ProviderErrorCode} from '../../plugin-sdk/src/index.ts'
import {algoliaIndexMaxPages,algoliaIndexPageSize} from '../../plugin-sdk/src/algolia-reads.ts'
import type {Adapter,RawMetric} from '../src/collectors.ts'
import {observations} from '../src/observations.ts'
import {algoliaCoreSelector,algoliaSupplementalSelector,algoliaHistoryFloor,indexFields} from './definition.ts'
import {core,invalid,number,supplemental} from './data.ts'

const sourceCore='algolia-application-usage',sourceExtra='algolia-operation-and-capacity',sourceIndices='algolia-index-inventory'
const application=(creds:Record<string,string>)=>'application/'+creds.applicationId
function usage(selector:string,source:string,decode:Adapter['decode']):Adapter{
  return {path:'/1/usage/'+selector,auth:'algolia',
    source,history:'day',resourceId:application,allowEmpty:true,decode}
}
export const algoliaUsage=usage(algoliaCoreSelector,sourceCore,core)
const extraUsage=usage(algoliaSupplementalSelector,sourceExtra,supplemental)
const indexMetrics=['index_listed',...indexFields.map(([,id])=>id),'index_has_pending_task','index_virtual','index_replica_count']
const validName=(name:unknown):name is string=>typeof name==='string'&&name.trim().length>0&&new TextEncoder().encode(name).length<=4096&&!/[\p{Cc}\p{Cf}]/u.test(name)

async function indexResource(app:string,name:string,credentials:Record<string,string>):Promise<CollectionResource>{
  const digest=await crypto.subtle.digest('SHA-256',new TextEncoder().encode('algolia/index/v1\0'+app+'\0'+name))
  const hash=Array.from(new Uint8Array(digest),b=>b.toString(16).padStart(2,'0')).join('')
  const safe=name.length<=255&&!name.includes('@')&&!name.includes('://')&&name!==credentials.apiKey&&name!==credentials.indexApiKey&&
    !/(?:^|[^a-z0-9])(?:sk[-_](?:live|test|prod|admin|proj|ant|or|ms)[-_]|(?:gh[pousr]|github_pat|xox[baprs])[_-]|AKIA[0-9A-Z]{16}|Bearer\s+)|^[a-f0-9]{32}$/i.test(name)
  return {id:'index/'+hash,name:safe?name:'index/'+hash}
}

async function inventory(http:ReturnType<typeof createProviderHttp>,credentials:Record<string,string>){
  const resources:CollectionResource[]=[],points:RawMetric[]=[],seen=new Set<string>()
  let pages:number|undefined
  for(let page=0;page<(pages??1);page++){
    const row=object(await http.get(page===0?undefined:page))
    if(Object.keys(row).some(k=>k!=='items'&&k!=='nbPages')||!Array.isArray(row.items)||row.items.length>algoliaIndexPageSize)invalid()
    const total=Number(number(row.nbPages))
    if(total>algoliaIndexMaxPages)throw new ProviderError('response_too_large')
    if(pages!==undefined&&total!==pages||(!total&&row.items.length)||page+1<total&&row.items.length!==algoliaIndexPageSize||
      (page>0&&!row.items.length))invalid()
    pages=total
    for(const item of row.items){
      const index=object(item),name=index.name
      if(!validName(name)||seen.has(name))invalid()
      seen.add(name)
      const resource=await indexResource(credentials.applicationId!,name,credentials),details={resourceId:resource.id}
      resources.push(resource)
      points.push(['index_listed','1',details])
      for(const [field,key] of indexFields)if(field in index)points.push([key,number(index[field]),details])
      for(const [field,key] of [['pendingTask','index_has_pending_task'],['virtual','index_virtual']] as const){
        if(!(field in index))continue
        if(typeof index[field]!=='boolean')invalid()
        points.push([key,index[field]?'1':'0',details])
      }
      if('replicas' in index){
        const replicas=index.replicas
        if(!Array.isArray(replicas)||replicas.length>1200||!replicas.every(validName)||new Set(replicas).size!==replicas.length)invalid()
        points.push(['index_replica_count',String(replicas.length),details])
      }
    }
  }
  points.unshift(['visible_indices',String(resources.length)])
  return {points,resources}
}
const retries=new Set<ProviderErrorCode>(['upstream_error','timeout','rate_limited'])
export async function collectAlgoliaPage(manifest:Manifest,credentials:Record<string,string>,asOf:string,fetcher:typeof fetch=fetch,
  cursor?:string,date?:string,receivedAt?:()=>string):Promise<CollectionPage>{
  validateCredentials(manifest,credentials)
  if(cursor!==undefined)throw new ProviderError('unsupported_cursor')
  if(!credentials.apiKey&&!credentials.indexApiKey)throw new ProviderError('invalid_credentials')
  asOf=instant(asOf,true)
  let reportAt=asOf
  if(date!==undefined){
    const start=instant(date+'T00:00:00Z',true)
    reportAt=new Date(Date.parse(start)+86400000).toISOString()
    if(reportAt>asOf)throw new ProviderError('invalid_timestamp')
    if(date<algoliaHistoryFloor(Date.parse(asOf)))return {observations:[]}
  }
  const clock=()=>receivedAt?instant(receivedAt(),true):asOf,resourceId=application(credentials)
  type Result={source:CollectionSource;page:CollectionPage;error?:ProviderError}
  async function read(id:string,work:()=>Promise<CollectionPage>):Promise<Result>{
    try{
      const page=await work()
      return {page,source:{id,status:page.observations.length?'available':'no_data'}}
    }catch(cause){
      const error=cause instanceof ProviderError?cause:new ProviderError('upstream_error')
      return {page:{observations:[]},source:{id,status:'unavailable',error:error.code},error}
    }
  }
  const reads:Promise<Result>[]=[]
  if(credentials.apiKey)for(const adapter of [algoliaUsage,extraUsage]){
    reads.push(read(adapter.source!,async()=>{
      const payload=await createProviderHttp(manifest,adapter,credentials,fetcher,undefined,reportAt).get()
      const raw=adapter.decode(object(payload),{manifest,resourceId,asOf:reportAt})
      return {observations:raw.length?observations({manifest,resourceId,asOf:clock()},raw):[]}
    }))
  }
  if(credentials.indexApiKey&&date===undefined)reads.push(read(sourceIndices,async()=>{
    const http=createProviderHttp(manifest,{auth:'algolia',path:'/1/indexes',algoliaIndex:true,pageParameter:'page'},credentials,fetcher)
    const {points,resources}=await inventory(http,credentials)
    return {observations:observations({manifest,resourceId,asOf:clock()},points),resources,completedResourcePrefixes:['index/'],
      refreshMetricIds:['visible_indices',...indexMetrics].map(key=>'algolia.'+key)}
  }))
  const results=await Promise.all(reads),sources=results.map(result=>result.source)
  const failures=results.flatMap(result=>result.error?[result.error]:[])
  const failure=failures.find(e=>e.code==='rate_limited')??failures.find(e=>retries.has(e.code))??failures[0]
  const retryAt=failures.reduce((max,e)=>Math.max(max,e.retryAt??0),0)||undefined
  if(failure&&results.every(result=>result.error))throw new ProviderError(failure.code,retryAt,failure.httpStatus,sources)
  const indices=results.find(result=>result.page.resources!==undefined)?.page
  return {...indices,observations:results.flatMap(result=>result.page.observations),sources,...(failure?{error:failure.code}:{}),...(retryAt?{retryAt}:{})}
}
