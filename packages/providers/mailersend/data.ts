import {combineDecimals,decimal,instant,JsonNumber,object,previousUtcDay,ProviderError} from '../../plugin-sdk/src/index.ts'
import {mailersendAnalyticsPath,mailersendEvents} from '../../plugin-sdk/src/mailersend.ts'
import type {Adapter,RawMetric,ReadContext} from '../src/collectors.ts'
import {headroom} from '../src/usage-quantities.ts'

export const invalid=():never=>{throw new ProviderError('invalid_response')}
export function checked(value:unknown,pagination=false){
  const data=object(value)
  for(const [name,v] of Object.entries(data)){
    const key=name.replaceAll('_','').toLowerCase()
    if(/^(?:errors?|message|(?:is)?(?:partial|incomplete|truncated)|hasmore|hasnextpage|continuationtoken|next.*|cursor|pagination|pageinfo)$/.test(key)||
      /^(?:is)?(?:success|complete|ok)$/.test(key)&&v!==true||!pagination&&['meta','links'].includes(key))invalid()
  }
  return data
}
export function integer(value:unknown){
  if(!(value instanceof JsonNumber))return invalid()
  return decimal(value,true)
}
function cap(value:unknown){
  if(value==null)return undefined
  if(!(value instanceof JsonNumber))return invalid()
  const raw=decimal(value)
  return raw==='-1'?{value:'0',quotaLimitKind:'unlimited' as const}:{value:integer(value),quotaLimitKind:'finite' as const}
}
const resources=['domains','users','free_accountant_seat','templates','smtp_users','api_tokens','webhooks']
const statusValues=['pending','approved','rejected','suspended'],planValues=['free','hobby','sandbox','starter','professional','enterprise']
export const accountKeys=['account_status','account_plan','cycle_sent','cycle_received','cycle_usage','cycle_limit','cycle_remaining','lifetime_emails_sent',
  'resource_used','resource_limit','resource_remaining','api_rate_limit_per_minute','activity_retention_days','purchased_addon','purchased_retention_days']
