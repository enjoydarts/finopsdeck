import {decimal,instant,object,previousUtcDay,ProviderError} from '../../plugin-sdk/src/index.ts'
import type {Adapter,RawMetric,ReadContext} from '../src/collectors.ts'
import {accountMeters,wasabiMeters} from './definition.ts'

const path='/v1/standalone/utilizations'
const query='?pageNum=0&pageSize=100'
const pageSize=100,maxBucketPages=4
function invalid():never {throw new ProviderError('invalid_response')}

function id(value:unknown):string {
  const n=decimal(value,true)
  if(n==='0'||n.length>20) invalid()
  return n
}
function unique(set:Set<string>,key:string) {
  if(set.has(key)) invalid()
  set.add(key)
}
function accountId(rows:unknown) {
  if(!Array.isArray(rows)) return invalid()
  return rows.length?id(object(rows[0]).AcctNum):undefined
}
function dailyBoundary(value:unknown) {
  if(typeof value!=='string'||!/^\d{4}-\d\d-\d\dT00:00:00(?:\.0{1,9})?Z$/.test(value)) return invalid()
  return instant(value)
}
function readEnvelope(value:unknown,page:number) {
  const data=object(value),info=object(data.PageInfo)
  if(Object.keys(data).some(k=>k!=='Records'&&k!=='PageInfo')||
    Object.keys(info).some(k=>!['PageNum','PageSize','PageCount','RecordCount'].includes(k))||
    !Array.isArray(data.Records)||data.Records.length>pageSize||
    decimal(info.PageNum,true)!==String(page)||decimal(info.PageSize,true)!==String(pageSize)) return invalid()
  const count=Number(decimal(info.RecordCount,true)),pages=Number(decimal(info.PageCount,true))
  if(!Number.isSafeInteger(count)||!Number.isSafeInteger(pages)) invalid()
  if(page===0) {
    // Wasabi's account example counts a final empty page at an exact page-size boundary.
    if(pages!==Math.ceil(count/pageSize)&&pages!==Math.floor(count/pageSize)+1) invalid()
  } else if(count!==0||pages!==0) invalid()
  return {records:data.Records,count,pages}
}

function readRows(rows:unknown[],ctx:ReadContext,buckets:boolean):RawMetric[] {
  const period=previousUtcDay(ctx.asOf)
  const cutoff=ctx.collectedAt??ctx.asOf
  const records=new Set<string>(),slices=new Set<string>()
  const points:RawMetric[]=[]
  let account:string|undefined
  for(const value of rows){
    const row=object(value),acct=id(row.AcctNum)
    if(Object.keys(row).some(k=>/^(?:errors?|errorcode|errormessage|status|success|partial|ispartial|truncated|istruncated|next.*|cursor|hasmore|pagination|pageinfo|recordcount|pagecount)$/i.test(k.replaceAll('_','')))) invalid()
    if(!buckets&&['BucketNum','BucketUtilizationNum','Bucket','Region'].some(key=>Object.hasOwn(row,key))) invalid()
    if(account!==undefined&&account!==acct) invalid()
    account=acct
    unique(records,id(row[buckets?'BucketUtilizationNum':'UtilizationNum']))
    const resourceId=buckets?'bucket/'+acct+'/'+id(row.BucketNum):'account'
    const start=dailyBoundary(row.StartTime),end=dailyBoundary(row.EndTime)
    if(Date.parse(end)-Date.parse(start)!==86_400_000||end<period.periodStart||start>period.periodEnd) invalid()
    unique(slices,resourceId+'/'+start)
    const providerUpdatedAt=instant(row.CreateTime)
    // The collection clock has millisecond precision. Preserve sub-millisecond ordering at its boundary.
    const fractionalTail=/\.\d{3}(\d{1,6})(?:Z|[+-]\d\d:\d\d)$/.exec(String(row.CreateTime))?.[1]
    if(providerUpdatedAt<end||providerUpdatedAt>cutoff||
      (providerUpdatedAt===cutoff&&fractionalTail&&/[1-9]/.test(fractionalTail))) invalid()
    if(start!==period.periodStart) continue
    const details={...period,providerUpdatedAt,resourceId,coverage:buckets?'resource' as const:'account' as const}
    const prefix=buckets?'daily_bucket_':'daily_'
    const before=points.length
    for(const [field,suffix] of buckets?wasabiMeters:accountMeters){
      if(row[field]!=null) points.push([prefix+suffix,decimal(row[field],true),details])
    }
    if(before===points.length) invalid()
  }
  return points
}
const common={
  auth:'wasabi-stats',window:'previous_utc_day_from_to_boundary_dates',history:'day',allowEmpty:true
} as const
export const wasabiAccountStats:Adapter={
  ...common,path:path+query,source:'wasabi-account-stats',
  refreshMetrics:accountMeters.map(([,suffix])=>'daily_'+suffix),
  decodeBillingAccountId:payload=>accountId(payload.Records),
  decode(payload,ctx){
    const {records,count,pages}=readEnvelope(payload,0)
    if(pages>1||count!==records.length) return invalid()
    return readRows(records,ctx,false)
  }
}
export const wasabiBucketStats:Adapter={
  ...common,path:path+'/bucket'+query,source:'wasabi-bucket-stats',pageParameter:'pageNum',optionalPermission:true,
  refreshMetrics:wasabiMeters.map(([,suffix])=>'daily_bucket_'+suffix),
  decodeBillingAccountId:payload=>accountId(payload.records),
  pagination:{maxRequests:maxBucketPages,async read(http) {
    const records:unknown[]=[]
    let bare:boolean|undefined,count=0,pages=0
    for(let page=0;page<maxBucketPages;page++){
      const payload=await http.get(page)
      if(bare!==undefined && bare!==Array.isArray(payload)) invalid()
      bare=Array.isArray(payload)
      if(Array.isArray(payload)){
        if(payload.length>pageSize) invalid()
        records.push(...payload)
        if(payload.length===0) return {records}
      } else {
        const result=readEnvelope(payload,page)
        if(page===0) {
          count=result.count
          pages=result.pages
          if(pages>maxBucketPages) invalid()
        }
        if(result.records.length!==Math.min(pageSize,count-records.length)) invalid()
        records.push(...result.records)
        if(page+1>=pages){
          if(records.length!==count) invalid()
          return {records}
        }
      }
    }
    return invalid()
  }},
  decode(payload,ctx){
    if(!Array.isArray(payload.records)) return invalid()
    return readRows(payload.records,ctx,true)
  }
}
