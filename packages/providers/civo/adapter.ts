import {combineDecimals,decimal,instant,JsonNumber,object,previousUtcDay,ProviderError,utcCalendarMonth,
  type Manifest} from '../../plugin-sdk/src/index.ts'
import {civoChargesPath,civoDailyWindow,civoMonthWindow} from '../../plugin-sdk/src/civo.ts'
import {collectReports} from '../src/collection-reports.ts'
import type {Adapter,RawMetric,ReadContext} from '../src/collectors.ts'
import {civoQuotaCounters,civoQuotaFields,civoUsageFamilies,civoUsageMetrics} from './definition.ts'

const invalid=()=>new ProviderError('invalid_response')
function row(value:unknown) {
  const fields=object(value)
  for (const [name,flag] of Object.entries(fields)) {
    const key=name.replaceAll('_','').toLowerCase()
    if (/^(?:errors?|message|(?:is)?(?:partial|incomplete|truncated)|next.*|hasmore|hasnextpage|pagination|cursor|continuation.*|links?|meta)$/.test(key) ||
        /^(?:is)?(?:success|complete)$/.test(key) && flag!==true) throw invalid()
  }
  return fields
}
function amount(value:unknown) {
  if (!(value instanceof JsonNumber)) throw invalid()
  const normalized=decimal(value,true)
  if (normalized.startsWith('-')) throw invalid()
  return normalized
}
function code(value:unknown,pattern=/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/) {
  if (typeof value!=='string' || !pattern.test(value)) throw invalid()
  return value
}
const regionCode=(value:unknown)=>code(value,/^[A-Za-z0-9][A-Za-z0-9-]{0,31}$/)
function flag(value:unknown) {
  if (typeof value!=='boolean') throw invalid()
  return value?'1':'0'
}
function arrayAdapter(path:string,source:string,decode:(value:unknown,ctx:ReadContext)=>RawMetric[]):Adapter {
  return {path,source,auth:'bearer',decode(){throw invalid()},decodeResponse:decode,allowEmpty:true}
}
const quotaKeys=[...civoQuotaFields.flatMap(([,key])=>[key+'_used',key+'_limit']),...civoQuotaCounters.map(([key])=>key)]
export const civoQuota:Adapter={
  path:'/v2/quota',source:'civo-account-quota',auth:'bearer',refreshMetrics:quotaKeys,
  decode(payload) {
    const quota=row(payload)
    const points=civoQuotaFields.flatMap(([field,key]):RawMetric[]=>[
      ...(quota[field+'_usage']==null?[]:[[key+'_used',amount(quota[field+'_usage'])] as const]),
      ...(quota[field+'_limit']==null?[]:[[key+'_limit',amount(quota[field+'_limit'])] as const])
    ])
    for(const [key] of civoQuotaCounters)if(quota[key]!=null)points.push([key,amount(quota[key])])
    if (!points.length) throw invalid()
    return points
  }
}

const regions:Adapter={...arrayAdapter('/v2/regions','civo-regions',payload=>{
  if(!Array.isArray(payload))throw invalid()
  const seen=new Set<string>()
  const points:RawMetric[]=[['visible_region_count',String(payload.length)]]
  for(const raw of payload){
    const r=row(raw),id=regionCode(r.code),scope={resourceId:'region/'+id,coverage:'resource' as const}
    if(seen.has(id))throw invalid()
    seen.add(id)
    if(r.default!=null)points.push(['region_is_default',flag(r.default),scope])
    if(r.out_of_capacity!=null)points.push(['region_out_of_capacity',flag(r.out_of_capacity),scope])
  }
  return points
}),refreshMetrics:['visible_region_count','region_is_default','region_out_of_capacity']}

const sizes:Adapter={...arrayAdapter('/v2/sizes','civo-sizes',payload=>{
  if(!Array.isArray(payload))throw invalid()
  const seen=new Set<string>()
  return payload.flatMap((raw):RawMetric[]=>{
    const r=row(raw),id=code(r.name),scope={resourceId:'size/'+id,coverage:'resource' as const}
    if(seen.has(id))throw invalid()
    seen.add(id)
    return [['size_cores',amount(r.cpu_cores),scope],['size_memory_mb',amount(r.ram_mb),scope],
      ['size_disk_gb',amount(r.disk_gb),scope],['size_selectable',flag(r.selectable),scope]]
  })
}),refreshMetrics:['size_cores','size_memory_mb','size_disk_gb','size_selectable']}

