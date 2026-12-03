import {combineDecimals,createProviderHttp,currency,decimal,instant,JsonNumber,object,previousUtcDay,ProviderError,utcCalendarMonth,
  type CollectionPage,type CollectionResource,type Manifest,type ResourceMetricRefresh} from '../../plugin-sdk/src/index.ts'
import {hostingerCategories,hostingerPaths as paths,type HostingerRead} from '../../plugin-sdk/src/hostinger.ts'
import {observations} from '../src/observations.ts'
import type {Adapter,RawMetric,ReadContext} from '../src/collectors.ts'
import {gpuCapacity,gpuFields,reachMeters,subscriptionMetrics,vpsCapacity,vpsFields} from './definition.ts'

export const hostingerBatchSize=2
type Credentials=Record<string,string>
type Options={date?:string;receivedAt?:()=>string;fetcher?:typeof fetch;names?:ReadonlyMap<string,string>}
type Context={manifest:Manifest;creds:Credentials;at:string;fetcher:typeof fetch;clock:()=>string}
type Decoded={points:RawMetric[];resources?:CollectionResource[];refresh?:ResourceMetricRefresh[]}
type Inventory=CollectionPage&{resources:CollectionResource[];completedResourcePrefixes:string[]}
const bad=()=>new ProviderError('invalid_response')
const numeric=/^[1-9]\d{0,18}$/,safe=/^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/,uuid=/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i
const statuses=['active','paused','cancelled','not_renewing','transferred','in_trial','future']
const gpuStates=['created','creating','running','stopped','destroying','destroyed','insufficient_funds','error','abuse']
const vpsStates=['running','starting','stopping','stopped','creating','initial','error','suspending','unsuspending','suspended','destroying','destroyed','recreating','restoring','recovery','stopping_recovery']
function context(manifest:Manifest,creds:Credentials,at:string,options:Options):Context {
  return {manifest,creds,at:instant(at,true),fetcher:options.fetcher??fetch,clock:()=>instant(options.receivedAt?.()??at,true)}
}
function read(ctx:Context,path:string,hostingerRead?:HostingerRead,dayEnd=ctx.at){
  return createProviderHttp(ctx.manifest,{path,auth:'bearer',hostingerRead},ctx.creds,ctx.fetcher,undefined,dayEnd).get()
}
function row(value:unknown){
  const r=object(value)
  for(const [key,value] of Object.entries(r)){
    const field=key.replaceAll('_','').toLowerCase()
    if(['success','issuccess','complete','iscomplete'].includes(field)&&value!==true)throw bad()
    if(/^(errors?|message|correlationid|(is)?(partial|incomplete|truncated)|next(page|cursor|pagetoken)?|pagination|has(nextpage|more)|meta|links)$/.test(field))throw bad()
  }
  return r
}
function amount(v:unknown,integer=true){
  if(!(v instanceof JsonNumber))throw bad()
  const n=decimal(v,integer)
  if(n.startsWith('-'))throw bad()
  return n
}
function id(v:unknown,number=false){
  const s=number?amount(v):v
  if(typeof s!=='string'||!(number?numeric:safe).test(s))throw bad()
  return s
}
function array(v:unknown):unknown[]{if(!Array.isArray(v))throw bad();return v}
function enumValue(value:unknown,choices:readonly string[]){
  if(typeof value!=='string'||!choices.includes(value))throw bad()
  return value
}
function remember(seen:Set<string>,key:string){if(seen.has(key))throw bad();seen.add(key)}
const money=(v:unknown)=>decimal(amount(v)+'e-2')
const scope=(resourceId:string,keys:readonly string[],descendants=false):ResourceMetricRefresh=>({resourceId,metricIds:keys.map(k=>'hostinger.'+k),...(descendants?{descendants:true}:{})})
function merged(pages:CollectionPage[]):CollectionPage{
  const error=pages.find(p=>p.error==='rate_limited')?.error??pages.find(p=>p.error)?.error
  return {observations:pages.flatMap(p=>p.observations),sources:pages.flatMap(p=>p.sources??[]),
    refreshResourceMetrics:pages.flatMap(p=>p.refreshResourceMetrics??[]),error,retryAt:Math.max(0,...pages.map(p=>p.retryAt??0))||undefined}
}
async function report(ctx:Context,source:string,request:Promise<unknown>,decode:(data:unknown,now:string)=>Decoded):Promise<CollectionPage>{
  try{
    const data=await request,now=ctx.clock(),decoded=decode(data,now)
    const points=decoded.points.length?observations({manifest:ctx.manifest,asOf:now,resourceId:'account'},decoded.points):[]
    return {observations:points,resources:decoded.resources,refreshResourceMetrics:decoded.refresh,
      sources:[{id:source,status:points.length||decoded.resources?.length?'available':'no_data'}]}
  }catch(cause){
    const err=cause instanceof ProviderError?cause:new ProviderError('upstream_error')
    return {observations:[],sources:[{id:source,status:'unavailable',error:err.code}],error:err.code,retryAt:err.retryAt}
  }
}
function inventory(data:unknown,prefix:string,fn:(r:Record<string,unknown>,resourceId:string)=>RawMetric[]):Decoded {
  const points:RawMetric[]=[],resources:CollectionResource[]=[],seen=new Set<string>()
  for(const item of array(data)){
    const r=row(item),key=id(r[prefix==='reach-order'?'resource_id':'id'],prefix!=='subscription'),resourceId=prefix+'/'+key
    remember(seen,key);resources.push({id:resourceId,name:key})
    points.push(...fn(r,resourceId))
  }
  return {points,resources}
}
function subscriptions(data:unknown,now:string):Decoded{
  let active=0
  const result=inventory(data,'subscription',(r,resourceId)=>{
    const state=enumValue(r.status,statuses),automatic=r.is_auto_renewed,points:RawMetric[]=[]
    if(typeof automatic!=='boolean')throw bad()
    if(state==='active')active++
    const details={resourceId},moneyDetails=()=>({...details,currency:currency(r.currency_code)})
    points.push(['subscription_state','1',{resourceId:resourceId+'/state/'+state}],['automatic_renewal',automatic?'1':'0',details])
    if(r.billing_period!=null&&r.billing_period_unit!=null){
      const unit=enumValue(r.billing_period_unit,['day','week','month','year'])
      const period=amount(r.billing_period)
      if(period==='0')throw bad()
      points.push(['billing_cadence',period,{resourceId:resourceId+'/cadence/'+unit}])
    }
    if(r.total_price!=null&&r.currency_code!=null)points.push(['subscription_price',money(r.total_price),moneyDetails()])
    const created=r.created_at==null?undefined:instant(r.created_at)
    if(created&&created>now)throw bad()
    const expires=r.expires_at==null?undefined:instant(r.expires_at)
    if(expires){
      if(created&&expires<created)throw bad()
      points.push(['days_until_expiry',String(Math.max(0,Math.ceil((Date.parse(expires)-Date.parse(now))/86400000))),details])
    }
    if(automatic&&['active','in_trial','future'].includes(state)&&r.next_billing_at!=null){
      const next=instant(r.next_billing_at)
      if(expires&&next>expires)throw bad()
      if(next>=now){
        points.push(['days_until_next_charge',String(Math.ceil((Date.parse(next)-Date.parse(now))/86400000)),details])
        if(r.renewal_price!=null&&r.currency_code!=null)points.push(['scheduled_renewal_quote',money(r.renewal_price),{...moneyDetails(),quality:'estimated',reportedDate:next.slice(0,10)}])
      }
    }
    return points
  })
  result.points.unshift(['active_subscriptions',String(active)])
  result.refresh=[scope('subscription',subscriptionMetrics.map(m=>m[0]),true)]
  return result
}
export const hostingerSubscriptionAdapter:Adapter={auth:'bearer',path:paths.subscriptions,source:'hostinger-subscriptions',
  decode(){throw bad()},decodeResponse:(data,ctx:ReadContext)=>subscriptions(data,ctx.asOf).points}
