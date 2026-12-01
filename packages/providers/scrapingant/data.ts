import {decimal,instant,JsonNumber,object,ProviderError} from '../../plugin-sdk/src/index.ts'
import type {RawMetric} from '../src/collectors.ts'

const fields=['plan_name','start_date','end_date','plan_total_credits','remained_credits']
const tiers=new Set(['free','enthusiast','startup','business','business pro','custom'])
function invalid():never{throw new ProviderError('invalid_response')}

function credits(raw:unknown){
 if(!(raw instanceof JsonNumber))return invalid()
 const value=decimal(raw,true)
 if(value.startsWith('-'))return invalid()
 return BigInt(value)
}

const hourInNanoseconds=3_600_000_000_000n

function boundary(raw:unknown,input=false){
 if(typeof raw!=='string')return invalid()
 const match=/^(\d{4}-\d\d-\d\d)T\d\d:\d\d:\d\d(?:\.(\d{1,9}))?(Z|[+-]\d\d:\d\d)?$/.exec(raw)
 if(!match)return invalid()
 const zoned=match[3]!==undefined
 // For local times, this is a sortable wall-clock value only. Never publish it as an instant.
 const value=instant(zoned||input?raw:raw+'Z',input)
 const nanosecondTail=BigInt((match[2]??'').padEnd(9,'0').slice(3))
 const nanos=BigInt(Date.parse(value))*1_000_000n+nanosecondTail
 return {localDate:match[1]!,zoned,value,nanos,exactMilliseconds:nanosecondTail===0n}
}

export function scrapingAntUsage(raw:unknown,observedAt:string):RawMetric[]{
 const row=object(raw)
 if(Object.keys(row).some(k=>!fields.includes(k))||typeof row.plan_name!=='string'||!row.plan_name.trim())invalid()
 const total=credits(row.plan_total_credits),remaining=credits(row.remained_credits)
 if(remaining>total)invalid()
 const start=boundary(row.start_date),end=boundary(row.end_date)
 if(start.zoned!==end.zoned||start.nanos>=end.nanos)invalid()
 const now=boundary(observedAt,true).nanos
 // A local time might be anywhere between UTC−12 and UTC+14.
 const earliest=start.nanos-(start.zoned?0n:14n*hourInNanoseconds)
 const latest=end.nanos+(end.zoned?0n:12n*hourInNanoseconds)
 if(now<earliest||now>=latest)invalid()
 const window=start.zoned&&start.exactMilliseconds&&end.exactMilliseconds?
  {periodStart:start.value,periodEnd:end.value,resetAt:end.value}:{}
 const points:RawMetric[]=[['remaining_credits',String(remaining),window],['credit_limit',String(total),window],
  ['credits_used',String(total-remaining),window]]
 const tier=row.plan_name.toLowerCase()
 if(tiers.has(tier))points.push(['plan_tier','1',{resourceId:'plan/'+tier.replaceAll(' ','-')}])
 points.push(['subscription_period','1',{resourceId:'subscription-period/'+start.localDate+'/'+end.localDate}])
 return points
}
