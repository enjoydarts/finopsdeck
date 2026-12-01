import {decimal,instant,JsonNumber,object,ProviderError} from '../../plugin-sdk/src/index.ts'
import type {RawMetric} from '../src/collectors.ts'
import {sendGridCounters} from './definition.ts'

export function invalid():never{throw new ProviderError('invalid_response')}
function record(input:unknown,fields:readonly string[]){
 const row=object(input)
 if(Object.keys(row).some(key=>!fields.includes(key)))invalid()
 return row
}
function number(input:unknown,integer=true){
 if(!(input instanceof JsonNumber))invalid()
 const normalized=decimal(input,integer)
 if(normalized.startsWith('-'))invalid()
 return normalized
}
function numericId(value:string){if(!/^[1-9]\d{0,18}$/.test(value))invalid();return value}
function reportDate(value:unknown){
 if(typeof value!=='string'||!/^\d{4}-\d\d-\d\d$/.test(value))invalid()
 instant(value+'T00:00:00Z');return value
}
export function creditMetrics(input:unknown):RawMetric[]{
 const row=record(input,['used','total','remain','overage','last_reset','next_reset','reset_frequency'])
 if(!['used','total','remain','overage'].some(k=>Object.hasOwn(row,k)))invalid()
 const start=row.last_reset===undefined?undefined:reportDate(row.last_reset),end=row.next_reset===undefined?undefined:reportDate(row.next_reset)
 if(start&&end&&start>=end||row.reset_frequency!==undefined&&typeof row.reset_frequency!=='string')invalid()
 return ([['used','emails_used'],['total','email_limit'],['remain','emails_remaining'],['overage','overdrawn_credits']] as const)
  .flatMap(([field,key]):RawMetric[]=>row[field]===undefined?[]:[[key,number(row[field])]])
}
export function accountMetrics(input:unknown):RawMetric[]{
 const row=record(input,['type','reputation']),result:RawMetric[]=[]
 if(!Object.keys(row).length)invalid()
 if(row.type!==undefined){if(row.type!=='free'&&row.type!=='paid')invalid();result.push(['account_paid',row.type==='paid'?'1':'0'])}
 if(row.reputation!==undefined)result.push(['sender_reputation',number(row.reputation,false)])
 return result
}
export function contactMetrics(input:unknown):RawMetric[]{
 const root=record(input,['contact_count','billable_count','billable_breakdown']),result:RawMetric[]=[]
 if(!Object.keys(root).length)invalid()
 if(root.contact_count!==undefined)result.push(['contacts',number(root.contact_count)])
 if(root.billable_count!==undefined)result.push(['billable_contacts',number(root.billable_count)])
 if(root.billable_breakdown!==undefined){
  const breakdown=record(root.billable_breakdown,['total','breakdown'])
  if(breakdown.total!==undefined)result.push(['subusers_billable_contacts',number(breakdown.total)])
  if(breakdown.breakdown!==undefined){
   let sum=0n
   for(const [id,raw] of Object.entries(object(breakdown.breakdown))){
    const count=number(raw);sum+=BigInt(count)
    result.push(['subuser_billable_contacts',count,{resourceId:'subuser/'+numericId(id)}])
   }
   if(breakdown.total!==undefined&&sum!==BigInt(number(breakdown.total)))invalid()
  }
 }
 return result
}
export interface Child {id:string;name:string;region:'global'|'eu';disabled?:boolean}
export function inventoryRows(input:unknown):Child[]{
 if(!Array.isArray(input)||input.length>100)invalid()
 return input.map(value=>{
  const r=record(value,['id','username','region','disabled','email'])
  if(typeof r.username!=='string'||!r.username||r.username.length>254||/[\x00-\x20\x7f/\\?#]/.test(r.username)||
   r.username==='.'||r.username==='..'||(r.region!=='global'&&r.region!=='eu')||r.disabled!==undefined&&typeof r.disabled!=='boolean')invalid()
  return {id:numericId(number(r.id)),name:r.username,region:r.region,...(typeof r.disabled==='boolean'?{disabled:r.disabled}:{})}
 })
}
export function childCreditMetrics(input:unknown,resourceId:string):RawMetric[]{
 const row=record(input,['type','reset_frequency','remain','total','used']),details={resourceId},type=row.type
 if(type!=='unlimited'&&type!=='recurring'&&type!=='nonrecurring')invalid()
 if(row.reset_frequency!=null&&(type!=='recurring'||!['daily','weekly','monthly'].includes(String(row.reset_frequency))))invalid()
 const output:RawMetric[]=[['subuser_credits_unlimited',type==='unlimited'?'1':'0',details]]
 for(const [field,key] of [['remain','subuser_credits_remaining'],['total','subuser_credit_limit'],['used','subuser_credits_used']] as const){
  const value=row[field];if(value===undefined)continue
  const inapplicable=type==='unlimited'||type==='nonrecurring'&&field!=='remain'
  if(inapplicable){if(value!==null)invalid();continue}
  if(value===null)invalid()
  output.push([key,number(value),details])
 }
 return output
}
export function statsMetrics(input:unknown,date:string,children?:ReadonlyMap<string,Child>):RawMetric[]{
 if(!Array.isArray(input)||input.length>1)invalid()
 if(!input.length)return []
 const day=record(input[0],['date','stats'])
 if(day.date!==date||!Array.isArray(day.stats)||day.stats.length>(children?.size??1))invalid()
 const seen=new Set<string>(),result:RawMetric[]=[]
 for(const entry of day.stats){
  const row=record(entry,children?['name','type','metrics']:['metrics']),values=record(row.metrics,sendGridCounters)
  const child=typeof row.name==='string'?children?.get(row.name):undefined
  if(children&&(!child||row.type!=='subuser'||seen.has(child.id)))invalid()
  if(child)seen.add(child.id)
  for(const field of sendGridCounters){
   if(values[field]!==undefined)result.push([(child?'subuser_daily_':'daily_')+field,number(values[field]),
    {reportedDate:date,...(child?{resourceId:'subuser/'+child.id}:{})}])
  }
 }
 return result
}
