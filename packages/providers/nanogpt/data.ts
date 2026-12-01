import {combineDecimals,decimal,instant,JsonNumber,object,ProviderError,utcCalendarMonth} from '../../plugin-sdk/src/index.ts'
import type {RawMetric} from '../src/collectors.ts'
import {dimensionId} from '../src/usage-quantities.ts'
import {cacheFields,capFields,quotaFields,usageFields} from './definition.ts'

function invalid():never{throw new ProviderError('invalid_response')}
function report(input:unknown){
  const row=object(input)
  for(const [k,v] of Object.entries(row)){
    const field=k.replace(/_/g,'').toLowerCase()
    if(['error','errors','warnings','next','nextpage','nextcursor','nextpagetoken','totalpages','totalcount','pageinfo','pagination','truncated','partial','incomplete','isincomplete','hasmore','hasnext','hasnextpage','istruncated','ispartial'].includes(field)&&
      v!==null&&v!==false&&!(Array.isArray(v)&&v.length===0)||['success','issuccess','complete','iscomplete'].includes(field)&&v===false)invalid()
  }
  return row
}
function num(v:unknown,integer=false){
  if(!(v instanceof JsonNumber))invalid()
  const value=decimal(v,integer)
  if(value.startsWith('-'))invalid()
  return value
}
export function balances(body:unknown):RawMetric[]{
  const row=report(body)
  return [['usd_balance',decimal(row.usd_balance),{currency:'USD'}],['nano_balance',decimal(row.nano_balance)]]
}
export function subscription(body:unknown):RawMetric[]{
  const row=report(body)
  if(typeof row.active!=='boolean'||!['active','inactive','grace'].includes(String(row.state)))invalid()
  const period=report(row.period)
  if(!Object.hasOwn(period,'currentPeriodEnd'))invalid()
  const end=period.currentPeriodEnd===null?undefined:instant(period.currentPeriodEnd)
  const values:RawMetric[]=[['subscription_active',row.active?'1':'0',end?{periodEnd:end}:{}]]
  if(!row.active)return values
  const limits=report(row.limits)
  for(const [field,id] of quotaFields){
    if(field==='tokens'&&row.tokens===undefined&&row.tokenLimits===undefined)continue
    if(!Object.hasOwn(row,field))invalid()
    const limit=field==='tokens'?report(row.tokenLimits).total:limits[field]
    const quota=row[field]===null?undefined:report(row[field])
    const ms=quota?.resetAt==null?undefined:Number(num(quota.resetAt,true))
    if(ms!==undefined&&(!Number.isSafeInteger(ms)||ms>253402300799999))invalid()
    const details=ms===undefined?{}:{resetAt:new Date(ms).toISOString()}
    if(limit!==null)values.push([id+'_limit',num(limit,true),details])
    if(!quota)continue
    if(quota.degraded!==undefined&&typeof quota.degraded!=='boolean')invalid()
    if(quota.degraded===true)continue
    for(const role of ['used','remaining'] as const){
      if(quota[role]!==null)values.push([id+'_'+role,num(quota[role],true),details])
    }
  }
  return values
}
export function nanoQuotaPeriod(at:string,period:'daily'|'weekly'|'monthly'){
  if(period==='monthly')return utcCalendarMonth(at)
  const start=new Date(at.slice(0,10)+'T00:00:00Z')
  if(period==='weekly')start.setUTCDate(start.getUTCDate()-(start.getUTCDay()+6)%7)
  return {periodStart:start.toISOString(),periodEnd:new Date(+start+(period==='weekly'?7:1)*86400000).toISOString()}
}
export function managedKeys(body:unknown,at:string):RawMetric[]{
  const row=report(body)
  if(Object.keys(row).some(k=>k!=='data')||!Array.isArray(row.data)||row.data.length>200)invalid()
  const ids=new Set<string>(),values:RawMetric[]=[]
  for(const raw of row.data){
    const key=report(raw)
    if(key.object!=='api_key'||typeof key.id!=='string'||!/^([1-9]\d{0,31})$/.test(key.id)||ids.has(key.id)||
      (key.status!=='active'&&key.status!=='expired'))invalid()
    ids.add(key.id)
    if(key.status==='expired')continue
    for(const {field,id,unit,period,meter} of capFields){
      const v=key[field],window=nanoQuotaPeriod(at,period)
      if(v===null&&meter==='subscription_input_tokens')continue
      const value=v===null?'0':num(v,unit!=='money')
      const max=unit==='money'?100000:field==='daily_rpd_limit'?10000000:2147483647
      if(Number(value)>max||unit==='money'&&(value.split('.')[1]?.length??0)>4)invalid()
      values.push([id,value,{resourceId:'key/'+key.id,...window,resetAt:window.periodEnd,...(unit==='money'?{currency:'USD'}:{}),
        ...(v===null?{quotaLimitKind:'unlimited' as const}:{})}])
    }
  }
  return values
}
function bucket(input:unknown){
  const row=report(input)
  const nums=Object.fromEntries(usageFields.map(([f,,unit])=>[f,num(row[f],unit!=='money')])) as Record<typeof usageFields[number][0],string>
  const net=combineDecimals(nums.costUsd,nums.refundedUsd,'subtract')
  if(nums.netCostUsd!==(net.startsWith('-')?'0':net)||nums.totalTokens!==combineDecimals(nums.inputTokens,nums.outputTokens,'add'))invalid()
  return nums
}
export function keyId(input:unknown){
  const id=num(report(input).id,true)
  if(!/^[1-9]\d{0,31}$/.test(id))invalid()
  return 'key/'+id
}
function checkSource(input:unknown,day:string){
  const source=report(input)
  function days(k:string){
    const arr=source[k]
    if(!Array.isArray(arr)||arr.length>1||arr.some(d=>d!==day))invalid()
    return arr.length
  }
  const live=days('liveDays'),rollup=days('rollupDays'),missing=days('missingRollupDays')
  if(live+rollup!==1||missing>live)invalid()
}
function cacheValues(input:unknown){
  const row=report(input)
  return cacheFields.flatMap(([field,suffix,unit])=>{
    if(row[field]===undefined||row[field]===null&&unit==='tokens')return []
    return [{suffix,unit,value:num(row[field],true)}]
  })
}
function points(scope:'key'|'model',resourceId:string,nums:ReturnType<typeof bucket>,day:string,updated:string,raw:unknown,account?:string):RawMetric[]{
  const periodStart=day+'T00:00:00.000Z',periodEnd=new Date(Date.parse(periodStart)+86400000).toISOString()
  const common={resourceId,periodStart,periodEnd,reportedDate:day,providerUpdatedAt:updated}
  const result:RawMetric[]=usageFields.map(([field,suffix,unit])=>['daily_'+scope+'_'+suffix,nums[field],{...common,
    ...(unit==='money'?{currency:'USD'}:{}),...(field==='netCostUsd'&&account?{costEvidence:{billingAccountId:account}}:{})}])
  for(const {suffix,value} of cacheValues(raw))result.push(['daily_'+scope+'_'+suffix,value,common])
  return result
}
export function dailyKey(body:unknown,day:string,receipt:string,account:string):RawMetric[]{
  const row=report(body)
  if(row.object!=='usage'||row.scope!=='current_key'||row.from!==day||row.to!==day||row.timezone!=='UTC'||row.groupBy!=='day,model')invalid()
  const updated=instant(row.asOf),end=new Date(Date.parse(day+'T00:00:00Z')+86400000).toISOString()
  if(updated<end||updated>receipt)invalid()
  checkSource(row.source,day)
  const id=keyId(row.apiKey),totals=bucket(row.totals)
  if(!Array.isArray(row.byDay)||row.byDay.length>1)invalid()
  if(!row.byDay.length){
    if(Object.values(totals).some(v=>v!=='0'))invalid()
  }else{
    const date=report(row.byDay[0])
    if(date.date!==day)invalid()
    const dayTotals=bucket(date)
    if(usageFields.some(([f])=>dayTotals[f]!==totals[f]))invalid()
  }
  return points('key',id,totals,day,updated,row.totals,account)
}
export function dailyModels(body:unknown,day:string):RawMetric[]{
  const row=report(body),id=keyId(row.apiKey),updated=instant(row.asOf),totals=bucket(row.totals)
  if(!Array.isArray(row.byModel)||!Array.isArray(row.byDayModel)||row.byModel.length!==row.byDayModel.length||row.byModel.length>400)invalid()
  const byModel=new Map<string,ReturnType<typeof bucket>>()
  function modelId(model:unknown){
    if(typeof model!=='string'||model.length>160||!model.trim())invalid()
    return id+'/'+dimensionId('model',model)
  }
  for(const raw of row.byModel){
    const m=report(raw),resource=modelId(m.model)
    if(byModel.has(resource))invalid()
    byModel.set(resource,bucket(m))
  }
  const result:RawMetric[]=[],sums=new Map<string,string>()
  for(const raw of row.byDayModel){
    const m=report(raw),resource=modelId(m.model),values=bucket(m),expected=byModel.get(resource)
    if(m.date!==day||!expected||usageFields.some(([f])=>values[f]!==expected[f]))invalid()
    byModel.delete(resource)
    for(const [f] of usageFields)sums.set(f,combineDecimals(sums.get(f)??'0',values[f],'add'))
    result.push(...points('model',resource,values,day,updated,m))
  }
  // NanoGPT floors net cost separately in each bucket. Gross and refunded USD are additive.
  if(usageFields.some(([f])=>f!=='netCostUsd'&&(sums.get(f)??'0')!==totals[f]))invalid()
  return result
}
