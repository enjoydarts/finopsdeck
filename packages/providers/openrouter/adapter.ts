import { combineDecimals, decimal, object, previousUtcDay, ProviderError } from '../../plugin-sdk/src/index.ts'
import type { Adapter } from '../src/collectors.ts'

export const openRouterCredits: Adapter = {
  path:'/api/v1/credits', auth:'bearer',
  decode(payload) {
    const row = object(payload.data)
    const purchased = decimal(row.total_credits)
    const used = decimal(row.total_usage)
    const usd = {currency:'USD'}
    return [
      ['credits_purchased',purchased,usd], ['credits_used',used,usd],
      ['remaining_credits',combineDecimals(purchased,used,'subtract'),usd]
    ]
  }
}

const activityFields = [
  ['usage','daily_inference_cost'], ['byok_usage_inference','daily_byok_inference_cost'],
  ['requests','daily_requests'], ['prompt_tokens','daily_prompt_tokens'], ['completion_tokens','daily_completion_tokens'],
  ['reasoning_tokens','daily_reasoning_tokens'], ['cached_tokens','daily_cached_tokens']
] as const

export const openRouterActivity: Adapter = {
  path:'/api/v1/activity', auth:'bearer', history:'day', window:'previous_utc_day_date',
  decode(report,ctx) {
    if (!Array.isArray(report.data)) throw new ProviderError('invalid_response')
    const period = previousUtcDay(ctx.asOf)
    const date = period.periodStart.slice(0,10)
    const midnight = date + ' 00:00:00'
    const seen = new Set<string>()
    const totals = new Map<typeof activityFields[number][1],string>()
    for (const item of report.data) {
      const row = object(item)
      if ((row.date !== date && row.date !== midnight) || typeof row.model !== 'string' || typeof row.endpoint_id !== 'string' ||
        typeof row.model_permaslug !== 'string' || typeof row.provider_name !== 'string' || Object.hasOwn(row,'workspace_id')) {
        throw new ProviderError('invalid_response')
      }
      const key = JSON.stringify([row.model,row.endpoint_id])
      if (seen.has(key)) throw new ProviderError('invalid_response')
      seen.add(key)
      for (const [field,id] of activityFields) {
        const value = decimal(row[field],!id.endsWith('_cost'))
        totals.set(id,combineDecimals(totals.get(id) ?? '0',value,'add'))
      }
    }
    return Array.from(totals,([id,value]) => [id,value,{
      ...period,...(id.endsWith('_cost') ? {currency:'USD'} : {})
    }])
  }
}
