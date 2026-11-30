import { currency, decimal, instant, object, previousUtcDay, ProviderError } from '../../plugin-sdk/src/index.ts'
import { openaiUsageFields, anthropicUsageFields } from './priority-metrics.ts'
import { addValue, dimensionId } from './usage-quantities.ts'
import type { Adapter, RawMetric, ReadContext } from './collectors.ts'
import { sentryEventCategories, sentryOutcomes } from './platform-metrics.ts'

function singleRow(rows: unknown): Record<string,unknown> {
  if (!Array.isArray(rows) || rows.length !== 1) throw new ProviderError('invalid_response')
  return object(rows[0])
}
function openaiBucket(payload: Record<string,unknown>) {
  if (payload.object !== 'page' || payload.has_more !== false || payload.next_page !== null) throw new ProviderError('invalid_response')
  return singleRow(payload.data)
}

const openaiGroupFields = ['project_id','user_id','api_key_id','api_source','line_item','model','batch','service_tier',
  'context_level','vector_store_id','size','source']

export function openaiDailyMetrics(report: string, bucket: Record<string,unknown>,
  period: ReturnType<typeof previousUtcDay>): RawMetric[] {
  if (bucket.object !== 'bucket' || decimal(bucket.start_time,true) !== String(Date.parse(period.periodStart) / 1000) ||
    decimal(bucket.end_time,true) !== String(Date.parse(period.periodEnd) / 1000)) throw new ProviderError('invalid_response')
  if (Array.isArray(bucket.results) && !bucket.results.length) return []
  const result = singleRow(bucket.results)
  if (openaiGroupFields.some(field => result[field] != null)) throw new ProviderError('invalid_response')
  if (report === 'costs') {
    if (result.object !== 'organization.costs.result') throw new ProviderError('invalid_response')
    const amount = object(result.amount)
    return [['daily_cost',amount.value,{...period,currency:currency(amount.currency)}]]
  }
  if (result.object !== 'organization.usage.' + report + '.result') throw new ProviderError('invalid_response')
  return openaiUsageFields[report]!.flatMap(([field,key]): RawMetric[] => {
    if (result[field] == null) return []
    const value = decimal(result[field],true)
    return [[key,field === 'seconds' ? decimal(value + 'e3') : value,period]]
  })
}

function openai(payload: Record<string,unknown>, ctx: ReadContext): RawMetric[] {
  return openaiDailyMetrics('costs',openaiBucket(payload),previousUtcDay(ctx.asOf))
}

export function openaiUsagePath(report: string) {
  const path = ({web_searches:'web_search_calls',file_searches:'file_search_calls'} as Record<string,string>)[report] ?? report
  return '/v1/organization/usage/' + path
}

export function openaiUsage(report: string): Adapter {
  return {
    path:openaiUsagePath(report) + '?bucket_width=1d&limit=1',auth:'bearer',window:'previous_utc_day_unix',history:'day',
    decode:(payload,ctx) => openaiDailyMetrics(report,openaiBucket(payload),previousUtcDay(ctx.asOf))
  }
}
export function openaiSpendLimit(row: Record<string,unknown>): RawMetric[] {
  if (row.object !== 'organization.spend_limit' || row.interval !== 'month' || row.currency !== 'USD') throw new ProviderError('invalid_response')
  const status = object(row.enforcement).status
  if (status === 'inactive') return []
  if (status !== 'enforcing') throw new ProviderError('invalid_response')
  return [['monthly_spend_limit',decimal(decimal(row.threshold_amount,true) + 'e-2'),{currency:'USD'}]]
}
function anthropicRow(payload: Record<string,unknown>, ctx: ReadContext) {
  const window = previousUtcDay(ctx.asOf)
  if (payload.has_more !== false || payload.next_page !== null || !Array.isArray(payload.data) || payload.data.length > 1) {
    throw new ProviderError('invalid_response')
  }
  const updated = payload.data_refreshed_at === null ? null : instant(payload.data_refreshed_at)
  if (!payload.data.length) return
  if (updated === null) throw new ProviderError('invalid_response')
  const row = object(payload.data[0])
  if (instant(row.starting_at) !== window.periodStart || instant(row.ending_at) !== window.periodEnd) throw new ProviderError('invalid_response')
  if (updated < window.periodEnd) return
  return {row,details:{...window,providerUpdatedAt:updated}}
}
function anthropic(payload: Record<string,unknown>, ctx: ReadContext): RawMetric[] {
  const report = anthropicRow(payload,ctx)
  if (!report) return []
  const {row,details} = report
  const cost = object(row.cost)
  if (cost.currency !== 'USD') throw new ProviderError('invalid_response')
  // The endpoint returns decimal cents. Shift the decimal point exactly two places.
  const usd = decimal(decimal(cost.amount) + 'e-2')
  return [['daily_cost',usd,{...details,currency:'USD'}], ['daily_requests',cost.requests,details]]
}

