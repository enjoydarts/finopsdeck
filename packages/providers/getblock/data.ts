import {currency,decimal,instant,JsonNumber,object,ProviderError} from '../../plugin-sdk/src/index.ts'
import type {RawMetric} from '../src/collectors.ts'

export function invalid():never{throw new ProviderError('invalid_response')}
export function fields(value:unknown,allowed:readonly string[]){
 const row=object(value)
 if(Object.keys(row).some(k=>!allowed.includes(k)))invalid()
 return row
}
export function integer(value:unknown,signed=false){
 if(!(value instanceof JsonNumber))invalid()
 const n=decimal(value,!signed)
 if(n.includes('.')||BigInt(n)<-9223372036854775808n||BigInt(n)>9223372036854775807n)invalid()
 return n
}
function bool(value:unknown){if(typeof value!=='boolean')invalid();return value?'1':'0'}
export function ident(v:unknown){if(typeof v!=='string'||!/^[A-Za-z0-9][A-Za-z0-9_-]{0,95}$/.test(v))invalid();return v}
export function items(v:unknown,max=100){if(!Array.isArray(v)||v.length>max)invalid();return v}
export function pick(v:unknown,values:readonly string[]){if(typeof v!=='string'||!values.includes(v))invalid();return v}
export const scope=(resourceId:string)=>({resourceId,coverage:'resource' as const})
const balanceFields=['cu','credits']
export function prepaid(v:unknown):RawMetric[]{
 const entry=fields(v,balanceFields).credits
 if(entry===undefined)return []
 const cents=fields(entry,['balance_cents']).balance_cents
 return cents===undefined?[]:[['prepaid_balance',decimal(integer(cents,true)+'e-2'),{currency:'USD'}]]
}
export function cu(v:unknown):RawMetric[]{
 const data=fields(v,balanceFields).cu
 if(data===undefined)return []
 const keys=['total_balance','main_balance','extra_balance'],row=fields(data,keys),values=keys.map(k=>row[k]===undefined?undefined:integer(row[k]))
 const [total,main,extra]=values
 if(total!==undefined&&main!==undefined&&extra!==undefined&&BigInt(total)!==BigInt(main)+BigInt(extra))invalid()
 return values.flatMap((v,i):RawMetric[]=>v===undefined?[]:[[['compute_units_remaining','plan_compute_units_remaining','extra_compute_units_remaining'][i]!,v]])
}
export function balance(v:unknown){return [...prepaid(v),...cu(v)]}
const planFields=['id','name','status','period','type','limits','started_at','paid_until','current_period_end']
export function plan(v:unknown,_at:string):RawMetric[]{
 const root=fields(v,['has_plan','plan']),active=bool(root.has_plan),out:RawMetric[]=[['has_plan',active]]
 if(active==='0'){if(root.plan!==null)invalid();return out}
 const p=fields(root.plan,planFields),id=ident(p.id),r='plan/'+id
 out.push(['plan_selected','1',scope(r)])
 if(p.status!==undefined)out.push(['plan_grace',pick(p.status,['active','grace_period'])==='grace_period'?'1':'0'])
 if(p.type!==undefined)out.push(['plan_trial',pick(p.type,['regular','trial'])==='trial'?'1':'0'])
 if(p.limits!==undefined){
  const l=fields(p.limits,['rps','max_tokens','cu_amount','cu_replenishment'])
  for(const [native,k] of [['rps','plan_rps_limit'],['max_tokens','plan_token_limit'],['cu_amount','plan_cu_allowance']] as const){
   if(l[native]!==undefined){const val=integer(l[native]);if(val!=='0')out.push([k,val])}
  }
  if(l.cu_replenishment)out.push(['cu_replenishment','1',scope(r+'/replenishment/'+ident(l.cu_replenishment))])
 }
 return out
}
export function pricingRow(v:unknown):RawMetric[]{
 const r=fields(v,['id','name','currency','limits','periods']),id=ident(r.id),ccy=currency(r.currency),seen=new Set<string>()
 return items(r.periods).flatMap((p):RawMetric[]=>{
  const row=fields(p,['period','base','first_payment','renewal']),period=ident(row.period)
  if(!/^[1-9]\d{0,3}[mdy]$/.test(period)||seen.has(period))invalid()
  seen.add(period)
  return [['base','plan_base_quote'],['first_payment','plan_first_quote'],['renewal','plan_renewal_quote']].flatMap(([field,k]):RawMetric[]=>{
   const value=row[field!];if(value===undefined)return []
   if(!(value instanceof JsonNumber))invalid()
   const price=decimal(value)
   if(price.startsWith('-')||(price.split('.')[1]?.length??0)>2)invalid()
   return [[k!,price,{...scope('offer/'+id+'/'+period),currency:ccy}]]
  })
 })
}
const capFields={active_webhooks:'webhook_count_limit',addresses_per_webhook:'webhook_addresses_per_hook',inline_addresses:'webhook_inline_limit',list_refs:'webhook_list_refs_limit',addresses_per_list:'addresses_per_list',address_lists:'address_lists_limit',addresses_per_account:'webhook_addresses_limit',events_per_second:'webhook_event_rate',events_burst:'webhook_burst_limit'}
export function webhookLimits(v:unknown):RawMetric[]{
 const r=fields(v,['tier','account_type','plan_required','caps','usage']),out:RawMetric[]=[]
 if(r.plan_required!==undefined)out.push(['webhook_plan_required',bool(r.plan_required)])
 if(r.usage!==undefined){
  const n=fields(r.usage,['account_addresses']).account_addresses
  const rawLimit=r.caps===undefined?undefined:object(r.caps).addresses_per_account
  if(n!==undefined)out.push(['webhook_addresses_used',integer(n),rawLimit!==undefined&&integer(rawLimit)==='0'?{quotaLimitKind:'unlimited'}:undefined])
 }
 if(r.caps===undefined)return out
 const c=fields(r.caps,Object.keys(capFields))
 for(const [native,key] of Object.entries(capFields)){
  if(c[native]===undefined)continue
  let n=integer(c[native])
  if(native==='addresses_per_account')out.push(['webhook_addresses_unlimited',n==='0'?'1':'0'])
  if(n==='0'&&['addresses_per_account','events_per_second'].includes(native))continue
  if(n==='0'&&native==='events_burst'){
   if(c.events_per_second===undefined)continue
   n=integer(c.events_per_second);if(n==='0')continue
  }
  out.push([key,n])
 }
 return out
}
export function hookId(v:unknown){if(typeof v!=='string'||!/^wh_[1-9A-HJ-NP-Za-km-z]{12}$/.test(v))invalid();return v}
export function webhookStats(v:unknown,expected:string,at:string):RawMetric[]{
 const r=fields(v,['webhook_id','delivered_total','failed_total','rate_limited_total','last_delivered_at','updated_at','rates','rates_available'])
 if(hookId(r.webhook_id)!==expected)invalid()
 for(const key of ['updated_at','last_delivered_at'])if(r[key]!=null&&instant(r[key])>at)invalid()
 const out:RawMetric[]=[],root='webhook/'+expected
 for(const [native,key] of [['delivered_total','webhook_delivered_total'],['failed_total','webhook_failed_total'],['rate_limited_total','webhook_rate_limited_total']] as const)
  if(r[native]!==undefined)out.push([key,integer(r[native]),scope(root)])
 if(r.rates_available===false){if(r.rates!=null)invalid();return out}
 if(r.rates_available!==true||r.rates==null){if(r.rates_available!==undefined||r.rates!=null)invalid();return out}
 const rates=fields(r.rates,['window_60s','window_300s','window_3600s'])
 for(const [window,raw] of Object.entries(rates)){
  const row=fields(raw,['delivered','failed'])
  for(const native of ['delivered','failed'])if(row[native]!==undefined)out.push(['webhook_window_'+native,integer(row[native]),scope(root+'/'+window)])
 }
 return out
}
