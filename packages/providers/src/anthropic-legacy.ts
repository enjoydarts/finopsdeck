import {decimal, instant, object, previousUtcDay, ProviderError, type CostEvidence} from '../../plugin-sdk/src/index.ts'
import type {Adapter, RawMetric, ReadContext} from './collectors.ts'

const commonDimensions = ['context_window','inference_geo','model','service_tier','speed','workspace_id']
const costDimensions = [...commonDimensions,'cost_type','description','token_type']
const usageDimensions = [...commonDimensions,'account_id','api_key_id','service_account_id']

export function legacyDailyReport(payload:Record<string,unknown>, ctx:ReadContext, dimensions:readonly string[]) {
  if (payload.has_more !== false || payload.next_page !== null || !Array.isArray(payload.data) || payload.data.length !== 1) {
    throw new ProviderError('invalid_response')
  }
  const period = previousUtcDay(ctx.asOf)
  const bucket = object(payload.data[0])
  if (instant(bucket.starting_at) !== period.periodStart || instant(bucket.ending_at) !== period.periodEnd ||
    !Array.isArray(bucket.results) || bucket.results.length > 1) throw new ProviderError('invalid_response')
  const row = bucket.results.length ? object(bucket.results[0]) : undefined
  if (row && dimensions.some(field => row[field] != null)) throw new ProviderError('invalid_response')
  return {period,row}
}

const costEvidence:CostEvidence = {reportSource:'anthropic-console-cost-report'}

export function legacyCostDollars(row:Record<string,unknown>) {
  if (row.currency !== 'USD' || typeof row.amount !== 'string') throw new ProviderError('invalid_response')
  return decimal(decimal(row.amount) + 'e-2')
}

export function legacyTokenMetrics(row:Record<string,unknown>, details:NonNullable<RawMetric[2]>):RawMetric[] {
  const cache = row.cache_creation == null ? {} : object(row.cache_creation)
  const tools = row.server_tool_use == null ? {} : object(row.server_tool_use)
  const fields = [
    ['uncached_input_tokens',row.uncached_input_tokens], ['output_tokens',row.output_tokens],
    ['cache_read_input_tokens',row.cache_read_input_tokens], ['ephemeral_5m_input_tokens',cache.ephemeral_5m_input_tokens],
    ['ephemeral_1h_input_tokens',cache.ephemeral_1h_input_tokens], ['web_search_requests',tools.web_search_requests]
  ] as const
  return fields.flatMap(([key,value]):RawMetric[] => value == null ? [] : [['daily_' + key,decimal(value,true),details]])
}

export const anthropicLegacyCost:Adapter = {
  auth:'anthropic-legacy',path:'/v1/organizations/cost_report?bucket_width=1d&limit=1',
  window:'previous_utc_day_iso',history:'day',allowEmpty:true,
  decode(payload,ctx) {
    const {row,period} = legacyDailyReport(payload,ctx,costDimensions)
    if (!row) return []
    return [['daily_cost',legacyCostDollars(row),{...period,currency:'USD',costEvidence}]]
  }
}

export const anthropicLegacyUsage:Adapter = {
  auth:'anthropic-legacy',path:'/v1/organizations/usage_report/messages?bucket_width=1d&limit=1',
  window:'previous_utc_day_iso',history:'day',allowEmpty:true,
  decode(payload,ctx) {
    const {row,period} = legacyDailyReport(payload,ctx,usageDimensions)
    return row ? legacyTokenMetrics(row,period) : []
  }
}