function machines(data:unknown,gpu:boolean):Decoded{
  const prefix=gpu?'gpu':'vps'
  const result=inventory(data,prefix,(r,resourceId)=>{
    const points:RawMetric[]=[],state=enumValue(r[gpu?'status':'state'],gpu?gpuStates:vpsStates)
    points.push([prefix+'_state','1',{resourceId:resourceId+'/state/'+state}])
    if(gpu){
      for(const [group,field,key] of gpuCapacity){
        if(r[group]==null)continue
        const v=row(r[group])[field]
        if(v!=null)points.push([key,amount(v),{resourceId}])
      }
    }else for(const [field,key] of vpsCapacity)if(r[field]!=null)points.push([key,amount(r[field]),{resourceId}])
    return points
  })
  result.refresh=[scope(prefix,[prefix+'_state',...(gpu?gpuCapacity.map(c=>c[2]):vpsCapacity.map(c=>c[1]))],true)]
  return result
}
function reachOrders(data:unknown){
  const representatives=new Map<string,string>(),profiles=new Set<string>()
  const result=inventory(data,'reach-order',(r,resourceId)=>{
    const candidates=array(r.profiles).map(p=>{
      const key=row(p).uuid
      if(typeof key!=='string'||!uuid.test(key))throw bad()
      const normalized=key.toLowerCase()
      remember(profiles,normalized);return normalized
    }).sort()
    if(candidates.length)representatives.set(resourceId,candidates[0]!)
    return []
  })
  return {result,representatives}
}
const inventories=[
  ['subscription','hostinger-subscriptions',paths.subscriptions,subscriptions],['vps','hostinger-vps-inventory',paths.vps,(v:unknown)=>machines(v,false)],
  ['gpu','hostinger-gpu-inventory',paths.gpu,(v:unknown)=>machines(v,true)],['reach-order','hostinger-reach-inventory',paths.reach,(v:unknown)=>reachOrders(v).result]
] as const
async function lists(ctx:Context,history=false):Promise<Inventory>{
  const parts=await Promise.all(inventories.filter(([prefix])=>!history||prefix==='vps').map(async([prefix,source,path,decode])=>{
    const page=await report(ctx,source,read(ctx,path),decode)
    return {page,prefix}
  }))
  return {...merged(parts.map(p=>p.page)),resources:parts.flatMap(p=>p.page.resources??[]),
    completedResourcePrefixes:parts.filter(p=>p.page.resources!==undefined).map(p=>p.prefix+'/')}
}
export async function listHostingerResources(manifest:Manifest,creds:Credentials,at:string,fetcher:typeof fetch=fetch,cursor?:string,receivedAt?:()=>string){
  if(cursor!==undefined)throw new ProviderError('unsupported_cursor')
  return lists(context(manifest,creds,at,{fetcher,receivedAt}))
}
function catalog(data:unknown,category:string):Decoded{
  const points:RawMetric[]=[],items=new Set<string>(),prices=new Set<string>()
  for(const item of array(data)){
    const r=row(item),sku=id(r.id)
    if(r.category!==category)throw bad()
    remember(items,sku)
    for(const entry of array(r.prices)){
      const p=row(entry),price=id(p.id),code=currency(p.currency),period=amount(p.period),unit=enumValue(p.period_unit,['none','day','week','month','year'])
      if(unit!=='none'&&period==='0')throw bad()
      remember(prices,price)
      const details={currency:code,resourceId:'catalog/'+category+'/'+sku+'/'+price+'/'+period+'/'+unit}
      if(p.price!=null)points.push(['catalog_period_price',money(p.price),details])
      if(p.first_period_price!=null)points.push(['catalog_first_period_price',money(p.first_period_price),details])
    }
  }
  return {points,refresh:[scope('catalog/'+category,['catalog_period_price','catalog_first_period_price'],true)]}
}
export async function collectHostingerAccountReports(manifest:Manifest,creds:Credentials,at:string,options:Options={}):Promise<CollectionPage>{
  if(options.date!==undefined)return {observations:[]}
  const ctx=context(manifest,creds,at,options)
  return merged(await Promise.all(hostingerCategories.map(category=>report(ctx,category+'/hostinger-catalog',
    read(ctx,paths.catalog,{category}),data=>catalog(data,category)))))
}

