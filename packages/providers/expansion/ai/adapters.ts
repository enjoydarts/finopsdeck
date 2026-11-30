import { decimal, instant, object, previousUtcDay, previousUtcMonth, ProviderError } from '../../../plugin-sdk/src/index.ts'
import type { Adapter, RawMetric, SupplementalAdapter } from '../../src/collectors.ts'
import { nanoQuotas, novitaBillFields, tavilyOperations } from './definitions.ts'

const usd = {currency:'USD'} as const
function invalid(): never { throw new ProviderError('invalid_response') }

const aimlapi: Adapter = {auth:'bearer',path:'/v1/billing/balance',decode(row) {
  const stamp = {providerUpdatedAt:instant(row.lastUpdated)}
  return [['balance_credits',row.balance,stamp],['low_balance_threshold',row.lowBalanceThreshold,stamp]]
}}

const venice: Adapter = {auth:'bearer',path:'/api/v1/billing/balance',decode(row) {
  const b = object(row.balances)
  const metrics: RawMetric[] = [['usd_balance',b.usd,usd],['diem_balance',b.diem],['diem_allocation',row.diemEpochAllocation]]
  if (b.bundledCredits != null) metrics.push(['bundled_credits',b.bundledCredits])
  if (b.earnedCredits != null) metrics.push(['earned_credits',b.earnedCredits])
  return metrics
}}
const veniceHistory: SupplementalAdapter = {auth:'bearer',path:'/api/v1/billing/usage-analytics',history:'day',
  window:'previous_utc_day_brevo',decode(row,ctx) {
    const window = previousUtcDay(ctx.asOf)
    const date = window.periodStart.slice(0,10)
    if (!Array.isArray(row.byDate) || row.byDate.length > 1) invalid()
    if (!row.byDate.length) return []
    const day = object(row.byDate[0])
    if (day.date !== date && instant(day.date) !== window.periodStart) invalid()
    const metrics: RawMetric[] = []
    if (day.USD != null) metrics.push(['daily_usd_cost',day.USD,{...window,...usd}])
    if (day.DIEM != null) metrics.push(['daily_diem_used',day.DIEM,window])
    if (!metrics.length) invalid()
    return metrics
  }}

const tavily: Adapter = {auth:'bearer',path:'/usage',decode(row) {
  const account = object(row.account)
  const metrics: RawMetric[] = [['plan_used',account.plan_usage]]
  for (const [field,id] of [
    ['plan_limit','plan_limit'],['paygo_usage','paygo_used'],['paygo_limit','paygo_limit'],
    ...tavilyOperations.map(op => [op + '_usage',op + '_credits'] as const)
  ] as const) {
    if (account[field] != null) metrics.push([id,account[field]])
  }
  return metrics
}}

function optionalWindow(start:unknown,end:unknown) {
  const periodStart = start == null ? undefined : instant(start)
  const periodEnd = end == null ? undefined : instant(end)
  if (periodStart && periodEnd && periodEnd <= periodStart) invalid()
  return {...(periodStart ? {periodStart} : {}),...(periodEnd ? {periodEnd} : {})}
}
const firecrawl: Adapter = {auth:'bearer',path:'/v2/team/credit-usage',decode(row) {
  if (row.success !== true) invalid()
  const data = object(row.data)
  const window = optionalWindow(data.billingPeriodStart,data.billingPeriodEnd)
  const metrics: RawMetric[] = [['remaining_credits',data.remainingCredits,window]]
  if (data.planCredits != null) metrics.push(['plan_credits',data.planCredits,window])
  return metrics
}}
const firecrawlHistory: SupplementalAdapter = {auth:'bearer',path:'/v2/team/credit-usage/historical',history:'month',decode(row,ctx) {
  if (row.success !== true || !Array.isArray(row.periods)) invalid()
  const month = previousUtcMonth(ctx.asOf)
  const result: RawMetric[] = []
  for (const item of row.periods) {
    const p = object(item)
    if (p.apiKey != null) invalid()
    // Open periods and rows without a start have no attributable closed interval.
    if (p.startDate == null || p.endDate == null) continue
    const start = instant(p.startDate)
    const end = instant(p.endDate)
    if (end <= start) invalid()
    if (start.slice(0,7) !== month.periodStart.slice(0,7) || end > ctx.asOf) continue
    if (result.length) invalid()
    result.push(['period_usage',p.creditsUsed ?? p.totalCredits,{periodStart:start,periodEnd:end}])
  }
  return result
}}

