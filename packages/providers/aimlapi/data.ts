import {decimal,instant,JsonNumber,object,ProviderError} from '../../plugin-sdk/src/index.ts'
import type {RawMetric} from '../src/collectors.ts'
import {limitIds} from './definition.ts'

export function invalid():never{throw new ProviderError('invalid_response')}
export function row(data:unknown,keys:readonly string[]){
 const r=object(data)
 if(Object.keys(r).some(k=>!keys.includes(k)))invalid()
 return r
}
export function quantity(input:unknown,count=false,signed=false):string{
 if(!(input instanceof JsonNumber))invalid()
 const value=decimal(input,count)
 if(!signed&&value.startsWith('-'))invalid()
 return value
}
export function usd(value:unknown){if(value!=='USD')invalid()}
export async function digest(value:string){
 const data=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(value))
 return Array.from(new Uint8Array(data),b=>b.toString(16).padStart(2,'0')).join('')
}
export async function keyId(prefix:string){return 'key/'+await digest('aimlapi/key/v1\0'+prefix)}
export function modelId(value:unknown){
 if(typeof value!=='string'||value.length>200||!/^[A-Za-z0-9][A-Za-z0-9_.:@+-]*(?:\/[A-Za-z0-9][A-Za-z0-9_.:@+-]*)*$/.test(value)||
  /^(?:sk[-_]|bearer|api[-_]?key)/i.test(value))invalid()
 return encodeURIComponent(value)
}
export function legacy(data:unknown,received:string,resourceId:string):RawMetric[]{
 const r=row(data,['balance','lowBalance','lowBalanceThreshold','lastUpdated','autoDebitStatus','status','statusExplanation'])
 const stamp={providerUpdatedAt:instant(r.lastUpdated),coverage:'resource' as const,resourceId}
 if(stamp.providerUpdatedAt>received)invalid()
 const credit=(v:unknown)=>{const amount=decimal(v);if(amount.startsWith('-'))invalid();return amount}
 const points:RawMetric[]=[['balance_credits',credit(r.balance),stamp],['low_balance_threshold',credit(r.lowBalanceThreshold),stamp]]
 if(typeof r.lowBalance!=='boolean')invalid()
 points.push(['low_balance',r.lowBalance?'1':'0',stamp])
 return points
}
export function wallet(data:unknown):RawMetric[]{
 const r=row(data,['current_balance','currency']);usd(r.currency)
 return [['wallet_balance',quantity(r.current_balance,false,true),{currency:'USD'}]]
}
export function detail(data:unknown){
 const r=row(data,['user_id','email','current_balance','currency','autotopup_settings'])
 const id=quantity(r.user_id,true)
 if(id==='0'||id.length>20)invalid()
 const balance=wallet({current_balance:r.current_balance,currency:r.currency})
 return {id,balance,settings:r.autotopup_settings}
}
export function settings(value:unknown):RawMetric[]{
 const r=row(value,['is_enabled','amount','currency','threshold'])
 if(typeof r.is_enabled!=='boolean')invalid()
 const points:RawMetric[]=[['auto_topup_enabled',r.is_enabled?'1':'0']]
 if(r.amount!=null||r.threshold!=null||r.currency!=null)usd(r.currency)
 if(r.threshold!=null)points.push(['auto_topup_threshold',quantity(r.threshold),{currency:'USD'}])
 if(r.amount!=null)points.push(['auto_topup_amount',quantity(r.amount),{currency:'USD'}])
 return points
}

export async function keyInventory(data:unknown,primary:string){
 const r=row(data,['data']);if(!Array.isArray(r.data)||r.data.length>1000)invalid()
 const seen=new Set<string>()
 const keys=await Promise.all(r.data.map(async entry=>{
  const k=row(entry,['name','disabled','prefix','scopes','limit','created_at','updated_at','monthly_usage'])
  if(typeof k.disabled!=='boolean'||typeof k.prefix!=='string'||!/^[A-Za-z0-9_-]{8}$/.test(k.prefix)||seen.has(k.prefix))invalid()
  seen.add(k.prefix)
  const created=instant(k.created_at),updated=instant(k.updated_at);if(updated<created)invalid()
  const resourceId=await keyId(k.prefix),points:RawMetric[]=[['key_disabled',k.disabled?'1':'0',{resourceId}]]
  if(k.limit!=null){
   const l=row(k.limit,['retention','threshold'])
   if(typeof l.retention!=='string'||!Object.hasOwn(limitIds,l.retention))invalid()
   points.push([limitIds[l.retention as keyof typeof limitIds],quantity(l.threshold),{resourceId,currency:'USD'}])
  }
  return {prefix:k.prefix,id:resourceId,points}
 }))
 if(!seen.has(primary))throw new ProviderError('invalid_credentials')
 return keys.sort((a,b)=>a.prefix<b.prefix?-1:1)
}
