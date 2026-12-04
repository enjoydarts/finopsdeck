import {decimal,instant,JsonNumber,object,previousUtcDay,ProviderError} from '../../plugin-sdk/src/index.ts'
import {mailjetRoutes,mailjetSentCampaignPageLimit} from '../../plugin-sdk/src/mailjet.ts'
import type {Adapter,RawMetric,ReadContext} from '../src/collectors.ts'
import {campaignMessageFields,messageFields} from './definition.ts'

const events=['EventClickedCount','EventOpenedCount','EventSpamCount','EventUnsubscribedCount','EventWorkflowExitedCount']
const delays=['EventOpenDelay','EventClickDelay']
const aliases:Record<string,string>={EventClickedCount:'EventClickCount',MessageWorkFlowExitedCount:'MessageWorkflowExitedCount'}
const statFields=new Set(['Timeslice','APIKeyID','SourceID',...messageFields.map(([key])=>key),...events,...delays,...Object.values(aliases)])
function fail():never{throw new ProviderError('invalid_response')}
function keys(row:Record<string,unknown>,allowed:ReadonlySet<string>):void{
  if(Object.keys(row).some(key=>!allowed.has(key)))fail()
}
const outerFields=new Set(['Count','Total','Data'])
function report(body:Record<string,unknown>):Record<string,unknown>|undefined{
  const nested=Object.hasOwn(body,'StatCounters')
  if(nested)keys(body,new Set(['StatCounters','Total']))
  const page=nested?object(body.StatCounters):body
  keys(page,outerFields)
  if(!Array.isArray(page.Data)||page.Data.length>1)fail()
  const n=String(page.Data.length)
  if(decimal(page.Count,true)!==n||decimal(nested?body.Total:page.Total,true)!==n||
    nested&&page.Total!==undefined&&decimal(page.Total,true)!==n)fail()
  if(!page.Data.length)return
  const row=object(page.Data[0])
  keys(row,statFields)
  return row
}
function field(row:Record<string,unknown>,name:string):string|undefined{
  const canonical=row[name]==null?undefined:decimal(row[name],true)
  const alias=aliases[name]
  const alternate=!alias||row[alias]==null?undefined:decimal(row[alias],true)
  if(canonical!==undefined&&alternate!==undefined&&canonical!==alternate)fail()
  return canonical??alternate
}
function exactDay(value:unknown,start:string):boolean{
  if(typeof value==='string'&&value.includes('T')){
    if(/\.\d*[1-9]\d*/.test(value))return false
    return instant(value)===start
  }
  return decimal(value,true)===String(Date.parse(start)/1000)
}
function stats(body:Record<string,unknown>,ctx:ReadContext,timing:'event'|'message'|'lifetime'):RawMetric[]{
  const row=report(body)
  if(!row)return []
  const id=decimal(row.APIKeyID,true)
  if(id==='0')fail()
  const root='api-key/'+id
  const period=timing==='lifetime'?undefined:previousUtcDay(ctx.asOf)
  if(period?!exactDay(row.Timeslice,period.periodStart):row.Timeslice!=='')fail()
  const metrics:RawMetric[]=[]
  const emit=(name:string,metric:string,resourceId:string)=>{
    const n=field(row,name)
    if(n!==undefined)metrics.push([metric,n,{...period,coverage:'resource',resourceId}])
  }
  const grain=timing==='lifetime'?'lifetime':'daily_'+timing
  for(const [name,metric] of messageFields){
    if(timing==='lifetime')emit(name,metric,root)
    else emit(name,grain+'_count',root+'/'+timing+'/'+name)
  }
  for(const name of events)emit(name,timing==='lifetime'?'lifetime_event_count':grain+'_count',root+'/'+timing+'/'+name)
  for(const name of delays)emit(name,timing==='lifetime'?'lifetime_event_delay_seconds':grain+'_delay_seconds',root+'/'+timing+'/'+name)
  if(!metrics.length)fail()
  return metrics
}
export const mailjetLifetime:Adapter={auth:'mailjet',path:mailjetRoutes.lifetime,source:'mailjet-key-lifetime',allowEmpty:true,
  refreshMetrics:[...messageFields.map(([,metric])=>metric),'lifetime_event_count','lifetime_event_delay_seconds'],
  decode:(body,ctx)=>stats(body,ctx,'lifetime')}
function daily(timing:'event'|'message'):Adapter{
  return {auth:'mailjet',path:timing==='event'?mailjetRoutes.eventDay:mailjetRoutes.messageDay,source:'mailjet-key-'+timing+'-day',
    history:'day',window:'previous_utc_day_mailjet',allowEmpty:true,refreshMetrics:['daily_'+timing+'_count','daily_'+timing+'_delay_seconds'],
    decode:(body,ctx)=>stats(body,ctx,timing)}
}
function campaignInteger(value:unknown):string{
  if(!(value instanceof JsonNumber))fail()
  return decimal(value,true)
}
function countOnly(path:string,metric:string,source:string,integer=(value:unknown)=>decimal(value,true)):Adapter{
  return {auth:'mailjet',path,source,refreshMetrics:[metric],optionalPermission:true,decode(body){
    keys(body,outerFields)
    const total=integer(body.Total)
    const count=integer(body.Count)
    if(!Array.isArray(body.Data)||body.Data.length||count!=='0'&&count!==total)fail()
    return [[metric,total,{coverage:'resource',resourceId:'authenticated-key'}]]
  }}
}
const sentCampaignActivity:Adapter={auth:'mailjet',path:mailjetRoutes.sentCampaigns,source:'mailjet-sent-campaign-activity',
  optionalPermission:true,allowEmpty:true,refreshMetrics:campaignMessageFields.map(([,metric])=>metric),decode(body){
    keys(body,outerFields)
    if(!Array.isArray(body.Data)||body.Data.length>mailjetSentCampaignPageLimit)fail()
    // Both envelope counts describe this page when countOnly is absent.
    const length=String(body.Data.length)
    if(campaignInteger(body.Count)!==length||campaignInteger(body.Total)!==length)fail()
    const campaigns=new Set<string>()
    const metrics:RawMetric[]=[]
    for(const item of body.Data){
      const row=object(item)
      const id=campaignInteger(row.ID)
      if(row.IDType!=='Campaign'||id==='0'||campaigns.has(id))fail()
      campaigns.add(id)
      const resourceId='campaign/'+id
      for(const [key,metric] of campaignMessageFields){
        if(Object.hasOwn(row,key))metrics.push([metric,campaignInteger(row[key]),{coverage:'resource',resourceId}])
      }
    }
    return metrics
  }}
export const mailjetSupplemental=[daily('event'),daily('message'),
  countOnly(mailjetRoutes.contacts,'contacts_count','mailjet-contacts-count'),
  countOnly(mailjetRoutes.lists,'contact_lists_count','mailjet-contact-lists-count'),
  countOnly(mailjetRoutes.keys,'visible_api_keys_count','mailjet-visible-keys-count'),
  countOnly(mailjetRoutes.sentCampaignsCount,'sent_campaigns_count','mailjet-sent-campaigns-count',campaignInteger),sentCampaignActivity]
