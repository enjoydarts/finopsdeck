import {currency,decimal,instant,JsonNumber,object,ProviderError} from '../../plugin-sdk/src/index.ts'
import type {RawMetric} from '../src/collectors.ts'
import type {birdDailyPaths,birdLegacyPaths} from '../../plugin-sdk/src/bird.ts'
import {walletFields} from './definition.ts'

export const invalid=():never=>{throw new ProviderError('invalid_response')}
export function checked(value:unknown){
  const row=object(value)
  for(const [field,v] of Object.entries(row)){
    const key=field.replace(/[_-]/g,'').toLowerCase()
    if(/^(?:errors?|(?:is)?(?:incomplete|partial|truncated)|hasmore|hasnextpage|pagination|pageinfo|meta|links|next.*|prev.*|cursor|continuationtoken)$/.test(key)||
      /^(?:is)?(?:success|ok|complete)$/.test(key)&&v!==true)return invalid()
  }
  return row
}
export function rows(value:unknown,limit=1024):unknown[]{
  if(!Array.isArray(value)||value.length>limit)return invalid()
  return value
}
export function envelope(value:unknown,keys:readonly string[]){
  const row=checked(value)
  if(Object.keys(row).some(k=>!keys.includes(k)))return invalid()
  return row
}
export function natural(v:unknown){
  if(!(v instanceof JsonNumber)||!/^\d+$/.test(v.source))return invalid()
  return decimal(v,true)
}
function code(v:unknown){
  if(typeof v!=='string'||!/^[A-Z]{3}$/.test(v))return invalid()
  return currency(v)
}
export function balance(body:unknown):RawMetric[]{
  const row=checked(body),keys:Record<string,string>={euros:'EUR',pounds:'GBP',dollars:'USD'}
  if(typeof row.type!=='string'||!(row.amount instanceof JsonNumber))return invalid()
  const amount=decimal(row.amount)
  const denomination=row.type==='credits'?undefined:code(Object.hasOwn(keys,row.type)?keys[row.type]:row.type)
  if(row.payment==='postpaid')return amount==='0'?[]:invalid()
  if(row.payment!=='prepaid')return invalid()
  return denomination?[['account_balance',amount,{currency:denomination}]]:[['account_credits',amount]]
}
export function wallets(body:unknown,receipt:string){
  const seen=new Set<string>(),metrics:RawMetric[]=[]
  for(const value of rows(envelope(body,['data']).data)){
    const row=checked(value),id=row.id
    if(typeof id!=='string'||!/^wal_[0-9a-hjkmnp-tv-z]{26}$/.test(id)||seen.has(id))return invalid()
    seen.add(id)
    const updated=row.updated_at===undefined?undefined:instant(row.updated_at)
    if(updated&&updated>receipt||row.provisional!==undefined&&typeof row.provisional!=='boolean')return invalid()
    const scope={resourceId:'wallet/'+id,currency:code(row.currency_code),coverage:'resource' as const,providerUpdatedAt:updated}
    for(const key of walletFields){
      const v=row[key]
      if(typeof v!=='string'||!/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(v))return invalid()
      const n=decimal(v)
      if(key!=='balance'&&key!=='settled_balance'&&n.startsWith('-'))return invalid()
      metrics.push(['wallet_'+key,n,scope])
    }
  }
  return {metrics,walletIds:[...seen].sort()}
}
export function workspaceIdentity(body:unknown){
  const row=checked(body)
  if(typeof row.id!=='string'||!/^ws_[0-9a-hjkmnp-tv-z]{26}$/.test(row.id)||
    typeof row.organization_id!=='string'||!/^org_[0-9a-hjkmnp-tv-z]{26}$/.test(row.organization_id))return invalid()
  return {ws:row.id,org:row.organization_id}
}
type LegacyReport=keyof typeof birdLegacyPaths
const voice=['count','successCount','failureCount','totalDuration']
const legacyColumns:Record<LegacyReport,readonly string[]>={sms:['submittedCount','deliveredCount','processingCount','failedCount','deliveryImpossibleCount'],
  call:voice,leg:voice,conversation:['count'],email:['count'],flow:['count'],invocation:['count','successCount','failureCount'],step:['count','successCount','failureCount']}
export function dayScope(date:string){
  const start=instant(date+'T00:00:00Z',true)
  return {periodStart:start,periodEnd:new Date(Date.parse(start)+86400000).toISOString(),reportedDate:date}
}
export function legacyDaily(name:LegacyReport,body:unknown,date:string):RawMetric[]{
  const total=name==='conversation'?'total_count':'totalCount',parent=envelope(body,['items','ref',total]),items=rows(parent.items,1)
  if(natural(parent[total])!==String(items.length))return invalid()
  if(!items.length)return []
  const row=checked(items[0]),period=dayScope(date)
  if(typeof row.timestamp!=='string'||/\.\d*[1-9]/.test(row.timestamp)||instant(row.timestamp)!==period.periodStart)return invalid()
  const groups=name==='email'?['email','message']:name==='sms'||name==='conversation'?['message']:[name]
  const present=groups.filter(k=>row[k]!==undefined)
  if(present.length!==1||Object.keys(object(row[present[0]!])).length)return invalid()
  return legacyColumns[name].map(key=>[key==='totalDuration'?'legacy_daily_duration':'legacy_daily_count',natural(row[key]),{
    ...period,resourceId:'legacy/'+name+'/'+key,coverage:'account'
  }])
}
type ModernReport=keyof typeof birdDailyPaths
const inbound={'':['received']}
const columns:Record<ModernReport,Record<string,string[]>>={
 'sms-in':inbound,'whatsapp-in':inbound,'amb-in':inbound,'amb-conversations':{counts:['started','reopened','closed','conversations']},
 'sms-out':{delivery:['accepted','sent','delivered','undelivered','failed','rejected','expired']},
 'whatsapp-out':{delivery:['accepted','sent','delivered','failed','rejected'],engagement:['read']},
 'amb-out':{counts:['accepted','sent','send_failed','rejected']},
 'email-out':{'':['sends_accepted'],delivery:['processed','delivered','bounced','complained','deferred','rejected','oob_bounces','effective_delivered','all_bounces'],
  engagement:['opens','opens_non_prefetched','unique_opens','unique_opens_non_prefetched','clicks','unique_clicks','unsubscribes']}
}
export function modernDaily(name:ModernReport,body:unknown,date:string,ws:string,receipt:string):RawMetric[]{
  const parent=envelope(body,name.startsWith('amb-')?['data','period','attribution']:['data','period']),period=checked(parent.period),items=rows(parent.data,1),window=dayScope(date)
  if(period.from!==date||period.to!==date||period.grain!=='day'||items.length!==1)return invalid()
  if(name.startsWith('amb-')&&parent.attribution!==(name==='amb-out'?'accepted_time':'event_time'))return invalid()
  const updated=period.data_as_of==null?undefined:instant(period.data_as_of)
  if(updated&&updated>receipt)return invalid()
  const row=checked(items[0]),points:RawMetric[]=[]
  if(row.bucket!==date)return invalid()
  for(const [group,fields] of Object.entries(columns[name])){
    const data=group?checked(row[group]):row
    for(const key of fields){
      const resourceId=[ws,name,group,key].filter(Boolean).join('/')
      const metric=key.startsWith('unique_')||key==='conversations'?'workspace_daily_distinct':'workspace_daily_count'
      points.push([metric,natural(data[key]),{...window,resourceId,coverage:'resource',providerUpdatedAt:updated,
        completeness:updated&&updated>=window.periodEnd?'complete':'unknown'}])
    }
  }
  return points
}
