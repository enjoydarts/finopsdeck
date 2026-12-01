import {combineDecimals,createProviderHttp,decimal,instant,JsonNumber,object,previousUtcMonth,ProviderError,utcCalendarMonth,
  type CollectionPage,type Manifest,type ResourceMetricRefresh} from '../../plugin-sdk/src/index.ts'
import {gitlabCursor,gitlabGid,type GitlabRead} from '../../plugin-sdk/src/gitlab.ts'
import {observations} from '../src/observations.ts'
import type {Adapter,RawMetric} from '../src/collectors.ts'
import {currentCompute,restFields} from './definition.ts'

export const gitlabNamespaceBatchSize=1
type Credentials=Record<string,string>
type Options={date?:string;receivedAt?:()=>string;names?:ReadonlyMap<string,string>;fetcher?:typeof fetch}
type Resource={id:string;name:string}
const bad=()=>new ProviderError('invalid_response')
const nativeId=/^[1-9]\d{0,18}$/
const pathName=/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,254}$/
function row(v:unknown){
  const o=object(v)
  if(o.success===false||o.complete===false||Object.keys(o).some(k=>/^(?:errors?|message|(?:is)?partial|truncated|pagination|next_?page|has_?more)$/i.test(k)))throw bad()
  return o
}
function amount(v:unknown,integer=true){
  if(!(v instanceof JsonNumber))throw bad()
  const n=decimal(v,integer)
  if(n.startsWith('-'))throw bad()
  return n
}
function root(v:unknown,selector?:string){
  const o=row(v),id=amount(o.id),path=o.full_path,kind=o.kind
  if(!nativeId.test(id)||o.parent_id!==null||kind!=='group'&&kind!=='user'||typeof path!=='string'||!pathName.test(path)||
    selector!==undefined&&(nativeId.test(selector)?selector!==id:selector.toLowerCase()!==path.toLowerCase()))throw bad()
  return {o,id,path,kind,resourceId:'namespace/'+id}
}
type Root=ReturnType<typeof root>
function http(manifest:Manifest,creds:Credentials,now:string,fetcher:typeof fetch,gitlabRead:GitlabRead){
  return createProviderHttp(manifest,{gitlabRead,auth:'bearer',path:gitlabRead.view==='list'?'/api/v4/namespaces':
    gitlabRead.view==='detail'?'/api/v4/namespaces/{organizationId}':'/api/graphql'},creds,fetcher,undefined,now)
}
function failure(source:string,cause:unknown):CollectionPage {
  const err=cause instanceof ProviderError?cause:new ProviderError('upstream_error')
  return {observations:[],sources:[{id:source,status:'unavailable',error:err.code}],error:err.code,retryAt:err.retryAt}
}
function merge(pages:CollectionPage[]):CollectionPage{
  return {observations:pages.flatMap(p=>p.observations),sources:pages.flatMap(p=>p.sources??[]),refreshResourceMetrics:pages.flatMap(p=>p.refreshResourceMetrics??[]),
    error:pages.find(p=>p.error==='rate_limited')?.error??pages.find(p=>p.error)?.error,retryAt:Math.max(...pages.map(p=>p.retryAt??0))||undefined}
}
function metricScope(resourceId:string,keys:readonly string[],descendants=false):ResourceMetricRefresh{
  return {resourceId,metricIds:keys.map(k=>'gitlab.'+k),...(descendants?{descendants:true}:{})}
}
async function list(manifest:Manifest,creds:Credentials,now:string,fetcher:typeof fetch,cursor:string|undefined,size:1|50){
  const selected=creds.organizationId
  let namespaces:Root[],next=false,page=1
  if(selected!==undefined){
    if(cursor!==undefined)throw new ProviderError('unsupported_cursor')
    namespaces=[root(await http(manifest,creds,now,fetcher,{view:'detail',selector:selected}).get(),selected)]
  }else{
    const m=cursor?.match(/^([1-9]\d{0,4}):([1-9]\d{0,18})$/)
    if(cursor!==undefined&&!m)throw new ProviderError('unsupported_cursor')
    page=m?Number(m[1]):1
    if(m&&page<2)throw new ProviderError('unsupported_cursor')
    const result=object(await http(manifest,creds,now,fetcher,{view:'list',size}).get(page))
    namespaces=(result.rows as unknown[]).map(v=>root(v));next=result.next===true
    if(new Set(namespaces.map(n=>n.id)).size!==namespaces.length||m&&namespaces.some(n=>n.id===m[2]))throw bad()
  }
  const resources=namespaces.map(({id,resourceId}):Resource=>({id:resourceId,name:id}))
  return {resources,observations:[],sources:[{id:'gitlab-namespaces',status:resources.length?'available' as const:'no_data' as const}],
    nextCursor:next?(page+1)+':'+namespaces.at(-1)!.id:undefined}
}
export async function listGitlabResources(manifest:Manifest,creds:Credentials,now:string,fetcher:typeof fetch=fetch,cursor?:string,_receivedAt?:()=>string){
  try{return await list(manifest,creds,now,fetcher,cursor,50)}
  catch(cause){const err=cause instanceof ProviderError?cause:bad();throw new ProviderError(err.code,err.retryAt,err.httpStatus,[{id:'gitlab-namespaces',status:'unavailable',error:err.code}])}
}
function current(n:Root,now:string) {
  const points:RawMetric[]=[],refresh:ResourceMetricRefresh[]=[]
  for(const [field,key] of restFields){
    if(n.o[field]==null)continue
    if(n.kind==='user'&&['members_count_with_descendants','seats_in_use','max_seats_used'].includes(field))continue
    const details:Record<string,string>={}
    if(field==='max_seats_used'&&n.o.max_seats_used_changed_at!=null){
      const changed=instant(n.o.max_seats_used_changed_at)
      if(changed>now)throw bad()
      details.providerUpdatedAt=changed
    }
    points.push([key,amount(n.o[field]),details])
  }
  if(n.o.ci_minutes_usage!=null){
    if(n.kind!=='group')throw bad()
    const ci=row(n.o.ci_minutes_usage)
    for(const [field,key] of currentCompute)points.push([key,amount(ci[field])])
  }
  if(n.o.trial!=null){
    if(typeof n.o.trial!=='boolean')throw bad()
    points.push(['trial_active',n.o.trial?'1':'0'])
  }
  if(n.o.plan!=null){
    if(typeof n.o.plan!=='string'||!/^[a-z][a-z0-9_-]{0,49}$/.test(n.o.plan))throw bad()
    points.push(['subscription_plan','1',{resourceId:n.resourceId+'/plan/'+n.o.plan}])
    refresh.push(metricScope(n.resourceId+'/plan',['subscription_plan'],true))
  }
  return {points,refresh}
}
function identity(value:unknown,n:Root) {
  const data=row(value),ref=row(data.rootNamespace).id
  if(typeof data.id!=='string'||data.id!==ref||gitlabGid.exec(data.id)?.[1]!==n.id)throw bad()
  return data.id
}
const componentFields=['buildArtifactsSize','containerRegistrySize','dependencyProxySize','lfsObjectsSize','packagesSize','pipelineArtifactsSize','repositorySize','snippetsSize','uploadsSize','wikiSize'] as const
function storage(raw:unknown,n:Root){
  if(raw===null)return null
  const r=row(raw);identity(r,n)
  const points:RawMetric[]=[]
  for(const [field,key] of [['storageSizeLimit','included_namespace_storage_limit'],['additionalPurchasedStorageSize','purchased_storage_bytes']] as const){
    if(r[field]!=null)points.push([key,amount(r[field])])
  }
  if(r.rootStorageStatistics!=null){
    const stats=row(r.rootStorageStatistics)
    points.push(['storage_bytes',amount(stats.storageSize)])
    if(stats.costFactoredStorageSize!=null)points.push(['cost_factored_storage_bytes',amount(stats.costFactoredStorageSize)])
    for(const field of componentFields){
      if(stats[field]==null)continue
      if(field==='containerRegistrySize'&&typeof stats.containerRegistrySizeIsEstimated!=='boolean')throw bad()
      points.push(['storage_component_bytes',amount(stats[field]),{resourceId:n.resourceId+'/storage/'+field,
        quality:field==='containerRegistrySize'&&stats.containerRegistrySizeIsEstimated?'estimated':'actual'}])
    }
  }
  return points.length?{points}:null
}
function connection(raw:unknown,max:number){
  const r=row(raw),page=row(r.pageInfo)
  if(!Array.isArray(r.nodes)||r.nodes.length>max||typeof page.hasNextPage!=='boolean'||
    page.endCursor!==null&&!gitlabCursor(page.endCursor)||page.hasNextPage&&(!page.endCursor||!r.nodes.length))throw bad()
  return {nodes:r.nodes as unknown[],after:page.hasNextPage?page.endCursor as string:undefined}
}
function monthFor(asOf:string,date?:string){
  const last=previousUtcMonth(asOf).periodStart.slice(0,10)
  if(date!==undefined&&(!/^\d{4}-(?:0[1-9]|1[0-2])-01$/.test(date)||date>last))throw new ProviderError('invalid_timestamp')
  return date??last
}
type Decoded={points:RawMetric[];refresh?:ResourceMetricRefresh[]}|null
export async function collectGitlabResourcePage(manifest:Manifest,credentials:Credentials,ids:readonly string[],asOf:string,options:Options={}):Promise<CollectionPage>{
  const fetcher=options.fetcher??fetch,clock=()=>instant(options.receivedAt?.()??asOf),month=monthFor(instant(asOf,true),options.date)
  const id=ids[0]?.replace(/^namespace\//,'')
  if(ids.length!==1||!id||ids[0]!=='namespace/'+id||!nativeId.test(id))throw bad()
  const get=(r:GitlabRead)=>http(manifest,credentials,asOf,fetcher,r)
  let n:Root
  try{n=root(await get({view:'detail',selector:id}).get(),id)}
  catch(cause){return failure(ids[0]+'/gitlab-namespace-details',cause)}
  const source=async(suffix:string,fn:()=>Promise<Decoded>):Promise<CollectionPage>=>{
    const name=n.resourceId+'/'+suffix
    try{
      const decoded=await fn()
      if(decoded===null)return {observations:[],sources:[{id:name,status:'unavailable'}]}
      const points=decoded.points.length?observations({manifest,asOf:clock(),resourceId:n.resourceId},decoded.points):[]
      return {observations:points,sources:[{id:name,status:points.length?'available':'no_data'}],refreshResourceMetrics:options.date?undefined:decoded.refresh}
    }catch(cause){return failure(name,cause)}
  }
  const scopeId=async()=>{
    const rootNode=object(await get({view:'identity',path:n.path}).get()).namespace
    if(rootNode===null)return null
    return identity(rootNode,n)
  }
  const gid=scopeId()
  // Each GraphQL surface has its own completeness and permission result.
  const date={reportedDate:month}
  const sources:Promise<CollectionPage>[]=[]
  if(options.date===undefined){
    sources.push(source('gitlab-namespace-details',async()=>current(n,clock())))
    sources.push(source('gitlab-namespace-storage',async()=>storage(object(await get({view:'storage',path:n.path}).get()).namespace,n)))
  }
  sources.push(source('gitlab-monthly-compute',async()=>{
    const native=await gid
    if(!native)return null
    const raw=object(await get({view:'compute',gid:native,month}).get()).ciMinutesUsage
    if(raw===null)return null
    const c=connection(raw,2)
    if(c.after||c.nodes.length>1)throw bad()
    const points:RawMetric[]=[]
    if(c.nodes.length){
      const o=row(c.nodes[0])
      if(o.monthIso8601!==month)throw bad()
      if(o.minutes!=null)points.push(['closed_month_compute_minutes',amount(o.minutes),date])
      if(o.sharedRunnersDuration!=null)points.push(['closed_month_runner_seconds',amount(o.sharedRunnersDuration),date])
      if(!points.length)return null
    }
    return {points,refresh:!c.nodes.length?[metricScope(n.resourceId,['closed_month_compute_minutes','closed_month_runner_seconds'])]:undefined}
  }))
  sources.push(source('gitlab-project-compute',async()=>{
    const native=await gid
    if(!native)return null
    const provider=get({view:'projects',gid:native,month}),points:RawMetric[]=[],seen=new Set<string>()
    let after:string|undefined,completeValues=true
    for(let i=0;i<4;i++){
      const raw=object(await provider.get(after)).ciMinutesProjectMonthlyUsage
      if(raw===null)return null
      const c=connection(raw,100)
      for(const v of c.nodes){
        const p=row(v),pid=row(p.project).id
        if(typeof pid!=='string'||!/^gid:\/\/gitlab\/Project\/[1-9]\d{0,18}$/.test(pid)||seen.has(pid))throw bad()
        seen.add(pid)
        const details={...date,resourceId:n.resourceId+'/project/'+pid.split('/').at(-1)}
        if(p.minutes!=null)points.push(['closed_month_project_compute_minutes',amount(p.minutes),details]);else completeValues=false
        if(p.sharedRunnersDuration!=null)points.push(['closed_month_project_runner_seconds',amount(p.sharedRunnersDuration),details]);else completeValues=false
      }
      if(!c.after)return {points,refresh:completeValues?[metricScope(n.resourceId+'/project',['closed_month_project_compute_minutes','closed_month_project_runner_seconds'],true)]:undefined}
      after=c.after
    }
    throw bad()
  }))
  const creditReport=(async()=>{
    const d=object(await get({view:'credits',path:n.path,month}).get())
    if(d.namespace===null||d.subscriptionUsage===null)return null
    identity(d.namespace,n)
    const usage=row(d.subscriptionUsage)
    if(usage.isOutdatedClient!=null&&typeof usage.isOutdatedClient!=='boolean')throw bad()
    if(usage.enabled===false||usage.isOutdatedClient===true)return null
    const end=new Date(Date.parse(utcCalendarMonth(month+'T00:00:00Z').periodEnd)-86400000).toISOString().slice(0,10)
    if(usage.enabled!==true||usage.startDate!==month||usage.endDate!==end)throw bad()
    return {usage,end}
  })()
  sources.push(source('gitlab-subscription-credits',async()=>{
    const report=await creditReport
    if(!report||report.usage.creditsUsed==null)return null
    return {points:[['subscription_credits_used',amount(report.usage.creditsUsed,false),date]]}
  }))
  sources.push(source('gitlab-subscription-credit-days',async()=>{
    const report=await creditReport
    if(!report||report.usage.dailyUsage==null)return null
    const days=report.usage.dailyUsage,seen=new Set<string>(),points:RawMetric[]=[]
    if(!Array.isArray(days)||days.length>31)throw bad()
    let total='0'
    for(const entry of days){
      const day=row(entry),d=day.date
      if(typeof d!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(d)||d<month||d>report.end||seen.has(d))throw bad()
      seen.add(d)
      const used=amount(day.creditsUsed,false)
      total=combineDecimals(total,used,'add')
      points.push(['daily_subscription_credits_used',used,{reportedDate:d,resourceId:n.resourceId+'/credits-day'}])
    }
    if(report.usage.creditsUsed!=null&&decimal(total)!==amount(report.usage.creditsUsed,false))throw bad()
    points.sort((a,b)=>a[2]!.reportedDate!.localeCompare(b[2]!.reportedDate!))
    return {points,refresh:[metricScope(n.resourceId+'/credits-day',['daily_subscription_credits_used'])]}
  }))
  return merge(await Promise.all(sources))
}
export async function collectGitlabPage(manifest:Manifest,credentials:Credentials,asOf:string,fetcher:typeof fetch=fetch,cursor?:string,date?:string,receivedAt?:()=>string):Promise<CollectionPage>{
  const inventory=await list(manifest,credentials,asOf,fetcher,cursor,1)
  if(!inventory.resources.length)return inventory
  const page=await collectGitlabResourcePage(manifest,credentials,inventory.resources.map(r=>r.id),asOf,{date,fetcher,receivedAt})
  return {...merge([inventory,page]),resources:inventory.resources,nextCursor:inventory.nextCursor}
}

export const gitlabNamespaceAdapter:Adapter={
  path:'/api/v4/namespaces',auth:'bearer',gitlabRead:{view:'list',size:50},allowEmpty:true,
  decode(result,ctx){
    if(!Array.isArray(result.rows)||result.next!==false)throw bad()
    const ids=new Set<string>()
    return result.rows.flatMap(v=>{
      const n=root(v)
      if(ids.has(n.id))throw bad()
      ids.add(n.id)
      return current(n,ctx.asOf).points.map(([key,val,details]):RawMetric=>[key,val,{resourceId:n.resourceId,...details}])
    })
  }
}