type Segment={start:string;end:string;hours:string;size?:string;resourceId:string;identity:string;instance:boolean}
function preciseTime(value:unknown) {
  if(typeof value!=='string'||/\.\d{3}\d*[1-9]\d*(?:Z|[+-]\d\d:\d\d)$/.test(value))throw invalid()
  return instant(value)
}
function orderedSegments(segments:Segment[]) {
  segments.sort((a,b)=>a.start.localeCompare(b.start)||a.end.localeCompare(b.end))
  for(let index=1;index<segments.length;index++){
    const a=segments[index-1]!,b=segments[index]!
    if(b.start<a.end||b.start===a.start&&b.end===a.end)throw invalid()
  }
  return segments
}
function usageReport(family:typeof civoUsageFamilies[number],payload:unknown,ctx:ReadContext):RawMetric[] {
  if (!Array.isArray(payload)) throw invalid()
  const period=family==='daily'?previousUtcDay(ctx.asOf):{periodStart:utcCalendarMonth(ctx.asOf).periodStart,periodEnd:ctx.asOf}
  const segments:Segment[]=[],resources=new Set<string>()
  for(const raw of payload){
    const r=row(raw),region=regionCode(r.region),id=code(r.product_id),sku=code(r.code)
    const identity=JSON.stringify([region,id])
    resources.add(identity)
    const resourceId='region/'+region+'/charge/'+sku+'/'+id
    const start=preciseTime(r.from),end=preciseTime(r.to),hours=amount(r.num_hours)
    if(start<period.periodStart||end>period.periodEnd||start>end||start===end&&hours!=='0')throw invalid()
    const size=sku==='volume'&&r.size_gb!=null?amount(r.size_gb):undefined
    segments.push({start,end,hours,size,resourceId,identity,instance:sku.startsWith('instance-')})
  }
  const points:RawMetric[]=[[family+'_metered_resource_count',String(resources.size),period]]
  // A machine can have successive sizes, while simultaneous instance sizes for one ID conflict.
  for(const group of Map.groupBy(segments.filter(segment=>segment.instance),segment=>segment.identity).values())orderedSegments(group)
  for(const [resourceId,group] of Map.groupBy(segments,segment=>segment.resourceId)){
    let hours='0',maxSize:string|undefined
    for(const segment of orderedSegments(group)){
      hours=combineDecimals(hours,segment.hours,'add')
      if(segment.size!==undefined&&(maxSize===undefined||!combineDecimals(segment.size,maxSize,'subtract').startsWith('-')))maxSize=segment.size
    }
    const details={...period,resourceId,coverage:'resource' as const}
    points.push([family+'_reported_usage_hours',hours,details])
    if (maxSize!==undefined) points.push([family+'_peak_volume_size_gb',maxSize,details])
  }
  return points
}
const usageAdapters=civoUsageFamilies.map((family):Adapter=>({
  ...arrayAdapter(civoChargesPath,'civo-'+family.replaceAll('_','-')+'-charges',(value,ctx)=>usageReport(family,value,ctx)),
  window:family==='daily'?civoDailyWindow:civoMonthWindow,
  ...(family==='daily'?{history:'day' as const}:{}),refreshMetrics:civoUsageMetrics.map(key=>family+'_'+key)
}))
export const civoReports=Object.freeze([regions,sizes,...usageAdapters])
export function collectCivoSnapshot(manifest:Manifest,credentials:Record<string,string>,asOf:string,fetcher:typeof fetch,receivedAt?:()=>string){
  const requested=[civoQuota,...civoReports].filter(adapter=>adapter.window!==civoMonthWindow||utcCalendarMonth(asOf).periodStart<asOf)
  return collectReports(manifest,credentials,requested.map(adapter=>({
    adapter,asOf,resourceId:'account',receivedAt:adapter.window?undefined:receivedAt
  })),fetcher)
}
