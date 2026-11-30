import { combineDecimals, decimal, instant, object, previousUtcDay, ProviderError } from '../../../plugin-sdk/src/index.ts'
import type { Adapter, RawMetric, SupplementalAdapter } from '../../src/collectors.ts'
import { dimensionId } from '../../src/usage-quantities.ts'
import { apifyMeters } from './definitions.ts'

type Row = Record<string,unknown>
type Detail = RawMetric[2]
const usd = {currency:'USD'}
function bad():never { throw new ProviderError('invalid_response') }
function fields(row:Row,mapping:readonly (readonly [string,string])[],details?:Detail):RawMetric[] {
  return mapping.flatMap(([field,id]):RawMetric[] => row[field] == null ? [] : [[id,row[field],details]])
}
function dated(start:unknown,end:unknown) {
  const periodStart = instant(start)
  const periodEnd = instant(end)
  if (periodEnd <= periodStart) bad()
  return {periodStart,periodEnd}
}

const apify:Adapter = {auth:'bearer',path:'/v2/users/me/limits',decode(row) {
  const data = object(row.data)
  const cycle = object(data.monthlyUsageCycle)
  const cycleDates = dated(cycle.startAt,cycle.endAt)
  const current = object(data.current)
  const limits = object(data.limits)
  const result: RawMetric[] = []
  for (const [field,limit,id,unit] of apifyMeters) {
    const details = {...(field.startsWith('monthly') ? cycleDates : {}),...(unit === 'money' ? usd : {})}
    if (current[field] != null) result.push([id === 'monthly_usage' ? 'monthly_usage_cost' : id + '_used',current[field],details])
    if (limits[limit] != null) result.push([id + '_limit',limits[limit],details])
  }
  if (!result.length) bad()
  return result
}}
const apifyHistory:SupplementalAdapter = {auth:'bearer',path:'/v2/users/me/usage/monthly',window:'previous_utc_day_date',history:'day',decode(row,ctx) {
  const data = object(row.data)
  const window = previousUtcDay(ctx.asOf)
  const cycle = object(data.usageCycle)
  const billing = dated(cycle.startAt,cycle.endAt)
  if (window.periodStart < billing.periodStart || window.periodStart > billing.periodEnd || !Array.isArray(data.dailyServiceUsages)) bad()
  const days = data.dailyServiceUsages.map(object).filter(day => instant(day.date) === window.periodStart)
  if (!days.length) return []
  if (days.length !== 1) bad()
  const day = days[0]!
  const result:RawMetric[] = [['daily_usage_cost',day.totalUsageCreditsUsd,{...usd,...window}]]
  for (const [name,record] of Object.entries(object(day.serviceUsage))) {
    const service = object(record)
    if (service.amountAfterVolumeDiscountUsd != null) result.push(['daily_service_cost',service.amountAfterVolumeDiscountUsd,
      {...usd,...window,coverage:'resource',resourceId:dimensionId('service',name)}])
  }
  return result
}}

const serpapi:Adapter = {auth:'account-query-key',path:'/account.json',decode(row) {
  const result = fields(row,[['searches_per_month','monthly_search_limit'],['plan_searches_left','plan_searches_left'],
    ['extra_credits','extra_credits'],['total_searches_left','searches_left'],['this_month_usage','monthly_searches'],
    ['this_hour_searches','hourly_searches'],['last_hour_searches','last_hour_searches'],['account_rate_limit_per_hour','hourly_limit']])
  if (row.plan_monthly_price != null) result.push(['plan_price',row.plan_monthly_price,usd])
  return result
}}
const searchapi:Adapter = {auth:'bearer',path:'/api/v1/me',decode(row) {
  const account = object(row.account)
  const subscription = row.subscription == null ? null : object(row.subscription)
  const dates = subscription?.period_start != null && subscription.period_end != null
    ? dated(subscription.period_start,subscription.period_end) : undefined
  return [...fields(account,[['current_month_usage','monthly_searches'],['monthly_allowance','monthly_search_limit'],
    ['remaining_credits','remaining_credits'],['remaining_searches','searches_left']],dates),
    ...fields(object(row.api_usage),[['searches_this_hour','hourly_searches'],['hourly_rate_limit','hourly_limit']])]
}}
const scrapingbee:Adapter = {auth:'bearer',path:'/api/v1/usage',decode(row) {
  return fields(row,[['max_api_credit','credit_limit'],['used_api_credit','credits_used'],
    ['max_concurrency','concurrency_limit'],['current_concurrency','concurrent_requests']])
}}
const scrapingant:Adapter = {auth:'account-query-key',path:'/v2/usage',decode(row) {
  return [['remaining_credits',row.remained_credits],['credit_limit',row.plan_total_credits]]
}}
const scraperapi:Adapter = {auth:'account-query-key',path:'/account',decode(row) {
  return fields(row,[['requestCount','request_count'],['failedRequestCount','failed_requests'],['concurrentRequests','concurrent_requests']])
}}

