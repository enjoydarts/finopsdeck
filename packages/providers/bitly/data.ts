import {decimal,instant,JsonNumber,object,ProviderError,utcCalendarMonth} from '../../plugin-sdk/src/index.ts'
import type {RawMetric} from '../src/collectors.ts'

export function invalid():never{throw new ProviderError('invalid_response')}
function record(value:unknown,keys:readonly string[]){const row=object(value);if(Object.keys(row).some(k=>!keys.includes(k)))invalid();return row}
function list(value:unknown,bound:number){if(!Array.isArray(value))return invalid();if(value.length>bound)throw new ProviderError('response_too_large');return value}
const count=(value:unknown)=>{if(!(value instanceof JsonNumber))return invalid();return decimal(value,true)}
function unique(seen:Set<string>,id:string){if(seen.has(id))invalid();seen.add(id);return id}
export function guid(value:unknown){if(typeof value!=='string'||!/^[a-zA-Z0-9]{1,64}$/.test(value))return invalid();return value}
function field(value:unknown){if(typeof value!=='string'||!/^[a-zA-Z][a-zA-Z0-9_-]{0,95}$/.test(value))return invalid();return value}
const orgFields=['guid','name','is_active','tier','tier_family','tier_display_name','role','created','modified','bsds','references','require_sso','require_2fa']
const groupFields=['guid','name','is_active','organization_guid','role','created','modified','bsds','references']
const tiers=new Set(['free','basic','starter','core','growth','premium','enterprise','custom','business','professional'])
export function bitlyInventory(raw:unknown,org?:string){
 const key=org?'groups':'organizations',root=record(raw,[key]),seen=new Set<string>()
 return list(root[key],org?1000:128).map(item=>{
  const row=record(item,org?groupFields:orgFields),id=unique(seen,guid(row.guid))
  if(org&&row.organization_guid!==org||row.is_active!==undefined&&typeof row.is_active!=='boolean')invalid()
  const tier=typeof row.tier==='string'?row.tier.toLowerCase():undefined
  return {guid:id,active:typeof row.is_active==='boolean'?row.is_active:undefined,tier:tier&&tiers.has(tier)?tier:undefined}
 }).sort((a,b)=>a.guid<b.guid?-1:1)
}
function month(at:string){const w=utcCalendarMonth(at);return {...w,resetAt:w.periodEnd}}
export function bitlyPlan(raw:unknown,org:string,at:string):RawMetric[]{
 const root=record(raw,['organization_guid','plan_limits','references']),seen=new Set<string>()
 if(root.organization_guid!==org)invalid()
 return list(root.plan_limits,1000).flatMap((v):RawMetric[]=>{
  const r=record(v,['name','description','count','limit']),id=unique(seen,field(r.name)),details={resourceId:'organization/'+org+'/plan/'+id,coverage:'resource' as const,...month(at)}
  const out:RawMetric[]=[]
  if(r.count!=null)out.push(['plan_count',count(r.count),details])
  if(r.limit!=null)out.push(['plan_limit',count(r.limit),details])
  if(!out.length)invalid()
  return out
 })
}
export function bitlyCurrentFeatures(raw:unknown,id:string,scope:string,at:string):RawMetric[]{
 const r=record(raw,['group_guid','limit_usage']);if(r.group_guid!==id)invalid()
 const seen=new Set<string>()
 return list(r.limit_usage,1000).map(v=>{
  const row=record(v,['name','description','count']),name=unique(seen,field(row.name))
  return ['group_feature_count',count(row.count),{resourceId:scope+'/feature/'+name,...month(at),coverage:'resource'}]
 })
}
function stamp(value:unknown){if(typeof value!=='string')return invalid();return instant(value.replace(/([+-]\d\d)(\d\d)$/,'$1:$2'))}
function window(day:string){const periodStart=instant(day+'T00:00:00Z');return {periodStart,periodEnd:new Date(Date.parse(periodStart)+86400000).toISOString(),reportedDate:day}}
function bucket(v:unknown){if(typeof v!=='string')return invalid();return /^\d{4}-\d\d-\d\d$/.test(v)?instant(v+'T00:00:00Z'):stamp(v)}
export function bitlyFeatureHistory(raw:unknown,id:string,scope:string,day:string):RawMetric[]{
 const r=record(raw,['group_guid','unit','start_date','end_date','historical_limit_usage']),w=window(day),seen=new Set<string>()
 if(r.group_guid!==id||r.unit!=='day'||r.start_date!==day||r.end_date!==w.periodEnd.slice(0,10))invalid()
 return list(r.historical_limit_usage,1000).flatMap((entry):RawMetric[]=>{
  const row=record(entry,['name','usage']),name=unique(seen,field(row.name)),days=new Set<string>(),out:RawMetric[]=[]
  for(const v of list(row.usage,2)){
   const e=record(v,['count','unit_start']),at=unique(days,bucket(e.unit_start)),value=count(e.count)
   if(at!==w.periodStart&&at!==w.periodEnd)invalid()
   if(at===w.periodStart)out.push(['daily_group_feature_usage',value,{resourceId:scope+'/feature/'+name,...w,coverage:'resource'}])
  }
  return out
 })
}
export function bitlyDayMetric(raw:unknown,day:string,resourceId:string,key:string,shorten:boolean):RawMetric[]{
 const k=shorten?'metrics':'data',r=record(raw,['unit','units','unit_reference',k,...(shorten?['facet']:[])]),w=window(day)
 if(r.unit!=='day'||count(r.units)!=='1'||r.facet!==undefined&&r.facet!=='shorten_counts'||
  (r.unit_reference!==undefined&&stamp(r.unit_reference)!==day+'T23:59:59.000Z'))invalid()
 const values=list(r[k],1)
 if(!values.length)return []
 const row=record(values[0],shorten?['key','value']:['ts','count'])
 if(bucket(shorten?row.key:row.ts)!==w.periodStart)invalid()
 return [[key,count(shorten?row.value:row.count),{resourceId,...w,coverage:key==='daily_links'?'account':'resource'}]]
}
// Platform reports may include actual paths. Hash these provider labels before persisting a series.
export async function hash(value:string){
 const bytes=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(value))
 return Array.from(new Uint8Array(bytes),n=>n.toString(16).padStart(2,'0')).join('')
}
export async function bitlyPlatform(raw:unknown):Promise<RawMetric[]>{
 const root=record(raw,['platform_limits']),seen=new Set<string>(),out:RawMetric[]=[]
 for(const entry of list(root.platform_limits,1000)){
  const r=record(entry,['endpoint','methods']),endpoint=r.endpoint
  if(typeof endpoint!=='string'||!endpoint.startsWith('/')||endpoint.length>512||/[\x00-\x20\x7f]/.test(endpoint))invalid()
  unique(seen,endpoint)
  const id=await hash('bitly/platform/v1/'+endpoint),methods=new Set<string>()
  for(const entry of list(r.methods,12)){
   const method=record(entry,['name','count','limit']),name=method.name
   if(typeof name!=='string'||!['GET','POST','PUT','DELETE','PATCH','HEAD','OPTIONS'].includes(name.toUpperCase()))invalid()
   const details={resourceId:'platform/'+id+'/'+unique(methods,name.toUpperCase()),coverage:'resource' as const}
   if(method.count==null&&method.limit==null)invalid()
   if(method.count!=null)out.push(['platform_count',count(method.count),details])
   if(method.limit!=null)out.push(['platform_limit',count(method.limit),details])
  }
 }
 return out
}
