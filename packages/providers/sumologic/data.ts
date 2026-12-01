import {decimal,JsonNumber,object,ProviderError,type ProviderContext} from '../../plugin-sdk/src/index.ts'
import {multiplyDecimal} from '../../pricing/src/decimal.ts'
import {sumoPageLimit,sumoPageSize} from '../../plugin-sdk/src/saas-report-reads.ts'
import type {RawMetric} from '../src/collectors.ts'

function invalid():never{throw new ProviderError('invalid_response')}
function record(value:unknown,allowed:readonly string[]){
  const row=object(value)
  if(Object.keys(row).some(k=>!allowed.includes(k)))invalid()
  return row
}
function numeric(value:unknown,kind:'count'|'amount'|'signed'='amount'){
  if(!(value instanceof JsonNumber))invalid()
  const n=decimal(value,kind==='count')
  if(kind!=='signed'&&n.startsWith('-'))invalid()
  return n
}
function integer(value:unknown,max=(1n<<63n)-1n){
  const n=numeric(value,'count')
  if(BigInt(n)>max)invalid()
  return n
}
const int32=(v:unknown)=>integer(v,2147483647n)
function choice(value:unknown,choices:readonly string[]){
  if(typeof value!=='string'||!choices.includes(value))invalid()
  return value
}
function bool(v:unknown){
  if(typeof v!=='boolean')invalid()
  return v?'1':'0'
}
function status(value:unknown):RawMetric[]{
  const row=record(value,['pricingModel','canUpdatePlan','planType','planExpirationDays','applicationUse','accountActivated','totalCredits','logModel','isSubscriptionV2'])
  bool(row.canUpdatePlan)
  const flags=[['plan_type','plan',choice(row.planType,['Free','Trial','Paid'])],
    ['pricing_model','pricing',choice(row.pricingModel,['credits','cloudflex'])],
    ['application_use','application-use',choice(row.applicationUse,['ALLOWED','ALLOWED_WITH_WARNING','THROTTLED','RESTRICTED'])]]
  if(row.logModel!==undefined)flags.push(['log_model','log-model',choice(row.logModel,['Flex','Tiered','FlexPlusTiered'])])
  const metrics:RawMetric[]=flags.map(([key,scope,v])=>[key!,'1',{resourceId:scope+'/'+v!.toLowerCase(),coverage:'account'}])
  if(row.totalCredits!==undefined)metrics.push(['allocated_credits',integer(row.totalCredits)])
  if(row.planExpirationDays!==undefined)metrics.push(['plan_expiration_days',integer(row.planExpirationDays)])
  if(row.accountActivated!==undefined)metrics.push(['account_activated',bool(row.accountActivated)])
  if(row.isSubscriptionV2!==undefined)metrics.push(['subscription_v2',bool(row.isSubscriptionV2)])
  return metrics
}

