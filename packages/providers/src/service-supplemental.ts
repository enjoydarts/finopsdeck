import { combineDecimals, currency, decimal, object, previousEstDay, previousUtcDay, ProviderError } from '../../plugin-sdk/src/index.ts'
import type { RawMetric, ReadContext, SupplementalAdapter } from './collectors.ts'
import { postmarkCounters, sendGridCounters } from './service-metrics.ts'

const invalid = () => new ProviderError('invalid_response')

function brevoAccount(row: Record<string,unknown>): RawMetric[] {
  if (!Array.isArray(row.plan)) throw invalid()
  const unique = new Set<string>()
  const metrics: RawMetric[] = []
  for (const candidate of row.plan) {
    const plan = object(candidate)
    if (plan.credits == null) continue
    if (typeof plan.type !== 'string' || !/^[A-Za-z0-9_-]{1,32}$/.test(plan.type) ||
      typeof plan.creditsType !== 'string' || !/^[A-Za-z0-9_-]{1,32}$/.test(plan.creditsType)) throw invalid()
    const resourceId = 'plan/' + plan.type + '/' + plan.creditsType
    if (unique.has(resourceId)) throw invalid()
    unique.add(resourceId)
    metrics.push(['account_plan_credits',plan.credits,{resourceId,coverage:'account'}])
  }
  return metrics
}

function twilioUsage(category: 'totalprice' | 'sms' | 'mms' | 'calls'): SupplementalAdapter {
  return {
    path:'/2010-04-01/Accounts/{accountSid}/Usage/Records/Daily.json?IncludeSubaccounts=true&Category=' + category,
    auth:'twilio', window:'previous_utc_day_twilio', history:'day',
    decode(row,ctx) {
      if (!Array.isArray(row.usage_records) || row.usage_records.length > 1 || row.next_page_uri != null) throw invalid()
      if (row.usage_records.length === 0) return []
      const {periodStart,periodEnd} = previousUtcDay(ctx.asOf)
      const usage = object(row.usage_records[0])
      const date = periodStart.slice(0,10)
      if (usage.category !== category || usage.start_date !== date || usage.end_date !== date) throw invalid()
      if (category === 'totalprice') {
        return [['daily_reported_usage_cost',usage.price,{periodStart,periodEnd,currency:currency(usage.price_unit)}]]
      }
      const metrics: RawMetric[] = [['daily_' + category,usage.count,{periodStart,periodEnd}]]
      if (category === 'calls' && usage.usage_unit === 'minutes') metrics.push(['daily_call_minutes',usage.usage,{periodStart,periodEnd}])
      return metrics
    }
  }
}

function sendGridStats(report: unknown, ctx: ReadContext): RawMetric[] {
  if (!Array.isArray(report) || report.length > 1) throw invalid()
  if (!report.length) return []
  const {periodStart,periodEnd} = previousUtcDay(ctx.asOf)
  const day = object(report[0])
  if (day.date !== periodStart.slice(0,10) || !Array.isArray(day.stats) || day.stats.length !== 1) throw invalid()
  const counts = object(object(day.stats[0]).metrics)
  return sendGridCounters.flatMap(field => counts[field] == null ? [] : [['daily_' + field,counts[field],{periodStart,periodEnd}]])
}

const openRouterFields = [
  ['usage','daily_inference_cost'], ['byok_usage_inference','daily_byok_inference_cost'],
  ['requests','daily_requests'], ['prompt_tokens','daily_prompt_tokens'], ['completion_tokens','daily_completion_tokens'],
  ['reasoning_tokens','daily_reasoning_tokens'], ['cached_tokens','daily_cached_tokens']
] as const
function openRouterActivity(report: Record<string,unknown>, ctx: ReadContext): RawMetric[] {
  if (!Array.isArray(report.data)) throw invalid()
  const period = previousUtcDay(ctx.asOf)
  const seen = new Set<string>()
  const totals = new Map<typeof openRouterFields[number][1], string>()
  for (const item of report.data) {
    const row = object(item)
    const key = JSON.stringify([row.model,row.endpoint_id])
    if (row.date !== period.periodStart.slice(0,10) || typeof row.model !== 'string' ||
      typeof row.endpoint_id !== 'string' || seen.has(key)) throw invalid()
    seen.add(key)
    for (const [field,id] of openRouterFields) {
      const value = decimal(row[field],!id.endsWith('_cost'))
      totals.set(id,combineDecimals(totals.get(id) ?? '0',value,'add'))
    }
  }
  return Array.from(totals,([id,value]) => [id,value,{
    ...period,...(id.endsWith('_cost') ? {currency:'USD'} : {})
  }])
}

function postmarkOverview(row: Record<string,unknown>,ctx: ReadContext): RawMetric[] {
  const {periodStart,periodEnd} = previousEstDay(ctx.asOf)
  return postmarkCounters.flatMap(([field,id]) => row[field] == null ? [] : [[id,row[field],{periodStart,periodEnd}]])
}

export const serviceSupplemental = new Map<string,readonly SupplementalAdapter[]>([
  ['brevo',[{path:'/v3/account',auth:'brevo',decode:brevoAccount}]],
  ['twilio',['totalprice','sms','mms','calls'].map(category => twilioUsage(category as Parameters<typeof twilioUsage>[0]))],
  ['sendgrid',[{
    path:'/v3/stats?aggregated_by=day',auth:'bearer',window:'previous_utc_day_sendgrid',history:'day',
    decode:() => { throw invalid() },decodeResponse:sendGridStats
  }]],
  ['openrouter',[{path:'/api/v1/activity',auth:'bearer',history:'day',window:'previous_utc_day_date',decode:openRouterActivity}]],
  ['postmark',[{
    path:'/stats/outbound',auth:'postmark',history:'day',window:'previous_est_day_dates',decode:postmarkOverview
  }]]
])
