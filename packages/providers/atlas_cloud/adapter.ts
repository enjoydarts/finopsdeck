import {atlasBalanceFields,atlasGrantFields,atlasQuantityFields} from './definition.ts'
import {decimal, JsonNumber, object, previousUtcDay, ProviderError} from '../../plugin-sdk/src/index.ts'
import type {Adapter, RawMetric, ReadContext} from '../src/collectors.ts'
import {dimensionId} from '../src/usage-quantities.ts'

const usd = {currency:'USD'} as const
const invalid = ():never => {throw new ProviderError('invalid_response')}
function publicText(value:unknown):string {
  if(typeof value !== 'string' || !value || value.length>1024 || /[\x00-\x1f\x7f]/.test(value)) return invalid()
  return value
}
function amount(input:unknown):string {
  const m=object(input)
  if(m.currency!=='usd' || typeof m.value!=='string' || !/^-?(?:0|[1-9]\d*)\.\d{6}$/.test(m.value)) return invalid()
  return decimal(m.value)
}
export function atlasBillingAccountId(payload:Record<string,unknown>):string {
  if(payload.object!=='balance' || payload.scope!=='account') return invalid()
  const account=object(payload.account)
  publicText(account.type)
  if(typeof account.name !== 'string') return invalid()
  return publicText(account.id)
}
export const atlasBalance:Adapter={
  path:'/public/v1/balance',auth:'bearer',source:'atlas-balance',decodeBillingAccountId:atlasBillingAccountId,
  refreshMetrics:[...atlasBalanceFields,...atlasGrantFields].map(([,key])=>key),
  decode(payload){
    atlasBillingAccountId(payload)
    publicText(payload.request_id)
    const grant=object(payload.credit_grant)
    publicText(grant.status)
    return [...atlasBalanceFields.map(([field,key]):RawMetric=>[key,amount(payload[field]),usd]),
      ...atlasGrantFields.map(([field,key]):RawMetric=>[key,amount(grant[field]),usd])]
  }
}
function verifyPage(page:Record<string,unknown>) {
  publicText(page.request_id)
  if(page.object!=='list' || page.scope!=='account' || !Array.isArray(page.data) || page.data.length>1) return invalid()
  if(page.has_more===false && page.next_page===null) return undefined
  if(page.has_more!==true || typeof page.next_page!=='string' || !/^[\x21-\x7e]{1,2048}$/.test(page.next_page)) return invalid()
  return page.next_page
}
function exactMidnight(stamp:unknown,bound:string) {
  return typeof stamp==='string' && stamp.slice(0,10)===bound.slice(0,10) && /^T00:00:00(?:\.0{1,9})?(?:Z|\+00:00)$/.test(stamp.slice(10))
}
function groupId(row:Record<string,unknown>):string {
  const model=object(row.model)
  if(!['text','image','video'].includes(model.type as string) || (row.model_type!==undefined && row.model_type!==model.type)) return invalid()
  const parts=[model.type,model.id]
  if(row.api_key===null) parts.push('no-key')
  else {
    const id=object(row.api_key).id
    if(typeof id!=='string' || !/^ak_[a-zA-Z0-9_-]+$/.test(id)) return invalid()
    parts.push('key',id)
  }
  if(row.source!==undefined) parts.push('source',object(row.source).type)
  return dimensionId('model-key',...parts)
}
function usageQuantities(row:Record<string,unknown>,prefix:string,scope:NonNullable<RawMetric[2]>):RawMetric[] {
  const usage=object(row.usage)
  return atlasQuantityFields.flatMap(([field,key]):RawMetric[]=>{
    const [group,detail]=field.split('.')
    const value=usage[group!]
    if(detail && value===null) return []
    const quantity=detail ? object(value)[detail] : value
    if(!(quantity instanceof JsonNumber)) return invalid()
    const normalized=decimal(quantity,true)
    if(BigInt(normalized)>9223372036854775807n) return invalid()
    return [[prefix+key,normalized,scope]]
  })
}
function decodePages(rawPages:unknown[],ctx:ReadContext,isUsage:boolean,grouped:boolean):RawMetric[] {
  const period=previousUtcDay(ctx.asOf)
  const type=isUsage?'usage':'model_cost'
  const seen=new Set<string>()
  const result:RawMetric[]=[]
  for(const raw of rawPages){
    const page=object(raw)
    const cursor=verifyPage(page)
    const buckets=page.data as unknown[]
    if(!buckets.length){if(cursor) return invalid(); continue}
    const bucket=object(buckets[0])
    if(bucket.object!==type+'.bucket' || bucket.date!==period.periodStart.slice(0,10) || bucket.partial!==false ||
      !exactMidnight(bucket.start_at,period.periodStart) || !exactMidnight(bucket.end_at,period.periodEnd) ||
      !exactMidnight(bucket.covered_until,period.periodEnd) || !Array.isArray(bucket.results) ||
      bucket.results.length>100 || (cursor && !bucket.results.length)) return invalid()
    for(const entry of bucket.results){
      const row=object(entry)
      if(row.object!==type+'.result' || (!grouped && ['model_type','model','source','api_key'].some(k=>Object.hasOwn(row,k)))) return invalid()
      const id=grouped?groupId(row):'account'
      if(seen.has(id)) return invalid()
      seen.add(id)
      const scope={...period,resourceId:id,completeness:'complete'} as const
      if(isUsage) result.push(...usageQuantities(row,grouped?'daily_model_key_':'daily_',scope))
      else result.push([grouped?'daily_model_key_cost':'daily_model_cost',amount(row.amount),{...scope,...usd}])
    }
  }
  return result
}
function billingReport(isUsage:boolean,grouped:boolean):Adapter {
  const report=isUsage?'usage':'costs'
  const prefix=grouped?'daily_model_key_':'daily_'
  const maxPages=3
  return {path:'/public/v1/model-'+report+'?scope=account'+(grouped?'&group_by[]=model&group_by[]=api_key':''),
    auth:'bearer',window:'previous_utc_day_start_end_snake_dates',history:'day',source:'atlas-'+(grouped?'model-key-':'account-')+report,
    allowEmpty:true,refreshMetrics:isUsage?atlasQuantityFields.map(([,key])=>prefix+key):[grouped?'daily_model_key_cost':'daily_model_cost'],
    ...(grouped ? {pageParameter:'page' as const,pagination:{maxRequests:maxPages,async read(http){
      const pages:unknown[]=[]
      const seen=new Set<string>()
      let cursor:string|undefined
      for(let i=0;i<maxPages;i++){
        const page=object(await http.get(cursor))
        pages.push(page)
        cursor=verifyPage(page)
        if(!cursor) return {pages}
        if(seen.has(cursor)) return invalid()
        seen.add(cursor)
      }
      return invalid()
    }}}:{}),
    decode(payload,ctx){
      if(grouped) return Array.isArray(payload.pages)?decodePages(payload.pages,ctx,isUsage,true):invalid()
      if(verifyPage(payload)!==undefined) return invalid()
      return decodePages([payload],ctx,isUsage,false)
    }}
}
export const atlasReports=[billingReport(false,false),billingReport(true,false),billingReport(false,true),billingReport(true,true)]