const forecastFields=['usagePercentage','averageUsage','forecastedUsage','forecastedUsagePercentage','remainingDays'] as const
function forecast(value:unknown):RawMetric[]{
  const row=record(value,forecastFields),out:RawMetric[]=[]
  if(row.usagePercentage!==undefined)out.push(['used_percent',numeric(row.usagePercentage)])
  if(row.averageUsage!==undefined)out.push(['average_daily_credits',numeric(row.averageUsage)])
  const estimate={quality:'estimated' as const}
  if(row.forecastedUsage!==undefined)out.push(['forecast_credits',numeric(row.forecastedUsage),estimate])
  if(row.forecastedUsagePercentage!==undefined)out.push(['forecast_percent',numeric(row.forecastedUsagePercentage),estimate])
  if(row.remainingDays!==undefined)out.push(['forecast_remaining_seconds',multiplyDecimal(numeric(row.remainingDays),'86400'),estimate])
  return out
}
function children(value:unknown):RawMetric[]{
  const root=record(value,['data'])
  if(!Array.isArray(root.data))invalid()
  const out:RawMetric[]=[],seen=new Set<string>()
  for(const raw of root.data){
    const row=record(raw,['orgId','orgName','status','allocatedCredits','usages'])
    if(typeof row.orgId!=='string'||!/^[a-z][a-z0-9]{1,5}-[0-9a-f]{16}$/i.test(row.orgId))invalid()
    const id=row.orgId.toLowerCase()
    if(seen.has(id))invalid()
    seen.add(id)
    const active=choice(row.status,['Active','Delinked','Deactivated'])
    const details={resourceId:'child/'+id}
    out.push(['child_status','1',{resourceId:details.resourceId+'/status/'+active.toLowerCase()}])
    if(row.allocatedCredits!==undefined)out.push(['child_allocated_credits',numeric(row.allocatedCredits),details])
    const u=record(row.usages,['totalCreditsUsed','usagePercentage','forecastPercentage','usagePercentChangeWoW','usagePercentChange'])
    out.push(['child_used_credits',numeric(u.totalCreditsUsed),details])
    if(u.usagePercentage!==undefined)out.push(['child_used_percent',numeric(u.usagePercentage),details])
    if(u.forecastPercentage!==undefined)out.push(['child_forecast_percent',numeric(u.forecastPercentage),{...details,quality:'estimated'}])
    if(u.usagePercentChangeWoW!==undefined)out.push(['child_usage_wow_change_percent',numeric(u.usagePercentChangeWoW,'signed'),details])
    if(u.usagePercentChange!==undefined)out.push(['child_usage_change_percent',numeric(u.usagePercentChange,'signed'),details])
  }
  return out
}
const quota=(name:string)=>(value:unknown):RawMetric[]=>{
  const r=record(value,['quota','remaining']),max=int32(r.quota),free=int32(r.remaining)
  if(BigInt(free)>BigInt(max))invalid()
  const d={resourceId:'quota/'+name}
  return [['resource_quota',max,d],['resource_quota_remaining',free,d]]
}
function activeResources(value:unknown,slo:boolean):RawMetric[]{
  if(!Array.isArray(value))invalid()
  const seen=new Set<string>(),out:RawMetric[]=[]
  for(const raw of value){
    const key=slo?'sliType':'monitorType',row=record(raw,slo?[key,'usage','limit']:[key,'usage','limit','total'])
    const type=choice(row[key],slo?['Logs','Metrics','Monitors']:['Logs','Metrics']).toLowerCase()
    if(seen.has(type))invalid()
    seen.add(type)
    const d={resourceId:(slo?'slo/':'monitor/')+type}
    const active=row.usage===undefined?undefined:integer(row.usage)
    const total=row.total===undefined?undefined:integer(row.total)
    if(active!==undefined&&total!==undefined&&BigInt(active)>BigInt(total))invalid()
    if(active!==undefined)out.push([slo?'active_slos':'active_monitors',active,d])
    if(row.limit!==undefined)out.push([slo?'slo_limit':'monitor_limit',integer(row.limit),d])
    if(total!==undefined)out.push(['created_monitors',total,d])
  }
  return out
}
export const sumoDecoders={status,forecast,children,quota,monitors:(v:unknown)=>activeResources(v,false),slos:(v:unknown)=>activeResources(v,true)}

function safeId(raw:unknown){
  if(typeof raw!=='string'||!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(raw))invalid()
  return /^[a-f0-9]{16}$/i.test(raw)?raw.toLowerCase():raw
}
function budget(raw:unknown,type:'scan'|'ingest',seen:Set<string>):RawMetric[]{
  if(type==='scan'){
    const r=record(raw,['budgetId','usage','usagePercentage']),id=safeId(r.budgetId)
    if(seen.has(id))invalid()
    seen.add(id)
    const d={resourceId:'scan-budget/'+id}
    return [['scan_budget_used_bytes',integer(r.usage),d],['scan_budget_used_percent',integer(r.usagePercentage),d]]
  }
  const r=record(raw,['name','scope','capacityBytes','timezone','resetTime','description','action','auditThreshold','id',
    'usageBytes','usageStatus','createdAt','createdBy','modifiedAt','modifiedBy','version','budgetVersion','budgetType'])
  const id=safeId(r.id)
  if(seen.has(id))invalid()
  seen.add(id)
  const capacity=integer(r.capacityBytes)
  if(capacity==='0')invalid()
  const kind=r.budgetType===undefined?undefined:choice(r.budgetType,['dailyVolume','minuteVolume'])
  const state=r.usageStatus===undefined?undefined:choice(r.usageStatus,['Normal','Approaching','Exceeded','Unknown'])
  const d={resourceId:'ingest-budget/'+id}
  const out:RawMetric[]=[[kind==='dailyVolume'?'ingest_budget_daily_capacity_bytes':
    kind==='minuteVolume'?'ingest_budget_minute_capacity_bytes':'ingest_budget_capacity_bytes',capacity,d]]
  if(r.usageBytes!==undefined&&state!=='Unknown')out.push(['ingest_budget_used_bytes',integer(r.usageBytes),d])
  return out
}
export async function decodeBudgetPages(http:ProviderContext['http'],type:'scan'|'ingest'):Promise<RawMetric[]>{
  const out:RawMetric[]=[],seen=new Set<string>(),tokens=new Set<string>()
  let next:string|undefined
  for(let page=0;page<sumoPageLimit;page++){
    const r=record(await http.get(next),['data','next'])
    if(!Array.isArray(r.data)||r.data.length>sumoPageSize)invalid()
    for(const item of r.data)out.push(...budget(item,type,seen))
    if(r.next==null)return out
    if(!r.data.length||typeof r.next!=='string'||!/^[!-~]{1,2048}$/.test(r.next)||tokens.has(r.next))invalid()
    tokens.add(r.next)
    next=r.next
  }
  throw new ProviderError('response_too_large')
}
