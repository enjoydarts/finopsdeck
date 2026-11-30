import { combineDecimals, decimal, instant, object, previousEstDay, previousUtcDay, ProviderError } from '../../plugin-sdk/src/index.ts'
import type { Adapter, RawMetric, ReadContext } from './collectors.ts'
import { cloudinaryCountFields, cloudinaryMediaFields, cloudinaryUsageFields } from './platform-metrics.ts'

function mailersend(row: Record<string,unknown>, ctx: ReadContext): RawMetric[] {
  const quota = decimal(row.quota, true)
  const remaining = decimal(row.remaining, true)
  const used = combineDecimals(quota, remaining, 'subtract')
  const resetAt = instant(row.reset)
  const nextMidnight = new Date(Date.parse(ctx.asOf.slice(0,10) + 'T00:00:00Z') + 86_400_000).toISOString()
  if (used.startsWith('-') || resetAt !== nextMidnight) throw new ProviderError('invalid_response')
  return [['daily_requests_used', used, {resetAt}], ['daily_request_limit', quota, {resetAt}]]
}

function moonshot(row: Record<string,unknown>): RawMetric[] {
  if (row.status !== true || decimal(row.code,true) !== '0') throw new ProviderError('invalid_response')
  const data = object(row.data)
  return [['available_balance', data.available_balance, {currency:'USD'}]]
}

function turso(row: Record<string,unknown>, ctx: ReadContext): RawMetric[] {
  const total = object(object(row.database).total)
  const period = previousUtcDay(ctx.asOf)
  return [
    ['daily_rows_read', total.rows_read, period],
    ['daily_rows_written', total.rows_written, period],
    ['daily_bytes_synced', total.bytes_synced, period],
    ...(total.storage_bytes == null ? [] : [['daily_storage_bytes',total.storage_bytes,period]] as const)
  ]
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

function cloudinary(row: Record<string,unknown>, ctx: ReadContext): RawMetric[] {
  const metrics: RawMetric[] = []
  const updated = row.last_updated
  const date = typeof updated === 'string' && /^\d{4}-\d\d-\d\d$/.test(updated)
    ? instant(updated + 'T00:00:00Z').slice(0,10) : undefined
  const details = date ? {reportedDate:date} : undefined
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
  return metrics
}

export const cloudinaryHistory: Adapter = {
  path:'/v1_1/{cloudName}/usage', auth:'cloudinary', history:'day', snapshot:false,
  resourceId:credentials => 'environment/' + credentials.cloudName,
  window:'previous_utc_day_date',
  decode(row, ctx) {
    const period = previousUtcDay(ctx.asOf)
    if (instant(row.date_requested).slice(0,10) !== period.periodStart.slice(0,10)) throw new ProviderError('invalid_response')
    return cloudinary(row,ctx).map(([id,value,details]) => [id,value,{...details,...period}])
  }
}

function postmark(row: Record<string,unknown>, ctx: ReadContext): RawMetric[] {
  const {date, periodStart, periodEnd} = previousEstDay(ctx.asOf)
  const sent = decimal(row.Sent,true)
  if (!Array.isArray(row.Days) || row.Days.length > 1) throw new ProviderError('invalid_response')
  if (row.Days.length === 0) {
    if (sent !== '0') throw new ProviderError('invalid_response')
  } else {
    const day = object(row.Days[0])
    if (day.Date !== date || decimal(day.Sent,true) !== sent) throw new ProviderError('invalid_response')
  }
  return [['daily_emails_sent',sent,{periodStart,periodEnd}]]
}

export const usageExpansionAdapters: readonly (readonly [string, Adapter])[] = [
  ['mailersend', {path:'/v1/api-quota', auth:'bearer', decode:mailersend}],
  ['moonshot', {path:'/v1/users/me/balance', auth:'bearer', decode:moonshot}],
  ['turso', {
    path:'/v1/organizations/{organization}/databases/{databaseId}/usage', auth:'bearer',
    window:'previous_utc_day_from_to', history:'day', decode:turso,
    resourceId:credentials => 'database/' + credentials.organization + '/' + credentials.databaseId
  }],
  ['cloudinary', {
    path:'/v1_1/{cloudName}/usage', auth:'cloudinary', decode:cloudinary,
    resourceId:credentials => 'environment/' + credentials.cloudName
  }],
  ['postmark', {
    path:'/stats/outbound/sends', auth:'postmark', window:'previous_est_day_dates', history:'day', decode:postmark,
    resourceId:() => 'server'
  }]
]
