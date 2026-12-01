import {decimal,instant,JsonNumber,object,ProviderError} from '../../plugin-sdk/src/index.ts'
import type {RawMetric} from '../src/collectors.ts'
import {brevoEmailEvents,brevoSmsEvents,masterFeatures} from './definition.ts'

export const invalid=()=>new ProviderError('invalid_response')
export function report(value:unknown){
  const row=object(value)
  for(const [key,v] of Object.entries(row)){
    const name=key.toLowerCase().replace(/[_-]/g,'')
    if(['error','errors','code','message','next','cursor','nextcursor','nextpage','links','pagination','totalcount','totalpages','hasmore','hasnext','hasnextpage','partial','ispartial','incomplete','isincomplete','truncated','istruncated','continuation','continuationtoken','nextlink','nextpagetoken'].includes(name)||
      ['success','complete','iscomplete'].includes(name)&&v!==true)throw invalid()
  }
  return row
}
function list(value:unknown){if(!Array.isArray(value)||value.length>300)throw invalid();return value}
export function number(value:unknown){
  if(!(value instanceof JsonNumber))throw invalid()
  return decimal(value,true)
}
function textCount(value:unknown){
  if(typeof value!=='string'||!/^\d{1,24}$/.test(value))throw invalid()
  return BigInt(value).toString()
}
export function organization(value:unknown){
  const id=report(value).organization_id
  if(typeof id!=='string'||!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,126}$/.test(id))throw invalid()
  return id
}
function periodInfo(plan:Record<string,unknown>){
  const parse=(raw:unknown)=>{
    if(typeof raw!=='string')throw invalid()
    if(/^\d{1,11}$/.test(raw))return new Date(Number(raw)*1000).toISOString()
    // Brevo also publishes legacy date-only plan examples. Those carry no time zone.
    if(/^\d{4}-\d\d-\d\d$/.test(raw)){instant(raw+'T00:00:00Z',true);return undefined}
    throw invalid()
  }
  const periodStart=plan.startDate==null?undefined:parse(plan.startDate)
  const periodEnd=plan.endDate==null?undefined:parse(plan.endDate)
  if(periodStart&&periodEnd){
    if(periodStart>=periodEnd)throw invalid()
    return {periodStart,periodEnd}
  }
  return {}
}
export function plans(value:unknown):RawMetric[]{
  const rows=list(report(value).plan),result:RawMetric[]=[],seen=new Set<string>()
  for(const v of rows){
    const p=report(v)
    if(!['payAsYouGo','free','subscription','sms'].includes(String(p.type))||p.creditsType!=='sendLimit')throw invalid()
    const resourceId='plan/'+p.type+'/sendLimit'
    if(seen.has(resourceId))throw invalid()
    seen.add(resourceId)
    result.push(['account_plan_credits',number(p.credits),{resourceId,coverage:'account',...periodInfo(p)}])
  }
  return result
}
export function verticals(value:unknown):RawMetric[]{
  const row=report(value),result:RawMetric[]=[],seen=new Set<string>()
  if(row.planVerticals===undefined)return result
  for(const v of list(row.planVerticals)){
    const p=report(v)
    if(!['Marketing','Chat','CRM'].includes(String(p.planCategory))||!['active','inactive'].includes(String(p.status)))throw invalid()
    const resourceId='vertical/'+String(p.planCategory).toLowerCase()
    if(seen.has(resourceId))throw invalid()
    seen.add(resourceId)
    const details={resourceId,...periodInfo(p)}
    result.push(['vertical_active',p.status==='active'?'1':'0',details])
    if(p.credits!==undefined)result.push(['vertical_allocated_credits',textCount(p.credits),details])
    if(p.users!=null){
      const seats=report(p.users)
      result.push(['vertical_purchased_seats',textCount(seats.purchasedSeats),details],['vertical_used_seats',textCount(seats.usedSeats),details])
    }
  }
  return result
}
const knownFeatures=new Set(['MULTI_USER','ADVANCED_REPORTING','INBOX','LANDING_PAGE','RECURRING_CREDITS'])
export function master(value:unknown):RawMetric[]{
  const r=report(value)
  if(number(r.id)==='0')throw invalid()
  if(r.planInfo===undefined)return []
  const plan=report(r.planInfo),seen=new Set<string>(),result:RawMetric[]=[]
  if(plan.subAccounts!==undefined)result.push(['master_subaccounts',number(plan.subAccounts),{resourceId:'master/account',coverage:'account'}])
  if(plan.features!==undefined)for(const v of list(plan.features)){
    const f=report(v)
    if(typeof f.name!=='string')throw invalid()
    if(!knownFeatures.has(f.name))continue
    if(seen.has(f.name))throw invalid()
    seen.add(f.name)
    for(const [field,key] of masterFeatures)if(f[field]!==undefined)result.push([key,number(f[field]),{resourceId:'master/feature/'+f.name.toLowerCase()}])
  }
  return result
}
export function current(value:unknown,receipt:string):RawMetric[]{
  const r=report(value), date=typeof r.range==='string'?/^(\d{4}-\d\d-\d\d)\|\1$/.exec(r.range)?.[1]:undefined
  if(!date)throw invalid()
  instant(date+'T00:00:00Z',true)
  const localDate=(hours:number)=>new Date(Date.parse(receipt)+hours*3_600_000).toISOString().slice(0,10)
  if(date<localDate(-12)||date>localDate(14))throw invalid()
  const result:RawMetric[]=[]
  for(const key of brevoEmailEvents)if(r[key]!==undefined){
    const metric=key==='requests'?'today_requests':key==='delivered'?'today_delivered':'today_event_count'
    result.push([metric,number(r[key]),{reportedDate:date,...(metric==='today_event_count'?{resourceId:'event/'+key}: {})}])
  }
  if(!result.length)throw invalid()
  return result
}
export function daily(value:unknown,date:string,sms:boolean):RawMetric[]{
  const rows=list(report(value).reports)
  if(rows.length>1)throw invalid()
  if(!rows.length)return []
  const r=report(rows[0])
  if(r.date!==date)throw invalid()
  const result:RawMetric[]=[]
  for(const field of sms?brevoSmsEvents:brevoEmailEvents)if(r[field]!==undefined){
    result.push([sms?'daily_sms_event_count':'daily_event_count',number(r[field]),
      {resourceId:(sms?'sms-event/':'event/')+field,coverage:'resource',reportedDate:date}])
  }
  if(!result.length)throw invalid()
  return result
}