function one(value:unknown):Row {
  if (!Array.isArray(value) || value.length !== 1) bad()
  return object(value[0])
}
const dataforseo:Adapter = {auth:'basic',path:'/v3/appendix/user_data',decode(row) {
  if (decimal(row.status_code,true) !== '20000') bad()
  const task = one(row.tasks)
  if (decimal(task.status_code,true) !== '20000') bad()
  const data = one(task.result)
  const money = object(data.money)
  const result:RawMetric[] = [['balance',money.balance,usd],['total_deposits',money.total,usd]]
  for (const period of ['day','minute'] as const) {
    const prefix = period === 'day' ? 'daily' : 'minute'
    for (const [section,id,details] of [[money,'spend',usd],[data.rates,'requests',{}]] as const) {
      if (section == null) continue
      const meter = object(section)
      for (const group of ['statistics','limits'] as const) {
        if (meter[group] == null) continue
        const values = object(meter[group])
        if (values[period] == null) continue
        const bucket = object(values[period])
        if (bucket.total == null) continue
        const key = group === 'limits' ? prefix + (id === 'spend' ? '_spend_limit' : '_request_limit') : prefix + '_' + id
        // The date is in the user's profile timezone. The API supplies no UTC boundaries for this bucket.
        const day = group === 'statistics' && period === 'day' ? bucket.value : null
        if (day != null && (typeof day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(day) || instant(day + 'T00:00:00Z').slice(0,10) !== day)) bad()
        result.push([key,bucket.total,{...details,...(typeof day === 'string' ? {reportedDate:day} : {})}])
      }
    }
  }
  return result
}}
const serpex:Adapter = {auth:'bearer',path:'/api/usage?days=7',decode(row) {
  if (decimal(row.effective_days,true) !== '7') bad()
  return [...fields(object(row.credits),[['balance','remaining_credits'],['totalUsed','credits_used']]),
    ...fields(object(row.statistics),[['totalRequests','requests_7d'],['successfulRequests','successful_7d'],
      ['failedRequests','failed_7d'],['noResultsRequests','no_results_7d']])]
}}
const brightdata:Adapter = {auth:'bearer',path:'/customer/balance',decode(row) {
  const result:RawMetric[] = [['balance',row.balance,usd]]
  return [...result,...fields(row,[['credit','credit'],['prepayment','prepayment'],['pending_costs','pending_costs']],usd)]
}}
const brightFree:SupplementalAdapter = {auth:'bearer',path:'/trials/free_tier',decode(row) {
  if (typeof row.is_enabled !== 'boolean') bad()
  if (!row.is_enabled) return []
  return [['free_credit_limit',row.included_credits],['free_credits_used',row.used_credits],['free_credits_left',row.left_credits]]
}}
const brightHistory:SupplementalAdapter = {auth:'bearer',path:'/costs/export/json',history:'day',json(asOf) {
  const window = previousUtcDay(asOf)
  return {dimension:'products',filters:{},from:window.periodStart.slice(0,10),to:window.periodEnd.slice(0,10)}
},decode(row,ctx) {
  const window = previousUtcDay(ctx.asOf)
  const date = window.periodStart.slice(0,10)
  if (Object.keys(row).some(key => key !== date)) bad()
  if (!Object.hasOwn(row,date)) return []
  const result:RawMetric[] = []
  let sum = '0'
  for (const [name,amount] of Object.entries(object(row[date]))) {
    const value = decimal(amount)
    sum = combineDecimals(sum,value,'add')
    result.push(['daily_product_cost',value,{...usd,...window,resourceId:dimensionId('product',name),coverage:'resource',costEvidence:{billedCost:value}}])
  }
  if (result.length) result.unshift(['daily_cost',sum,{...usd,...window,costEvidence:{billedCost:sum}}])
  return result
}}

export const nextSearchAdapters:readonly (readonly [string,Adapter])[] = [
  ['apify',apify],['serpapi',serpapi],['searchapi',searchapi],['scrapingbee',scrapingbee],['scrapingant',scrapingant],
  ['scraperapi',scraperapi],['dataforseo',dataforseo],['serpex',serpex],['brightdata',brightdata]
]
export const nextSearchSupplementalAdapters:readonly (readonly [string,readonly SupplementalAdapter[]])[] = [
  ['apify',[apifyHistory]],['brightdata',[brightFree,brightHistory]]
]
