import {decimal,instant,JsonNumber,object,ProviderError} from '../../plugin-sdk/src/index.ts'
import type {RawMetric} from '../src/collectors.ts'
import {aiFields,incidentFields} from './definition.ts'

function invalid():never{throw new ProviderError('invalid_response')}
function keys(row:Record<string,unknown>,allowed:readonly string[]){if(Object.keys(row).some(k=>!allowed.includes(k)))invalid()}
function count(value:unknown){if(!(value instanceof JsonNumber))return invalid();return decimal(value,true)}
function list(value:unknown,bound:number){if(!Array.isArray(value))return invalid();if(value.length>bound)throw new ProviderError('response_too_large');return value}
export function pagerdutyLicenseReport(raw:unknown){
 const data=object(raw);keys(data,['licenses'])
 const ids=new Set<string>(),points:RawMetric[]=[],resources:{id:string;name:string}[]=[]
 const roles=new Map<string,bigint>()
 let rolesComplete=true
 for(const item of list(data.licenses,1000)){
  const r=object(item);keys(r,['id','name','description','valid_roles','role_group','summary','type','self','html_url','current_value','allocations_available'])
  if(typeof r.id!=='string'||!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(r.id)||ids.has(r.id)||r.type!=null&&r.type!=='license')invalid()
  ids.add(r.id)
  const resourceId='license/'+r.id,allocated=count(r.current_value)
  // Only recognized product and role names belong in the resource selector.
  const name=typeof r.name==='string'&&/^(?:Free|Starter|Professional|Business|Enterprise(?: for (?:Incident Management|Customer Service))?|Digital Operations)(?: \((?:Full User|Stakeholder|Limited Stakeholder)\))?$/.test(r.name)?r.name:r.id
  resources.push({id:resourceId,name})
  if(r.role_group==='FullUser'||r.role_group==='Stakeholder')roles.set(r.role_group,(roles.get(r.role_group)??0n)+BigInt(allocated))
  else rolesComplete=false
  if(r.allocations_available===null){points.push(['allocated_seats',allocated,{resourceId,quotaLimitKind:'unlimited'}]);continue}
  const available=count(r.allocations_available)
  points.push(['allocated_seats',allocated,{resourceId}],['available_seats',available,{resourceId}],
   ['seat_capacity',String(BigInt(allocated)+BigInt(available)),{resourceId,quotaLimitKind:'finite'}])
 }
 if(rolesComplete)for(const [role,amount] of roles){
  const resourceId='role/'+role
  points.push(['allocated_role_seats',amount.toString(),{resourceId}])
  resources.push({id:resourceId,name:role==='FullUser'?'Full User':'Stakeholder'})
 }
 return {points,resources}
}
export function pagerdutyLicenses(raw:unknown):RawMetric[]{return pagerdutyLicenseReport(raw).points}
function period(day:string){
 const periodStart=instant(day+'T00:00:00Z',true),periodEnd=new Date(Date.parse(periodStart)+86400000).toISOString()
 return {periodStart,periodEnd,reportedDate:day}
}
function report(raw:unknown,day:string,incident:boolean){
 const r=object(raw),window=period(day),f=object(r.filters)
 keys(r,incident?['data','filters','time_zone','aggregate_unit','order','order_by']:['data','filters','time_zone'])
 if(r.time_zone!=='Etc/UTC'||incident&&r.aggregate_unit!=='day')invalid()
 const names=incident&&'create_range_start' in f?['create_range_start','create_range_end'] as const:['created_at_start','created_at_end'] as const
 keys(f,names)
 if(instant(f[names[0]])!==window.periodStart||instant(f[names[1]])!==window.periodEnd)invalid()
 return {rows:list(r.data,incident?1:1000),window}
}
const knownFeatures=new Set(['genai_incident_summarization','genai_assist_bot','genai_status_updates','genai_knowledge_base','genai_incident_insight'])
export function pagerdutyAdvance(raw:unknown,day:string):RawMetric[]{
 const {rows,window}=report(raw,day,false),seen=new Set<string>(),groups=new Map<string,bigint[]>()
 for(const item of rows){
  const r=object(item);keys(r,['feature_id',...aiFields.map(([field])=>field)])
  const id=r.feature_id
  if(typeof id!=='string'||!id||id.length>128||/[\u0000-\u001f\u007f]/.test(id)||seen.has(id))invalid()
  seen.add(id)
  const values=aiFields.map(([field])=>BigInt(count(r[field])))
  if(values[2]!>values[0]!||values[3]!>values[1]!)invalid()
  for(const scope of ['account','feature/'+(knownFeatures.has(id)?id:'other')]){
   const previous=groups.get(scope)??aiFields.map(()=>0n)
   groups.set(scope,values.map((v,i)=>previous[i]!+v))
  }
 }
 return [...groups].flatMap(([resourceId,values])=>aiFields.map(([,id],i):RawMetric=>[
  (resourceId==='account'?'daily_':'daily_feature_')+id,values[i]!.toString(),{...window,resourceId}]))
}
const otherIncidentFields=['mean_assignment_count','mean_engaged_seconds','mean_engaged_user_count','mean_seconds_to_engage','mean_seconds_to_first_ack',
 'mean_seconds_to_mobilize','mean_seconds_to_resolve','mean_user_defined_engaged_seconds','p50_seconds_to_first_ack','p50_seconds_to_resolve','p75_seconds_to_first_ack',
 'p75_seconds_to_resolve','p90_seconds_to_first_ack','p90_seconds_to_resolve','p95_seconds_to_first_ack','p95_seconds_to_resolve','up_time_pct']
export function pagerdutyIncidents(raw:unknown,day:string):RawMetric[]{
 const {rows,window}=report(raw,day,true)
 if(!rows.length)return []
 const r=object(rows[0]);keys(r,['range_start','service_id','team_id','service_name','team_name',...otherIncidentFields,...incidentFields.map(([field])=>field)])
 if(['service_id','team_id','service_name','team_name'].some(k=>r[k]!=null)||typeof r.range_start!=='string')invalid()
 const start=/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?$/.test(r.range_start)?r.range_start+'Z':r.range_start
 if(instant(start)!==window.periodStart||r.total_incident_count==null)invalid()
 return incidentFields.flatMap(([field,id]):RawMetric[]=>r[field]==null?[]:[['daily_'+id,count(r[field]),window]])
}