function dayWindow(at:string,date?:string){
  if(date===undefined)return previousUtcDay(at)
  if(!/^\d{4}-\d\d-\d\d$/.test(date))throw new ProviderError('invalid_timestamp')
  const start=instant(date+'T00:00:00Z',true),end=new Date(Date.parse(start)+86400000).toISOString()
  if(end>at)throw new ProviderError('invalid_timestamp')
  return {periodStart:start,periodEnd:end}
}
function epoch(raw:string){
  if(!/^(?:0|[1-9]\d{0,10})$/.test(raw))throw bad()
  return new Date(Number(raw)*1000).toISOString()
}
function vpsSamples(data:unknown,resourceId:string,window:ReturnType<typeof dayWindow>):Decoded {
  const r=row(data),points:RawMetric[]=[]
  if(!vpsFields.some(([field])=>Object.hasOwn(r,field)))throw bad()
  for(const [field,key,unit] of vpsFields){
    if(r[field]==null)continue
    const series=row(r[field])
    if(series.unit!==unit)throw bad()
    let latest:{at:string;value:string}|undefined
    for(const [token,raw] of Object.entries(row(series.usage))){
      const at=epoch(token),value=amount(raw,unit!=='%')
      if(at<window.periodStart||at>window.periodEnd||unit==='%'&&Number(value)>100)throw bad()
      if(at!==window.periodEnd&&(!latest||at>latest.at))latest={at,value}
    }
    if(latest)points.push([key,latest.value,{resourceId,providerUpdatedAt:latest.at,reportedDate:window.periodStart.slice(0,10)}])
  }
  return {points}
}
function gpuSamples(data:unknown,resourceId:string,start:string,received:string):Decoded{
  const points:RawMetric[]=[],seen=new Set<string>(),latest=new Map<string,{at:string;value:string}>()
  for(const entry of array(data)){
    const r=row(entry),at=epoch(amount(r.timestamp))
    if(at<start||at>received)throw bad()
    remember(seen,at)
    for(const [field,key,unit] of gpuFields){
      if(r[field]==null)continue
      const value=amount(r[field],unit==='bytes')
      if(unit==='percent'&&Number(value)>100)throw bad()
      if(!latest.has(key)||latest.get(key)!.at<at)latest.set(key,{at,value})
    }
  }
  for(const [key,sample] of latest)points.push([key,sample.value,{resourceId,providerUpdatedAt:sample.at}])
  return {points}
}
function exactBoundary(value:unknown){
  if(typeof value!=='string'||/\.\d*[1-9]\d*(?:Z|[+-])/.test(value))throw bad()
  return instant(value)
}
function limits(data:unknown,resourceId:string,requestAt:string,receivedAt:string):Decoded{
  const r=row(data),periodStart=exactBoundary(r.period_start),inclusiveEnd=exactBoundary(r.period_end)
  const month=utcCalendarMonth(periodStart)
  if(periodStart!==month.periodStart||Date.parse(inclusiveEnd)!==Date.parse(month.periodEnd)-1000||
      month.periodEnd<=requestAt||periodStart>receivedAt)throw bad()
  const details={resourceId,...month,resetAt:month.periodEnd},points:RawMetric[]=[]
  for(const [meter] of reachMeters){
    if(r[meter]==null)continue
    const bucket=row(r[meter]),limit=amount(bucket.limit),used=amount(bucket.used),remaining=amount(bucket.remaining)
    const headroom=combineDecimals(limit,used,'subtract')
    if((headroom.startsWith('-')?'0':decimal(headroom))!==remaining)throw bad()
    for(const [suffix,value] of [['used',used],['limit',limit],['remaining',remaining]] as const)
      points.push(['reach_'+meter+'_'+suffix,value,details])
  }
  if(!points.length)throw bad()
  return {points,refresh:[scope(resourceId,reachMeters.flatMap(([meter])=>
    ['used','limit','remaining'].map(suffix=>'reach_'+meter+'_'+suffix)))]}
}
const resourcePattern=/^(vps|gpu|reach-order)\/([1-9]\d{0,18})$/
export async function collectHostingerResourcePage(manifest:Manifest,creds:Credentials,ids:readonly string[],at:string,options:Options={}):Promise<CollectionPage>{
  if(ids.length>hostingerBatchSize||new Set(ids).size!==ids.length||ids.some(key=>!resourcePattern.test(key)))throw new ProviderError('unsupported_cursor')
  const ctx=context(manifest,creds,at,options),window=dayWindow(ctx.at,options.date)
  const current=options.date===undefined,selected=ids.filter(key=>current||key.startsWith('vps/'))
  const reachMap=selected.some(k=>k.startsWith('reach-order/'))?read(ctx,paths.reach).then(data=>reachOrders(data).representatives):undefined
  const pages=await Promise.all(selected.map(resourceId=>{
    const [family,key]=resourceId.split('/') as [string,string]
    if(family==='vps')return report(ctx,resourceId+'/hostinger-vps-metrics',read(ctx,paths.vpsMetrics,{id:key},window.periodEnd),
      data=>vpsSamples(data,resourceId,window))
    if(family==='gpu')return report(ctx,resourceId+'/hostinger-gpu-metrics',read(ctx,paths.gpuMetrics,{id:key}),
      (data,received)=>gpuSamples(data,resourceId,new Date(Date.parse(ctx.at)-3600000).toISOString(),received))
    const request=reachMap!.then(map=>{
      const selected=map.get(resourceId)
      if(!selected)throw bad()
      return read(ctx,paths.limits,{uuid:selected})
    })
    return report(ctx,resourceId+'/hostinger-reach-limits',request,(data,received)=>limits(data,resourceId,ctx.at,received))
  }))
  return merged(pages)
}
export async function collectHostingerPage(manifest:Manifest,creds:Credentials,at:string,fetcher:typeof fetch=fetch,cursor?:string,date?:string,receivedAt?:()=>string):Promise<CollectionPage>{
  if(cursor!==undefined&&!resourcePattern.test(cursor))throw new ProviderError('unsupported_cursor')
  const options={fetcher,date,receivedAt},ctx=context(manifest,creds,at,options)
  dayWindow(ctx.at,date)
  const inventory=await lists(ctx,date!==undefined)
  const ids=inventory.resources.map(r=>r.id).filter(key=>resourcePattern.test(key)&&(!cursor||key>cursor)).sort()
  const [details,catalogs]=await Promise.all([collectHostingerResourcePage(manifest,creds,ids.slice(0,hostingerBatchSize),at,options),
    cursor||date?Promise.resolve({observations:[]} as CollectionPage):collectHostingerAccountReports(manifest,creds,at,options)])
  const inventoryPage=cursor||date?{observations:[],sources:inventory.sources,error:inventory.error,retryAt:inventory.retryAt}:inventory
  const page=merged([inventoryPage,catalogs,details])
  return {...page,...(!cursor&&!date?{resources:inventory.resources,completedResourcePrefixes:inventory.completedResourcePrefixes}:{}),
    ...(ids.length>hostingerBatchSize?{nextCursor:ids[hostingerBatchSize-1]}:{})}
}
