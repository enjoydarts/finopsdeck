import {combineDecimals,decimal,instant,JsonNumber,object,ProviderError} from '../../plugin-sdk/src/index.ts'
import type {RawMetric} from '../src/collectors.ts'
import {messageMetrics} from './definition.ts'

function invalid():never {throw new ProviderError('invalid_response')}
function quantity(input:unknown,integer:boolean):string {
  if(!(input instanceof JsonNumber))invalid()
  const value=decimal(input,integer)
  if(value.startsWith('-')||integer&&BigInt(value)>2147483647n)invalid()
  return value
}

function profileObject(value:unknown){
  const row=object(value)
  // The documented Error envelope carries type, title and status, with an optional detail.
  if(['error','errors','type','title','status','detail'].some(key=>Object.hasOwn(row,key))||
    row.success===false||row.ok===false)invalid()
  return row
}

export function bulkSmsProfile(payload:Record<string,unknown>):RawMetric[]{
  const root=profileObject(payload),credits=profileObject(root.credits),quota=profileObject(root.quota)
  const points:RawMetric[]=[['account_credits',quantity(credits.balance,false)]]
  if(credits.limit!=null)points.push(['credit_limit',quantity(credits.limit,true)])
  points.push(['daily_message_limit',quantity(quota.size,true)],['daily_messages_remaining',quantity(quota.remaining,true)])
  return points
}

const optionalTotal=()=>({value:'0' as string|undefined,invalid:false})
const totals=()=>({messages:0,parts:optionalTotal(),credits:optionalTotal()})
export const messageTotals=()=>({SENT:totals(),RECEIVED:totals()})
type Totals=ReturnType<typeof messageTotals>

function addOptional(total:ReturnType<typeof optionalTotal>,input:unknown,integer:boolean){
  if(input==null){total.value=undefined;return}
  try{
    const value=quantity(input,integer)
    if(total.value!==undefined)total.value=combineDecimals(total.value,value,'add')
  }catch(cause){
    if(!(cause instanceof ProviderError))throw cause
    total.value=undefined
    total.invalid=true
  }
}

// The provider has no field projection. Only the cursor and aggregate numbers leave this function.
export function addMessagePage(input:unknown,totals:Totals,start:string,end:string,before?:string):string|undefined{
  if(!Array.isArray(input)||input.length>100)invalid()
  let previous=before
  for(const entry of input){
    const row=object(entry),id=row.id
    if(typeof id!=='string'||!/^([1-9]\d{0,18})$/.test(id)||BigInt(id)>9223372036854775807n||
      previous!==undefined&&BigInt(id)>=BigInt(previous))invalid()
    const date=instant(object(row.submission).date)
    if(date<start||date>=end||row.type!=='SENT'&&row.type!=='RECEIVED')invalid()
    const group=totals[row.type]
    group.messages++
    addOptional(group.parts,row.numberOfParts,true)
    addOptional(group.credits,row.creditCost,false)
    previous=id
  }
  return input.length?previous:undefined
}
export function dailyMetrics(totals:Totals,period:{periodStart:string;periodEnd:string},recent:boolean){
  const result:{counts:RawMetric[];parts:RawMetric[];credits:RawMetric[]}={counts:[],parts:[],credits:[]}
  const details={...period,reportedDate:period.periodStart.slice(0,10),completeness:recent?'complete' as const:'unknown' as const}
  for(const index of [0,1] as const){
    const group=index===0?totals.SENT:totals.RECEIVED
    if(!recent&&group.messages===0)continue
    result.counts.push([messageMetrics.counts[index],String(group.messages),details])
    if(group.parts.value!==undefined)result.parts.push([messageMetrics.parts[index],group.parts.value,details])
    if(group.credits.value!==undefined)result.credits.push([messageMetrics.credits[index],group.credits.value,details])
  }
  return result
}
