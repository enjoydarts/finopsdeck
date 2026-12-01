import { combineDecimals, decimal, instant, object, previousUtcDay, ProviderError, type Unit } from '../../plugin-sdk/src/index.ts'
import type { Adapter, RawMetric, ReadContext } from '../src/collectors.ts'
import { dimensionId, nonnegative } from '../src/usage-quantities.ts'

export const apifyUsageDocs = 'https://docs.apify.com/api/v2/users-me-usage-monthly-get'
export const apifyLimitsDocs = 'https://docs.apify.com/api/v2/users-me-limits-get'
export const apifyPlanDocs = 'https://docs.apify.com/api/v2/users-me-get'
export const apifyMeters = [
  ['monthlyUsageUsd','maxMonthlyUsageUsd','monthly_usage','money'],
  ['monthlyActorComputeUnits','maxMonthlyActorComputeUnits','compute_units','compute_units'],
  ['monthlyExternalDataTransferGbytes','maxMonthlyExternalDataTransferGbytes','external_gb','gigabytes'],
  ['monthlyProxySerps','maxMonthlyProxySerps','proxy_serps','requests'],
  ['monthlyResidentialProxyGbytes','maxMonthlyResidentialProxyGbytes','residential_proxy_gb','gigabytes'],
  ['monthlyUnblockerUnits','maxMonthlyUnblockerUnits','unblocker_units','units'],
  ['actorMemoryGbytes','maxActorMemoryGbytes','actor_memory_gb','gigabytes'],
  ['actorCount','maxActorCount','actors','count'],['actorTaskCount','maxActorTaskCount','tasks','count'],
  ['activeActorJobCount','maxConcurrentActorJobs','concurrent_jobs','count'],
  ['teamAccountSeatCount','maxTeamAccountSeatCount','team_seats','count'],['scheduleCount','maxScheduleCount','schedules','count']
] as const
export function apifyUsedKey(id:string) { return id === 'monthly_usage' ? 'monthly_usage_cost' : id+'_used' }
export const apifyDetailFields = [
  ['quantity','service_quantity','units'],['baseAmountUsd','service_base_cost','money'],
  ['baseUnitPriceUsd','service_unit_price','money_per_unit'],['amountAfterVolumeDiscountUsd','service_cost','money']
] as const
export const apifyTierFields = [
  ['quantityAbove','tier_threshold','units'],['discountPercent','tier_discount','percent'],['tierQuantity','tier_quantity','units'],
  ['unitPriceUsd','tier_unit_price','money_per_unit'],['priceUsd','tier_price','money']
] as const
export const apifyPlanFields = [
  ['monthlyBasePriceUsd','plan_base_price','money'],['monthlyUsageCreditsUsd','plan_included_usage','money'],
  ['usageDiscountPercent','plan_usage_discount','percent']
] as const
const usageFields = [...apifyDetailFields,...apifyTierFields]
const usd = {currency:'USD'}
type Period = {periodStart:string;periodEnd:string}
type Detail = NonNullable<RawMetric[2]>

function cycleWindow(value:unknown):Period {
  const cycle = object(value)
  const periodStart = instant(cycle.startAt)
  const end = instant(cycle.endAt)
  // Apify documents UTC dates through the final millisecond of the final day.
  const periodEnd = end.endsWith('T23:59:59.999Z') ? new Date(Date.parse(end)+1).toISOString() : end
  if (!periodStart.endsWith('T00:00:00.000Z') || !periodEnd.endsWith('T00:00:00.000Z') || periodStart >= periodEnd) {
    throw new ProviderError('invalid_response')
  }
  return {periodStart,periodEnd}
}
function percent(value:unknown) {
  const amount = nonnegative(value)
  if (combineDecimals('100',amount,'subtract').startsWith('-')) throw new ProviderError('invalid_response')
  return amount
}

export const apifyLimits:Adapter = {
  auth:'bearer',path:'/v2/users/me/limits',source:'apify-account-limits',allowEmpty:true,
  refreshMetrics:[...apifyMeters.flatMap(([,,id])=>[apifyUsedKey(id),id+'_limit']),'retention_days'],
  decode(payload,ctx) {
    const data = object(payload.data)
    const period = cycleWindow(data.monthlyUsageCycle)
    if (ctx.asOf < period.periodStart || ctx.asOf >= period.periodEnd) throw new ProviderError('invalid_response')
    const current = object(data.current)
    const limits = object(data.limits)
    const result:RawMetric[] = []
    for (const [field,limit,id,unit] of apifyMeters) {
      const detail = {...(field.startsWith('monthly') ? period : {}),...(unit === 'money' ? usd : {})}
      if (current[field] != null) result.push([apifyUsedKey(id),nonnegative(current[field]),detail])
      if (limits[limit] != null) result.push([id+'_limit',nonnegative(limits[limit]),detail])
    }
    if (limits.dataRetentionDays != null) result.push(['retention_days',decimal(limits.dataRetentionDays,true)])
    return result
  }
}
export const apifyPlan:Adapter = {
  auth:'bearer',path:'/v2/users/me',source:'apify-account-plan',optionalPermission:true,allowEmpty:true,
  refreshMetrics:apifyPlanFields.map(([,suffix])=>suffix),
  decode(payload) {
    const data = object(payload.data)
    if (typeof data.id !== 'string' || !data.id.trim()) throw new ProviderError('invalid_response')
    if (data.plan == null) return []
    const plan = object(data.plan)
    if (plan.isEnabled == null || plan.isEnabled === false) return []
    if (plan.isEnabled !== true) throw new ProviderError('invalid_response')
    return apifyPlanFields.flatMap(([field,suffix,unit]):RawMetric[] => plan[field] == null ? [] :
      [[suffix,unit === 'percent' ? percent(plan[field]) : nonnegative(plan[field]),unit === 'money' ? usd : {}]])
  }
}