export function anthropicUsage(payload: Record<string,unknown>, ctx: ReadContext): RawMetric[] {
  const report = anthropicRow(payload,ctx)
  if (!report) return []
  const {row,details} = report
  const usage = object(row.usage)
  const cache = usage.cache_creation == null ? {} : object(usage.cache_creation)
  const tools = usage.server_tool_use == null ? {} : object(usage.server_tool_use)
  const metrics: RawMetric[] = anthropicUsageFields.flatMap((field): RawMetric[] => {
    const source = field.startsWith('ephemeral_') ? cache : usage
    return source[field] == null ? [] : [['daily_' + field,source[field],details]]
  })
  if (tools.web_search_requests != null) metrics.push(['daily_web_search_requests',tools.web_search_requests,details])
  if (usage.requests != null) metrics.push(['daily_usage_requests',usage.requests,details])
  return metrics
}

function vercelDayBoundary(value: unknown, expected: string): boolean {
  // Midnight has no fractional seconds, including precision finer than Date's milliseconds.
  return typeof value === 'string' && !/\.\d*[1-9]/.test(value) && instant(value) === expected
}

function vercel(payload: Record<string,unknown>, ctx: ReadContext): RawMetric[] {
  if (!Array.isArray(payload.rows)) throw new ProviderError('invalid_response')
  const window = previousUtcDay(ctx.asOf)
  const totals = new Map<string,string>()
  const effective = new Map<string,string>()
  const missingEffective = new Set<string>()
  const consumed = new Map<string,string>()
  const priced = new Map<string,string>()
  for (const entry of payload.rows) {
    const row = object(entry)
    if (!vercelDayBoundary(row.ChargePeriodStart,window.periodStart) || !vercelDayBoundary(row.ChargePeriodEnd,window.periodEnd)) {
      throw new ProviderError('invalid_response')
    }
    if (row.BillingCurrency !== 'USD') throw new ProviderError('invalid_response')
    const unit = row.BillingCurrency
    addValue(totals,unit,row.BilledCost)
    if (row.EffectiveCost != null) addValue(effective,unit,row.EffectiveCost)
    else missingEffective.add(unit)
    for (const [field,quantityUnit,values] of [
      ['ConsumedQuantity','ConsumedUnit',consumed],['PricingQuantity','PricingUnit',priced]
    ] as const) {
      if ((row[field] == null) !== (row[quantityUnit] == null)) throw new ProviderError('invalid_response')
      if (row[field] != null) addValue(values,dimensionId(ctx.resourceId,row.SkuId,row[quantityUnit]),row[field])
    }
  }
  const billingAccountId = ctx.resourceId.startsWith('organization/') ? ctx.resourceId.slice('organization/'.length) : undefined
  const metrics: RawMetric[] = [...totals].map(([unit,total]) => ['daily_billed_cost',total,{
    ...window,currency:unit,costEvidence:{billedCost:total,billingAccountId,focusInputVersion:'1.3',
      ...(!missingEffective.has(unit) ? {effectiveCost:effective.get(unit)!} : {})}
  }])
  for (const [unit,total] of effective) if (!missingEffective.has(unit)) metrics.push(['daily_effective_cost',total,{...window,currency:unit}])
  for (const [id,values] of [['daily_consumed_quantity',consumed],['daily_pricing_quantity',priced]] as const) {
    for (const [resourceId,quantity] of values) metrics.push([id,quantity,{...window,resourceId,coverage:'resource'}])
  }
  return metrics
}

