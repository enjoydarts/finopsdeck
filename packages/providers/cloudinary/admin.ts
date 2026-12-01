import {cloudinaryAdminPath} from '../../plugin-sdk/src/cloudinary.ts'
import {decimal,instant,object,previousUtcDay,ProviderError,JsonNumber} from '../../plugin-sdk/src/index.ts'
import type {Adapter,RawMetric,ReadContext} from '../src/collectors.ts'
import {cloudinaryCountFields,cloudinaryMediaFields,cloudinaryUsageFields} from '../src/platform-metrics.ts'

export function civilDate(raw:unknown) {
  if(typeof raw!=='string' || !/^\d{4}-\d\d-\d\d$/.test(raw)) throw new ProviderError('invalid_response')
  return instant(raw+'T00:00:00Z').slice(0,10)
}
export function cloudinaryHistoryFloor(now:number) {
  const date=new Date(now)
  const day=date.getUTCDate()
  date.setUTCDate(1)
  date.setUTCMonth(date.getUTCMonth()-3)
  const last=new Date(Date.UTC(date.getUTCFullYear(),date.getUTCMonth()+1,0)).getUTCDate()
  date.setUTCDate(Math.min(day,last))
  return date.toISOString().slice(0,10)
}
const cloudinaryPercentFields = new Map([
  ['storage','storage_usage_percent'], ['bandwidth','bandwidth_usage_percent'],
  ['credits','credit_usage_percent'], ['transformations','transformation_usage_percent']
])
const transformationDimensions = new Set([
  'transformation','frame','image_to_video_frame','sd_video_second','hd_video_second','audio_second',
  'extra_avif_mp_encoding','av1_sd_video_second','av1_hd_video_second','extra_avif_frame','abr_vod_streaming_second',
  'three_d_transformation','video_content_aware_crop','fourk_video_second','eightk_video_second','av1_fourk_video_second'
])

function decodeUsage(payload:Record<string,unknown>,ctx:ReadContext,history:boolean):RawMetric[] {
  const row=object(payload.usage)
  if (row.error!=null || row.next_cursor!=null || row.has_more===true) throw new ProviderError('invalid_response')
  const metrics:RawMetric[]=[]
  const day=history ? previousUtcDay(ctx.asOf).periodStart.slice(0,10) : ctx.asOf.slice(0,10)
  if (history || row.date_requested!=null) {
    const requested=instant(row.date_requested)
    if (typeof row.date_requested!=='string' || row.date_requested.slice(0,10)!==day || requested.slice(0,10)!==day ||
        requested>ctx.asOf) throw new ProviderError('invalid_response')
  }
  const updated=row.last_updated==null ? undefined : civilDate(row.last_updated)
  if (updated && updated>day) throw new ProviderError('invalid_response')
  const details=row.date_requested!=null ? {reportedDate:day} : undefined
  for (const [field,usageId,limitId] of cloudinaryUsageFields) {
    if (row[field] == null) continue
    const usage = object(row[field])
    if (usage.usage != null) metrics.push([usageId,usage.usage,details])
    if (usage.limit != null) metrics.push([limitId,usage.limit,details])
    const percent = cloudinaryPercentFields.get(field)
    if (percent && usage.used_percent != null) metrics.push([percent,usage.used_percent,details])
    if (field === 'transformations' && usage.breakdown != null) {
      for (const [dimension,value] of Object.entries(object(usage.breakdown))) {
        if (!transformationDimensions.has(dimension) || value == null) continue
        metrics.push(['transformation_breakdown_usage',value,{
          ...details,resourceId:ctx.resourceId + '/transformation/' + dimension,coverage:'resource',
          unit:dimension.endsWith('_second') ? 'seconds' : 'count'
        }])
      }
    }
  }
  for (const [field,id] of cloudinaryCountFields) {
    if (row[field] != null) metrics.push([id,row[field],details])
  }
  if (row.media_limits != null) {
    const limits = object(row.media_limits)
    for (const [field,id] of cloudinaryMediaFields) {
      if (limits[field] != null) metrics.push([id,limits[field],details])
    }
  }
  if (!metrics.length || metrics.some(([,value])=>!(value instanceof JsonNumber))) throw new ProviderError('invalid_response')
  if (!history && payload.limit!=null && payload.remaining!=null && payload.reset!=null) {
    const limit=decimal(payload.limit,true),remaining=decimal(payload.remaining,true)
    const reset=new Date(String(payload.reset))
    if (reset.toUTCString()!==payload.reset || !Number.isFinite(reset.getTime()) || BigInt(remaining)>BigInt(limit)) throw new ProviderError('invalid_response')
    const resetAt=reset.toISOString()
    if (resetAt>ctx.asOf) metrics.push(['admin_hourly_request_limit',limit,{resetAt}],['admin_hourly_requests_remaining',remaining,{resetAt}])
  }
  return metrics
}


export const cloudinaryAdmin:Adapter={
  path:cloudinaryAdminPath,auth:'cloudinary',source:'admin_usage',resourceId:c=>'environment/'+c.cloudName,
  refreshMetrics:[...cloudinaryUsageFields.flatMap(([,used,limit])=>[used,limit]),...cloudinaryPercentFields.values(),
    ...cloudinaryCountFields.map(([,id])=>id),...cloudinaryMediaFields.map(([,id])=>id),'transformation_breakdown_usage',
    'admin_hourly_request_limit','admin_hourly_requests_remaining'],
  decode:(payload,ctx)=>decodeUsage(payload,ctx,false)
}
export const cloudinaryHistory:Adapter={
  ...cloudinaryAdmin,source:'admin_usage_history',history:'day',snapshot:false,window:'previous_utc_day_date',
  decode:(payload,ctx)=>decodeUsage(payload,ctx,true)
}
