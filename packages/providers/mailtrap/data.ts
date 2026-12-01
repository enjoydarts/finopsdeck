import {decimal,instant,JsonNumber,object,ProviderError} from '../../plugin-sdk/src/index.ts'
import type {RawMetric} from '../src/collectors.ts'
import {cycleMeters,liveKeys,marketingKeys} from './definition.ts'

export function invalid():never{throw new ProviderError('invalid_response')}
function record(raw:unknown,allowed:readonly string[]){
 const r=object(raw)
 if(Object.keys(r).some(k=>!allowed.includes(k)))invalid()
 return r
}
function number(value:unknown,count=false){
 if(!(value instanceof JsonNumber))invalid()
 return decimal(value,count)
}
export function inventory(raw:unknown){
 if(!Array.isArray(raw))invalid()
 const ids=new Set<string>()
 for(const item of raw){
  const account=record(item,['id','name','access_levels']),id=number(account.id,true)
  if(!/^[1-9]\d{0,18}$/.test(id)||ids.has(id))invalid()
  if(account.access_levels!==undefined){
   if(!Array.isArray(account.access_levels))invalid()
   for(const level of account.access_levels)number(level,true)
  }
  ids.add(id)
 }
 return [...ids].sort((a,b)=>a.length-b.length||(a<b?-1:a>b?1:0))
}
function time(raw:unknown){
 if(typeof raw!=='string'||/\.\d{3}\d*[1-9]\d*(?:Z|[+-])/.test(raw))invalid()
 return instant(raw)
}
export function billingUsage(raw:unknown,at:string):RawMetric[]{
 const r=record(raw,['billing','testing','sending','marketing']),cycle=record(r.billing,['cycle_start','cycle_end'])
 const periodStart=time(cycle.cycle_start),periodEnd=time(cycle.cycle_end)
 if(periodStart>=periodEnd||at<periodStart||at>=periodEnd)invalid()
 const details={periodStart,periodEnd,resetAt:periodEnd,resourceId:'billing/subscription',coverage:'account' as const}
 const points:RawMetric[]=[]
 for(const product of ['testing','sending','marketing'] as const){
  if(r[product]===undefined)continue
  const section=record(r[product],['plan','usage'])
  if(section.plan!==undefined){
   const plan=record(section.plan,['name'])
   if(plan.name!==undefined&&typeof plan.name!=='string')invalid()
  }
  if(section.usage===undefined)continue
  const meters=cycleMeters.filter(([key])=>key===product),usage=record(section.usage,meters.map(([,native])=>native))
  for(const [,native,id] of meters){
   if(usage[native]===undefined)continue
   const pair=record(usage[native],['current','limit'])
   if(pair.current!==undefined)points.push(['cycle_'+id+'_used',number(pair.current,true),details])
   if(pair.limit!==undefined)points.push(['cycle_'+id+'_limit',number(pair.limit,true),details])
  }
 }
 return points
}
function stats(raw:unknown,date:string,id:string,product:'sending'|'marketing'):RawMetric[]{
 const marketing=product==='marketing',names=marketing?marketingKeys:liveKeys
 const keys=names.flatMap(name=>[name+'_count',name+'_rate'])
 if(marketing)keys.push('sent_count')
 const r=record(raw,keys)
 const details={reportedDate:date,resourceId:'account/'+id+'/'+product,coverage:marketing?'account' as const:'resource' as const}
 const points:RawMetric[]=[]
 for(const key of keys){
  const v=r[key]
  if(v===undefined||v===null){
   if(marketing)invalid()
   continue
  }
  const rate=key.endsWith('_rate')
  let value=number(v,!rate)
  if(rate){
   if(value!=='0'&&value!=='1'&&!value.startsWith('0.'))invalid()
   value=decimal(value+'e2')
  }
  points.push(['daily_'+product+'_'+key,value,details])
 }
 if(!points.length)invalid()
 return points
}
export function sending(raw:unknown,date:string,id:string){
 if(!Array.isArray(raw)||raw.length>1)invalid()
 if(!raw.length)return []
 const r=record(raw[0],['date','stats'])
 if(r.date!==date)invalid()
 return stats(r.stats,date,id,'sending')
}
export function marketing(raw:unknown,date:string,id:string){
 return stats(record(raw,['data']).data,date,id,'marketing')
}