function sentry(
  payload: Record<string,unknown>, ctx: ReadContext, categories: readonly string[] = ['attachment'],
  field = 'sum(quantity)', suffix = 'events'
): RawMetric[] {
  const window = previousUtcDay(ctx.asOf)
  const intervals = payload.intervals
  if (instant(payload.start) !== window.periodStart || instant(payload.end) !== window.periodEnd ||
      !Array.isArray(intervals) || (intervals.length !== 1 && intervals.length !== 2) ||
      instant(intervals[0]) !== window.periodStart || (intervals.length === 2 && instant(intervals[1]) !== window.periodEnd) ||
      !Array.isArray(payload.groups)) throw new ProviderError('invalid_response')
  const values = new Map<string,unknown>()
  for (const entry of payload.groups) {
    const group = object(entry)
    const by = object(group.by)
    if (typeof by.category !== 'string' || !categories.includes(by.category) || typeof by.outcome !== 'string') {
      throw new ProviderError('invalid_response')
    }
    if (!sentryOutcomes.some(outcome => outcome === by.outcome)) continue
    const key = by.outcome + '_' + (by.category === 'attachment'
      ? field === 'sum(quantity)' ? 'attachment_bytes' : 'attachments'
      : by.category + '_' + suffix)
    const series = object(group.series)[field]
    if (values.has(key) || !Array.isArray(series) || series.length !== intervals.length) throw new ProviderError('invalid_response')
    // An inclusive end can return a midnight bucket for the next day.
    values.set(key,series[0])
  }
  return [...values].map(([id,value]) => [id,value,window])
}

function sentryReport(categories: readonly string[], field = 'sum(quantity)', suffix = 'events'): Adapter {
  return {
    auth:'bearer',
    path:'/api/0/organizations/{organization}/stats_v2/?project={projectId}&category=' + categories.join('&category=') +
      '&field=' + field + '&groupBy=category&groupBy=outcome&interval=1d',
    window:'previous_utc_day_start_end', history:'day',
    decode:(payload, ctx) => sentry(payload,ctx,categories,field,suffix)
  }
}

export const sentryExtraReports = [
  sentryReport(['attachment'],'sum(times_seen)'),
  sentryReport(sentryEventCategories),
  sentryReport(['profile_duration'],'sum(quantity)','ms'),
  sentryReport(['profile_duration_ui'],'sum(quantity)','ms')
]

const sendgridFields = [['emails_used','used'],['email_limit','total'],['emails_remaining','remain']] as const
function sendgrid(row: Record<string,unknown>): RawMetric[] {
  return sendgridFields.flatMap(([key,field]): RawMetric[] => row[field] === undefined ? [] : [[key,row[field]]])
}

export const additionalAdapters: [string,Adapter][] = [
  ['vercel',{auth:'bearer',path:'/v1/billing/charges?orgId={organizationId}',responseFormat:'jsonl',window:'previous_utc_day_from_to',history:'day',allowEmpty:true,decode:vercel}],
  ['sentry',sentryReport(['attachment'])],
  ['openai',{auth:'bearer',path:'/v1/organization/costs?bucket_width=1d&limit=1',window:'previous_utc_day_unix',history:'day',allowEmpty:true,decode:openai}],
  ['anthropic',{auth:'anthropic',path:'/v1/organizations/analytics/cost?limit=1', window:'previous_utc_day_iso',history:'day',allowEmpty:true,decode:anthropic}],
  ['twilio',{
    auth:'twilio',path:'/2010-04-01/Accounts/{accountSid}/Balance.json',
    decode(row) { return [['account_balance',row.balance,{currency:currency(row.currency)}]] }
  }],
  ['sendgrid',{auth:'bearer',path:'/v3/user/credits',decode:sendgrid}]
]
