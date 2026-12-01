import {combineDecimals,decimal,instant,JsonNumber,object,ProviderError} from '../../plugin-sdk/src/index.ts'
import type {RawMetric} from '../src/collectors.ts'
import {tavilyOperations} from './definition.ts'

const ops=new Set<string>(tavilyOperations),depths=new Set(['basic','advanced','fast','pro','mini','auto','ultra-fast'])
const plans=new Set(['researcher','project','bootstrap','startup','growth','enterprise','explore','pay as you go','pay-as-you-go'])
function invalid():never{throw new ProviderError('invalid_response')}
function record(raw:unknown,keys:readonly string[]){const r=object(raw);if(Object.keys(r).some(k=>!keys.includes(k)))invalid();return r}
function quantity(value:unknown,whole:boolean){if(!(value instanceof JsonNumber))return invalid();const q=decimal(value,whole);if(q.startsWith('-'))invalid();return q}
const number=(v:unknown)=>quantity(v,true),amount=(v:unknown)=>quantity(v,false)
const gt=(l:string,r:string)=>combineDecimals(r,l,'subtract').startsWith('-')
export async function tavilyHash(context:string,identity:string){
 const bytes=await crypto.subtle.digest('SHA-256',new TextEncoder().encode('tavily/'+context+'/v1/'+identity))
 return Array.from(new Uint8Array(bytes),n=>n.toString(16).padStart(2,'0')).join('')
}
const counters=tavilyOperations.map(op=>op+'_usage')
export function usageEnvelope(raw:unknown){return record(raw,['account','key'])}
export function accountUsage(value:unknown):RawMetric[]{
 const r=record(value,['current_plan','plan_usage','plan_limit','paygo_usage','paygo_limit',...counters]),out:RawMetric[]=[]
 for(const [field,id] of [['plan_usage','plan_used'],['plan_limit','plan_limit'],['paygo_usage','paygo_used'],['paygo_limit','paygo_limit'],
  ...tavilyOperations.map(op=>[op+'_usage',op+'_credits'])] as const)if(r[field!]!=null)out.push([id!,number(r[field!])])
 if(typeof r.current_plan==='string'&&plans.has(r.current_plan.toLowerCase())){
  const tier=r.current_plan.toLowerCase().replaceAll(' ','-')
  out.push(['plan_tier','1',{resourceId:'plan/'+tier,coverage:'resource'}])
 }
 if(!out.length)invalid()
 return out
}
export function keyUsage(value:unknown,scope:string):RawMetric[]{
 const r=record(value,['usage','limit',...counters]),out:RawMetric[]=[],details={resourceId:scope,coverage:'resource' as const}
 if(r.usage!=null)out.push(['key_used',number(r.usage),{...details,...(r.limit===null?{quotaLimitKind:'unlimited' as const}:{})}])
 if(r.limit!=null)out.push(['key_limit',number(r.limit),details])
 for(const op of tavilyOperations)if(r[op+'_usage']!=null)out.push(['key_operation_credits',number(r[op+'_usage']),{...details,resourceId:scope+'/operation/'+op}])
 if(!out.length)invalid()
 return out
}
type Totals={credits:string;requests:string;seconds:string;hasSeconds:boolean}
export function logDay(raw:unknown,date:string):RawMetric[]{
 const r=record(raw,['logs','count','response_time','request_id'])
 if(!Array.isArray(r.logs)||number(r.count)!==String(r.logs.length))invalid()
 if(r.logs.length>=1000)throw new ProviderError('response_too_large')
 if(!r.logs.length)return []
 const seen=new Set<string>(),groups=new Map<string,Totals>(),attribution=new Map<string,boolean>()
 let previous:string|undefined
 for(const entry of r.logs){
  const x=record(entry,['timestamp','endpoint','depth','response_time','credits','api_key','request_id'])
  if(typeof x.request_id!=='string'||!x.request_id||x.request_id.length>160||seen.has(x.request_id)||typeof x.endpoint!=='string'||!ops.has(x.endpoint))invalid()
  seen.add(x.request_id)
  if(typeof x.timestamp!=='string')invalid()
  const utcSecond=instant(x.timestamp).slice(0,19)
  const fraction=/\.(\d+)/.exec(x.timestamp)?.[1]??''
  const stamp=utcSecond+'.'+fraction.padEnd(9,'0')
  if(stamp.slice(0,10)!==date||previous&&stamp>previous)invalid()
  previous=stamp
  const op='operation/'+x.endpoint,scopes=['account',op]
  if(typeof x.depth==='string'&&depths.has(x.depth))scopes.push(op+'/depth/'+x.depth)
  const credits=x.credits==null?undefined:amount(x.credits),seconds=x.response_time==null?undefined:amount(x.response_time)
  for(const scope of scopes){
   const total=groups.get(scope)??{credits:'0',requests:'0',seconds:'0',hasSeconds:true}
   total.requests=combineDecimals(total.requests,'1','add')
   if(credits!==undefined)total.credits=combineDecimals(total.credits,credits,'add')
   else attribution.set(scope,false)
   if(seconds===undefined)total.hasSeconds=false
   else total.seconds=combineDecimals(total.seconds,seconds,'add')
   groups.set(scope,total)
  }
 }
 const out:RawMetric[]=[]
 for(const [resourceId,total] of groups){
  const account=resourceId==='account',prefix=account?'daily_log_':'daily_log_segment_'
  const details={resourceId,reportedDate:date,coverage:account?'account' as const:'resource' as const}
  out.push([prefix+'requests',total.requests,details])
  if(total.hasSeconds)out.push([prefix+'response_seconds',total.seconds,details])
  if(attribution.get(resourceId)!==false)out.push([prefix+'credits',total.credits,details])
 }
 return out
}
const dimensions=['usage','request_count','paygo_cost_usd'] as const
const metric=['credits','requests','paygo_cost'] as const
type Amounts=Partial<Record<typeof dimensions[number],string>>
function amounts(row:Record<string,unknown>):Amounts{
 const result:Amounts={}
 for(const field of dimensions)if(row[field]!=null)result[field]=field==='paygo_cost_usd'?amount(row[field]):number(row[field])
 return result
}
function emit(values:Amounts,scope:string,date:string,segment:boolean):RawMetric[]{
 const out:RawMetric[]=[]
 for(const [i,key] of dimensions.entries()){
  const value=values[key];if(value===undefined)continue
  out.push(['daily_org_'+(segment?'segment_':'')+metric[i],value,{resourceId:scope,reportedDate:date,coverage:segment?'resource':'account',...(key==='paygo_cost_usd'?{currency:'USD',...(segment?{}:{costEvidence:{reportSource:'tavily-organization-usage' as const}})}:{})}])
 }
 return out
}
function comparePart(part:Amounts,whole:Amounts){for(const field of dimensions)if(part[field]!==undefined&&whole[field]!==undefined&&gt(part[field]!,whole[field]!))invalid()}
export async function organizationDay(raw:unknown,name:string,date:string){
 const r=record(raw,['organization','totals','keys']),organization=record(r.organization,['name','filters'])
 const filters=record(organization.filters,['start_date','end_date','project_id','depth'])
 if(organization.name!==name||filters.start_date!==date||filters.end_date!==date||filters.project_id!=null||filters.depth!=null)invalid()
 const scope='organization/'+await tavilyHash('organization',name),total=record(r.totals,[...dimensions,'by_type']),native=amounts(total)
 if(!Object.keys(native).length)invalid()
 const summary=emit(native,scope,date,false),details:RawMetric[]=[]
 let breakdownError:ProviderError|undefined
 function optionalDetail<T>(read:()=>T):T|undefined{
  try{return read()}catch(e){
   if(!(e instanceof ProviderError))throw e
   breakdownError??=e
   return undefined
  }
 }
 function operationDetails(raw:unknown,parent:Amounts,prefix:string){
  if(raw===undefined)return
  const rows=optionalDetail(()=>object(raw))
  if(!rows)return
  for(const [op,entry] of Object.entries(rows)){
   const part=optionalDetail(()=>{
    if(!ops.has(op))invalid()
    return amounts(record(entry,dimensions))
   })
   if(!part)continue
   // A child exceeding the organization total contradicts that total itself.
   comparePart(part,native)
   optionalDetail(()=>{
    comparePart(part,parent)
    details.push(...emit(part,prefix+'/operation/'+op,date,true))
   })
  }
 }
 operationDetails(total.by_type,native,scope)
 const keys=optionalDetail(()=>{
  if(!Array.isArray(r.keys))invalid()
  if(r.keys.length>5000)throw new ProviderError('response_too_large')
  return r.keys
 })
 const rows=new Map<string,Record<string,unknown>|null>()
 for(const entry of keys??[]){
  const row=optionalDetail(()=>object(entry))
  if(!row)continue
  if(typeof row.key!=='string'||!/^\.\.\.[A-Za-z0-9_-]{5}$/.test(row.key)){
   breakdownError??=new ProviderError('invalid_response')
   continue
  }
  if(rows.has(row.key)){
   breakdownError??=new ProviderError('invalid_response')
   rows.set(row.key,null)
  }else rows.set(row.key,row)
 }
 for(const [id,row] of rows){
  if(!row)continue
  const fields=optionalDetail(()=>amounts(record(row,['key','name',...dimensions,'by_type'])))
  if(!fields)continue
  comparePart(fields,native)
  const keyScope=scope+'/key-group/'+await tavilyHash('masked-key',name+'\u0000'+id)
  details.push(...emit(fields,keyScope,date,true))
  operationDetails(row.by_type,fields,keyScope)
 }
 return {summary,details,scope,breakdownError}
}