// UsageItem is an open map; retain the provider's service type for all quantities.
const serviceUnits = new Map<string,Unit>([
  ['ACTOR_COMPUTE_UNITS','compute_units'],['DATA_TRANSFER_EXTERNAL_GBYTES','gigabytes'],
  ['DATA_TRANSFER_INTERNAL_GBYTES','gigabytes'],['PROXY_RESIDENTIAL_TRANSFER_GBYTES','gigabytes'],
  ['PROXY_SERPS','requests'],...['DATASET_READS','DATASET_WRITES','KEY_VALUE_STORE_READS','KEY_VALUE_STORE_WRITES',
    'KEY_VALUE_STORE_LISTS','REQUEST_QUEUE_READS','REQUEST_QUEUE_WRITES'].map(name=>[name,'count'] as const)
])

function serviceRows(payload:unknown, cadence:'daily'|'cycle', period:Period):RawMetric[] {
  const result:RawMetric[] = []
  for (const [serviceName,value] of Object.entries(object(payload))) {
    if (!serviceName.isWellFormed()) throw new ProviderError('invalid_response')
    const usage = object(value)
    const details = {...period,resourceId:dimensionId('service',serviceName),coverage:'resource' as const}
    const nativeUnit = serviceUnits.get(serviceName) ?? 'units'
    function emit(row:Record<string,unknown>, fields:typeof apifyDetailFields|typeof apifyTierFields, detail:Detail) {
      for (const [field,key,unit] of fields) {
        if (row[field] == null) continue
        const money = unit === 'money' || unit === 'money_per_unit'
        const amount = unit === 'percent' ? percent(row[field]) : money ? decimal(row[field]) : nonnegative(row[field])
        result.push([cadence+'_'+key,amount,{...detail,...(money ? usd : {}),unit:unit === 'units' ? nativeUnit : unit}])
      }
    }
    emit(usage,apifyDetailFields,details)
    if (usage.priceTiers == null) continue
    if (!Array.isArray(usage.priceTiers)) throw new ProviderError('invalid_response')
    const thresholds = new Set<string>()
    for (const value of usage.priceTiers) {
      const tier = object(value)
      const threshold = nonnegative(tier.quantityAbove)
      if (thresholds.has(threshold)) throw new ProviderError('invalid_response')
      thresholds.add(threshold)
      emit(tier,apifyTierFields,{...details,resourceId:dimensionId('service',serviceName,'tier',threshold)})
    }
  }
  return result
}

function usage(payload:Record<string,unknown>,ctx:ReadContext, includeCycle:boolean):RawMetric[] {
  const data = object(payload.data)
  const day = previousUtcDay(ctx.asOf)
  const cycle = cycleWindow(data.usageCycle)
  if (day.periodStart < cycle.periodStart || day.periodEnd > cycle.periodEnd || !Array.isArray(data.dailyServiceUsages)) {
    throw new ProviderError('invalid_response')
  }
  const result:RawMetric[] = []
  const dates = new Set<string>()
  for (const value of data.dailyServiceUsages) {
    const row = object(value)
    const date = instant(row.date)
    if (!date.endsWith('T00:00:00.000Z') || date < cycle.periodStart || date >= cycle.periodEnd || dates.has(date)) {
      throw new ProviderError('invalid_response')
    }
    dates.add(date)
    if (date !== day.periodStart) continue
    if (row.totalUsageCreditsUsd != null) result.push(['daily_usage_cost',decimal(row.totalUsageCreditsUsd),{...day,...usd}])
    result.push(...serviceRows(row.serviceUsage,'daily',day))
  }
  if (includeCycle) {
    const details = {...cycle,...usd}
    if (data.totalUsageCreditsUsdBeforeVolumeDiscount != null) result.push(['cycle_usage_before_discount',decimal(data.totalUsageCreditsUsdBeforeVolumeDiscount),details])
    if (data.totalUsageCreditsUsdAfterVolumeDiscount != null) result.push(['cycle_usage_after_discount',decimal(data.totalUsageCreditsUsdAfterVolumeDiscount),details])
    if (data.monthlyServiceUsage != null) result.push(...serviceRows(data.monthlyServiceUsage,'cycle',cycle))
  }
  return result
}
const usageEndpoint = {auth:'bearer',path:'/v2/users/me/usage/monthly',window:'previous_utc_day_date',
  source:'apify-monthly-usage',allowEmpty:true} as const
export const apifyUsage:Adapter = {
  ...usageEndpoint,refreshMetrics:['daily_usage_cost','cycle_usage_before_discount','cycle_usage_after_discount',
    ...['daily','cycle'].flatMap(cadence=>usageFields.map(([,key])=>cadence+'_'+key))],
  decode:(payload,ctx)=>usage(payload,ctx,true)
}
export const apifyHistory:Adapter = {...usageEndpoint,snapshot:false,history:'day',decode:(payload,ctx)=>usage(payload,ctx,false)}