const rscope=(resourceId:string)=>({resourceId,coverage:'resource' as const})
function accountReport(body:Record<string,unknown>):RawMetric[]{
  const account=checked(checked(body).data),add=account.addons==null?{}:checked(account.addons),observed:RawMetric[]=[]
  if(typeof account.status!=='string'||!statusValues.includes(account.status))return invalid()
  observed.push(['account_status','1',rscope('status/'+account.status)])
  if(account.plan_type!=null){
    if(typeof account.plan_type!=='string')return invalid()
    if(planValues.includes(account.plan_type))observed.push(['account_plan','1',rscope('plan/'+account.plan_type)])
  }
  const approved=account.status==='approved'
  for(const [medium,raw] of [['email',account.emails],['sms',add.sms],['whatsapp',add.whatsapp]] as const){
    if(raw==null)continue
    const channel=checked(raw),scope=rscope('channel/'+medium),limit=cap(channel.limit)
    const sent=channel.sent==null?undefined:integer(channel.sent)
    const received=channel.received==null||medium==='whatsapp'?undefined:integer(channel.received)
    if(sent!==undefined){
      if(medium!=='email'||approved)observed.push(['cycle_sent',sent,scope])
      else if(account.status==='pending')observed.push(['lifetime_emails_sent',sent,scope])
    }
    if(received!==undefined)observed.push(['cycle_received',received,scope])
    const used=medium==='whatsapp'?sent:(medium==='sms'||approved)&&sent!==undefined&&received!==undefined?combineDecimals(sent,received,'add'):undefined
    if(used!==undefined)observed.push(['cycle_usage',used,scope])
    if(limit){
      observed.push(['cycle_limit',limit.value,{...scope,quotaLimitKind:limit.quotaLimitKind}])
      if(used!==undefined&&limit.quotaLimitKind==='finite')observed.push(['cycle_remaining',headroom(limit.value,used),scope])
    }
  }
  const native=account.resources==null?{}:checked(account.resources)
  for(const key of resources){
    if(native[key]==null)continue
    const r=checked(native[key]),scope=rscope('resource/'+key),limit=cap(r.limit),used=r.used==null?undefined:integer(r.used)
    if(used!==undefined)observed.push(['resource_used',used,scope])
    if(limit){
      observed.push(['resource_limit',limit.value,{...scope,quotaLimitKind:limit.quotaLimitKind}])
      if(used!==undefined&&limit.quotaLimitKind==='finite')observed.push(['resource_remaining',headroom(limit.value,used),scope])
    }
  }
  if(account.rate_limits!=null){
    const rate=checked(account.rate_limits)
    for(const key of ['general','email','bulk_email','activity'])if(rate[key]!=null)observed.push(['api_rate_limit_per_minute',integer(rate[key]),rscope('rate/'+key)])
  }
  if(account.data_retention_days!=null)observed.push(['activity_retention_days',integer(account.data_retention_days)])
  for(const key of ['phone_numbers','domain_spaces','data_retention_days','dedicated_ips'])if(add[key]!=null)
    observed.push([key==='data_retention_days'?'purchased_retention_days':'purchased_addon',integer(add[key]),rscope('addon/'+key)])
  return observed
}
export const accountAdapter:Adapter={path:'/v1/account',auth:'bearer',source:'mailersend-account',decode:accountReport,refreshMetrics:accountKeys}
export const quotaAdapter:Adapter={path:'/v1/api-quota',auth:'bearer',source:'mailersend-api-quota',
  refreshMetrics:['daily_requests_used','daily_request_limit','daily_requests_remaining'],
  decode(body,ctx){
    const r=checked(body),limit=integer(r.quota),remaining=integer(r.remaining),used=combineDecimals(limit,remaining,'subtract')
    if(typeof r.reset!=='string'||/\.\d*[1-9]/.test(r.reset)||used.startsWith('-'))return invalid()
    const resetAt=instant(r.reset),periodStart=ctx.asOf.slice(0,10)+'T00:00:00.000Z'
    if(Date.parse(resetAt)!==Date.parse(periodStart)+86400000)return invalid()
    const bounds={periodStart,periodEnd:resetAt,resetAt}
    return [['daily_requests_used',used,bounds],['daily_request_limit',limit,bounds],['daily_requests_remaining',remaining,bounds]]
  }}
function timestamp(v:unknown){
  if(v instanceof JsonNumber)return integer(v)
  if(typeof v==='string'&&/^(0|[1-9]\d{0,11})$/.test(v))return v
  return invalid()
}
export function analytics(body:Record<string,unknown>,ctx:ReadContext):RawMetric[]{
  const data=checked(checked(body).data),period=previousUtcDay(ctx.asOf),start=String(Date.parse(period.periodStart)/1000)
  if(data.group_by!=='days'||timestamp(data.date_from)!==start||timestamp(data.date_to)!==String(Date.parse(period.periodEnd)/1000-1)||
    !Array.isArray(data.stats)||data.stats.length!==1)return invalid()
  const stats=checked(data.stats[0]);if(timestamp(stats.date)!==start)return invalid()
  const domain=ctx.resourceId.startsWith('domain/')?ctx.resourceId:undefined
  if(data.domain_id!=null&&(!domain||data.domain_id!==domain.slice(7)))return invalid()
  return mailersendEvents.map(event=>[domain?'domain_daily_event_count':'daily_event_count',integer(stats[event]),
    {resourceId:(domain?domain+'/':'')+'event/'+event,coverage:domain?'resource':'account',...period}])
}
export const analyticsAdapter:Adapter={path:mailersendAnalyticsPath,source:'mailersend-daily-analytics',window:'previous_utc_day_mailersend',
  history:'day',auth:'bearer',decode:analytics}
