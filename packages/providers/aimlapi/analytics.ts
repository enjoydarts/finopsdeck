import {combineDecimals,instant} from '../../plugin-sdk/src/index.ts'
import type {RawMetric} from '../src/collectors.ts'
import {invalid,modelId,quantity,row,usd} from './data.ts'

function envelope(data:unknown,day:string,prefix?:string){
 const r=row(data,['api_key_prefix','start','end','spend','currency','requests','models','groups'])
 const start=instant(day+'T00:00:00Z'),end=new Date(Date.parse(start)+86400000).toISOString()
 if(r.api_key_prefix!==(prefix??null)||instant(r.start)!==start||instant(r.end)!==end)invalid()
 usd(r.currency)
 return {r,period:{periodStart:start,periodEnd:end,reportedDate:day},top:quantity(r.spend),charged:quantity(r.requests,true)}
}

export function keyTotal(data:unknown,day:string,id:string,prefix?:string):RawMetric[]{
 const {top,charged,period}=envelope(data,day,prefix)
 return [['daily_key_spend',top,{...period,resourceId:id,currency:'USD'}],['daily_key_charged_requests',charged,{...period,resourceId:id}]]
}

export function modelUsage(data:unknown,day:string,id:string,prefix?:string):RawMetric[]{
 const {r,period,charged}=envelope(data,day,prefix)
 if(!Array.isArray(r.models)||!Array.isArray(r.groups)||r.models.length>2000||r.groups.length>2000)invalid()
 const points:RawMetric[]=[]
 const models=new Map<string,{charged:string;spend:string}>()
 for(const entry of r.models){
  const m=row(entry,['model','spend','requests']),model=modelId(m.model)
  if(models.has(model))invalid()
  models.set(model,{spend:quantity(m.spend),charged:quantity(m.requests,true)})
 }
 let count='0'
 const seen=new Set<string>()
 for(const entry of r.groups){
  const g=row(entry,['day','model','spend','tokens','requests']),model=modelId(g.model)
  if(g.day!==day||seen.has(model))invalid()
  seen.add(model)
  const tokens=row(g.tokens,['total','input','output']),requests=row(g.requests,['total','charged','succeeded','failed'])
  const values={total:quantity(requests.total,true),charged:quantity(requests.charged,true),succeeded:quantity(requests.succeeded,true),failed:quantity(requests.failed,true)}
  if(combineDecimals(values.succeeded,values.failed,'add')!==values.total||BigInt(values.charged)>BigInt(values.succeeded))invalid()
  count=combineDecimals(count,values.charged,'add')
  const spend=quantity(g.spend),m=models.get(model)
  if(m?(m.charged!==values.charged||m.spend!==spend):values.charged!=='0'||spend!=='0')invalid()
  const details={...period,resourceId:id+'/model/'+model}
  points.push(['daily_key_model_spend',spend,{...details,currency:'USD'}],['daily_key_model_charged_requests',values.charged,details],
   ['daily_key_model_requests',values.total,details],['daily_key_model_succeeded_requests',values.succeeded,details],['daily_key_model_failed_requests',values.failed,details],
   ['daily_key_model_input_tokens',quantity(tokens.input,true),details],['daily_key_model_output_tokens',quantity(tokens.output,true),details],
   ['daily_key_model_total_tokens',quantity(tokens.total,true),details])
 }
 if(count!==charged||[...models.keys()].some(model=>!seen.has(model)))invalid()
 return points
}