function fixedUsd(value:unknown,places:number) {
  const integer = decimal(value)
  if (!/^-?\d+$/.test(integer)) invalid()
  return decimal(integer + 'e-' + places)
}
const novita: Adapter = {auth:'bearer',path:'/openapi/v1/billing/balance/detail',decode(row) {
  return ([['availableBalance','available_balance'],['cashBalance','cash_balance'],['creditLimit','credit_limit'],
    ['pendingCharges','pending_charges'],['outstandingInvoices','outstanding_invoices']] as const)
    .map(([field,id]) => [id,fixedUsd(row[field],4),usd])
}}
function unixInstant(value:unknown,scale:number,increment = 0) {
  const milliseconds = Number(decimal(value,true)) * scale + increment
  if (!Number.isSafeInteger(milliseconds) || milliseconds > 8.64e15) invalid()
  return new Date(milliseconds).toISOString()
}
const novitaHistory: SupplementalAdapter = {auth:'bearer',history:'month',window:'previous_utc_month_path',
  path:'/openapi/v1/billing/monthly/bill?startMonth={yearMonth}&page=1&pageSize=100',decode(row,ctx) {
    const month = previousUtcMonth(ctx.asOf).periodStart.slice(0,7)
    if (!Array.isArray(row.data)) invalid()
    const bills = row.data.map(object).filter(b => b.billingMonth === month && b.status !== 'voided' && b.status !== 'pending')
    if (!bills.length) return []
    if (bills.length !== 1) invalid()
    const bill = bills[0]!
    if (!['paid','outed','overdue'].includes(String(bill.status))) invalid()
    const periodStart = unixInstant(bill.startTime,1000)
    const periodEnd = unixInstant(bill.endTime,1000,1000)
    if (periodEnd <= periodStart || periodEnd > ctx.asOf) invalid()
    const details = {periodStart,periodEnd,...usd}
    return novitaBillFields.flatMap(([field,legacy,id,places]): RawMetric[] => {
      if (bill[field] == null && bill[legacy] == null && id !== 'invoice_payable') return []
      const value = bill[field] == null ? fixedUsd(bill[legacy],places) : decimal(bill[field])
      return [[id,value,id === 'invoice_payable' ? {...details,costEvidence:{billedCost:value}} : details]]
    })
  }}

const siliconflow: Adapter = {auth:'bearer',path:'/v1/user/info',decode(row) {
  if (row.status !== true || decimal(row.code,true) !== '20000') invalid()
  const data = object(row.data)
  return [['total_balance',data.totalBalance,usd],['charge_balance',data.chargeBalance,usd],['credit_balance',data.balance,usd]]
}}

const nanogpt: Adapter = {auth:'x-api-key',path:'/api/check-balance',emptyPost:true,decode(row) {
  return [['usd_balance',row.usd_balance,usd],['nano_balance',row.nano_balance]]
}}
const nanoSubscription: SupplementalAdapter = {auth:'bearer',path:'/api/subscription/v1/usage',decode(row) {
  if (typeof row.active !== 'boolean') invalid()
  if (!row.active) return []
  const limits = object(row.limits)
  const metrics: RawMetric[] = []
  for (const [field,id] of nanoQuotas) {
    const limit = field === 'tokens' ? (row.tokenLimits == null ? null : object(row.tokenLimits).total) : limits[field]
    const quota = row[field] == null ? null : object(row[field])
    const details = quota?.resetAt == null ? {} : {resetAt:unixInstant(quota.resetAt,1)}
    if (limit != null) metrics.push([id + '_limit',limit,details])
    if (!quota || quota.degraded === true) continue
    if (quota.used != null) metrics.push([id + '_used',quota.used,details])
    if (quota.remaining != null) metrics.push([id + '_remaining',quota.remaining,details])
  }
  return metrics
}}

export const aiAdapters: readonly (readonly [string,Adapter])[] = [
  ['aimlapi',aimlapi],['venice',venice],['tavily',tavily],['firecrawl',firecrawl],
  ['novita',novita],['siliconflow',siliconflow],['nanogpt',nanogpt]
]
export const aiSupplementalAdapters: readonly (readonly [string,readonly SupplementalAdapter[]])[] = [
  ['venice',[veniceHistory]],['firecrawl',[firecrawlHistory]],['novita',[novitaHistory]],['nanogpt',[nanoSubscription]]
]
