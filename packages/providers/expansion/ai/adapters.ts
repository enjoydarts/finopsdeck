import {novitaBalance,novitaReports} from '../../novita/adapter.ts'
import { decimal, instant, object, previousUtcMonth, ProviderError } from '../../../plugin-sdk/src/index.ts'
import type { Adapter, RawMetric, SupplementalAdapter } from '../../src/collectors.ts'
import {veniceBalance,veniceAnalytics,veniceLedger} from '../../venice/adapter.ts'
import {nanoBalance} from '../../nanogpt/adapter.ts'
import { tavilyOperations } from './definitions.ts'

const usd = {currency:'USD'} as const
function invalid(): never { throw new ProviderError('invalid_response') }

const aimlapi: Adapter = {auth:'bearer',path:'/v1/billing/balance',decode(row) {
  const stamp = {providerUpdatedAt:instant(row.lastUpdated)}
  return [['balance_credits',row.balance,stamp],['low_balance_threshold',row.lowBalanceThreshold,stamp]]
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

const siliconflow: Adapter = {auth:'bearer',path:'/v1/user/info',decode(row) {
  if (row.status !== true || decimal(row.code,true) !== '20000') invalid()
  const data = object(row.data)
  return [['total_balance',data.totalBalance,usd],['charge_balance',data.chargeBalance,usd],['credit_balance',data.balance,usd]]
}}

export const aiAdapters: readonly (readonly [string,Adapter])[] = [
  ['aimlapi',aimlapi],['venice',veniceBalance],['tavily',tavily],['firecrawl',firecrawl],
  ['novita',novitaBalance],['siliconflow',siliconflow],['nanogpt',nanoBalance]
]
export const aiSupplementalAdapters: readonly (readonly [string,readonly SupplementalAdapter[]])[] = [
  ['venice',[veniceAnalytics,veniceLedger]],['firecrawl',[firecrawlHistory]],['novita',novitaReports]
]
