import {decimal,JsonNumber,object,ProviderError} from '../../plugin-sdk/src/index.ts'
import type {RawMetric} from '../src/collectors.ts'
import {computeModelKeys} from './definition.ts'

function invalid():never{throw new ProviderError('invalid_response')}
function numeric(raw:unknown,count=false,signed=false){
 if(!(raw instanceof JsonNumber))return invalid()
 const result=decimal(raw,count)
 if(result.length>128||!signed&&result.startsWith('-'))return invalid()
 return result
}
function envelope(raw:unknown,keys?:readonly string[]){
 const r=object(raw)
 for(const k of Object.keys(r)){
  if(keys&&!keys.includes(k))invalid()
  const name=k.toLowerCase().replaceAll('_','').replaceAll('-','')
  if(/^(?:errors?|warnings?|messages?|statuscode|partial.*|(?:is)?(?:partial.*|incomplete|truncated)|next.*|hasmore|hasnext.*|pagination|pager|cursor|pages|pageinfo|totalcount|pagecount)$/.test(name)||
   /^(?:is)?(?:success|complete)$/.test(name)&&r[k]!==true)invalid()
 }
 return r
}
export function computeBalance(raw:unknown):RawMetric[]{
 const r=envelope(raw,['object','usd','credits','total_deposited','total_spent']),points:RawMetric[]=[]
 if(r.object!=='balance')invalid()
 if(r.usd!=null)points.push(['usd_balance',numeric(r.usd,false,true),{currency:'USD'}])
 for(const [field,key] of [['credits','remaining_credits'],['total_deposited','deposited_credits'],['total_spent','spent_credits']] as const){
  if(r[field]!=null)points.push([key,numeric(r[field],true)])
 }
 if(!points.length)invalid()
 return points
}
export function computeModels(raw:unknown):RawMetric[]{
 const r=envelope(raw,['object','data'])
 if(r.object!=='list'||!Array.isArray(r.data))invalid()
 if(r.data.length>256)throw new ProviderError('response_too_large')
 const seen=new Set<string>(),points:RawMetric[]=[['catalog_model_count',String(r.data.length),{resourceId:'catalog/models'}]]
 for(const item of r.data){
  const m=envelope(item)
  if(m.object!==undefined&&m.object!=='model'||typeof m.id!=='string'||! /^[A-Za-z0-9][A-Za-z0-9_.-]{0,95}$/.test(m.id)||
    /^(?:sk[-_]|cwt_)/i.test(m.id)||seen.has(m.id))invalid()
  seen.add(m.id)
  const resourceId='model/'+m.id
  if(m.available!=null){
   if(typeof m.available!=='boolean')invalid()
   points.push([computeModelKeys[0],m.available?'1':'0',{resourceId}])
  }
  if(m.pricing==null)continue
  const pricing=envelope(m.pricing)
  if(typeof pricing.type!=='string'||!pricing.type)invalid()
  if(pricing.type!=='per_token')continue
  for(const [field,key] of [['usd_per_m_input',computeModelKeys[1]],['usd_per_m_output',computeModelKeys[2]]] as const){
   if(pricing[field]!=null)points.push([key,numeric(pricing[field]),{resourceId,currency:'USD'}])
  }
 }
 return points
}
