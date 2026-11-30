import { currency, decimal, instant, JsonNumber, object, previousUtcMonth, ProviderError, utcCalendarMonth } from '../../plugin-sdk/src/index.ts'
import { multiplyDecimal } from '../../pricing/src/decimal.ts'
import type { RawMetric, ReadContext, SupplementalAdapter } from '../src/collectors.ts'
import { dimensionId, nonnegative } from '../src/usage-quantities.ts'

const summaryPath = '/1.3/account/billing/summary/{yearMonth}'
// The request schema allows years 2000–2099. It does not promise retention back to 2000.
export const upcloudHistoryFloor = '2000-01-01'

function isGroup(value: unknown): value is Record<string,unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) && !(value instanceof JsonNumber)
}

function usageCost(payload: Record<string,unknown>, ctx: ReadContext, current: boolean): RawMetric[] {
  if (Object.hasOwn(payload,'error')) throw new ProviderError('invalid_response')
  const amount = payload.total_amount == null ? undefined : decimal(payload.total_amount)
  const code = payload.currency == null ? undefined : currency(payload.currency)
  const period = current ? utcCalendarMonth(ctx.asOf) : previousUtcMonth(ctx.asOf)
  const quality = current ? 'estimated' : 'actual'
  const costDetails = {...period,currency:code,quality} as const
  const points: RawMetric[] = []
  if (code && amount !== undefined) {
    points.push([current ? 'current_month_usage_cost' : 'monthly_usage_cost',amount,costDetails])
  }

  const seen = new Set<string>()
  for (const [group, categories] of Object.entries(payload)) {
    if (!isGroup(categories)) continue
    for (const [serviceName, entry] of Object.entries(categories)) {
      if (!isGroup(entry) || entry.resources == null) continue
      if (!Array.isArray(entry.resources)) throw new ProviderError('invalid_response')
      for (const item of entry.resources) {
        const row = object(item)
        if (row.resource_id == null) continue
        const resourceId = dimensionId('resource',group,serviceName,row.resource_id)
        if (seen.has(resourceId)) throw new ProviderError('invalid_response')
        seen.add(resourceId)
        if (code && row.amount != null) {
          points.push(['monthly_resource_usage_cost',decimal(row.amount),{
            ...costDetails,resourceId,coverage:'resource',costEvidence:{serviceName}
          }])
        }
        if (row.hours != null) {
          points.push(['monthly_resource_usage_seconds',multiplyDecimal(nonnegative(row.hours),'3600'),{...period,resourceId}])
        }
      }
    }
  }
  return points
}

function networkUsage(payload: Record<string,unknown>, ctx: ReadContext): RawMetric[] {
  const row = object(object(payload.stats).current_network_usage)
  const providerUpdatedAt = instant(row.updated)
  if (providerUpdatedAt > ctx.asOf) throw new ProviderError('invalid_response')
  const details = {...utcCalendarMonth(providerUpdatedAt),providerUpdatedAt}
  const points: RawMetric[] = []
  if (row.total_sent_bytes != null) points.push(['current_month_network_usage_bytes',row.total_sent_bytes,details])
  if (row.accumulated_quota_bytes != null) points.push(['accumulated_network_quota_bytes',row.accumulated_quota_bytes,details])
  if (row.projected_monthly_quota_bytes != null) {
    points.push(['projected_monthly_network_quota_bytes',row.projected_monthly_quota_bytes,{...details,quality:'estimated'}])
  }
  if (row.hourly_quota_increase_bytes != null) {
    points.push(['network_quota_hourly_increase_bytes',row.hourly_quota_increase_bytes,{providerUpdatedAt}])
  }
  return points
}

export const upcloudCurrentSummary: SupplementalAdapter = {
  path:summaryPath,auth:'bearer',window:'current_utc_month_path',allowEmpty:true,
  source:'upcloud-current-month-summary',decode:(payload,ctx) => usageCost(payload,ctx,true)
}

const upcloudPreviousSummary: SupplementalAdapter = {
  path:summaryPath,auth:'bearer',window:'previous_utc_month_path',history:'month',allowEmpty:true,
  source:'upcloud-previous-month-summary',decode:(payload,ctx) => usageCost(payload,ctx,false)
}

export const upcloudNetworkUsage: SupplementalAdapter = {
  path:'/1.3/account/current_network_usage',auth:'bearer',source:'upcloud-current-network-usage',
  optionalPermission:true,allowEmpty:true,decode:networkUsage
}

export const upcloudReports = [upcloudPreviousSummary,upcloudNetworkUsage] as const
