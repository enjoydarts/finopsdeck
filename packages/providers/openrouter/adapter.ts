import { combineDecimals, decimal, object, previousUtcDay, ProviderError, type OpenRouterActivityBreakdown } from '../../plugin-sdk/src/index.ts'
import { addDecimal } from '../../pricing/src/decimal.ts'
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

const maxGroups = 128
const maxBreakdownBytes = 16 * 1024
const encoder = new TextEncoder()

function validActivityLabel(label: string) {
  return label.length > 0 && label.length <= 256 && label.trim() === label && label.isWellFormed() &&
    !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(label)
}

function sortedActivityGroups(groups: ReadonlyMap<string,string>) {
  return [...groups.keys()].sort().map(label => ({label,amount:groups.get(label)!}))
}

export const openRouterActivity: Adapter = {
  path:'/api/v1/activity', auth:'bearer', history:'day', window:'previous_utc_day_date',
  decode(report,ctx) {
    if (!Array.isArray(report.data) || report.error != null || report.has_more === true || Boolean(report.next_cursor) ||
      (report.total != null && BigInt(decimal(report.total,true)) > BigInt(report.data.length))) throw new ProviderError('invalid_response')
    const period = previousUtcDay(ctx.asOf)
    const date = period.periodStart.slice(0,10)
    const midnight = date + ' 00:00:00'
    const seen = new Set<string>()
    const totals = new Map<typeof activityFields[number][1],string>()
    const providers = new Map<string,string>()
    const models = new Map<string,string>()
    let hasBreakdown = true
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
        if (field !== 'usage' || !hasBreakdown) continue
        if (!validActivityLabel(row.provider_name) || !validActivityLabel(row.model_permaslug)) {
          hasBreakdown = false
          continue
        }
        providers.set(row.provider_name,addDecimal(providers.get(row.provider_name) ?? '0',value))
        models.set(row.model_permaslug,addDecimal(models.get(row.model_permaslug) ?? '0',value))
        hasBreakdown = providers.size <= maxGroups && models.size <= maxGroups
      }
    }
    let breakdown: OpenRouterActivityBreakdown | undefined
    if (hasBreakdown && seen.size) {
      const groups = {providers:sortedActivityGroups(providers),models:sortedActivityGroups(models)}
      if (encoder.encode(JSON.stringify(groups)).byteLength <= maxBreakdownBytes) breakdown = groups
    }
    return Array.from(totals,([id,value]) => [id,value,{
      ...period,...(id.endsWith('_cost') ? {currency:'USD'} : {}),
      ...(id === 'daily_inference_cost' && breakdown ? {costEvidence:{openRouterActivityBreakdown:breakdown}} : {})
    }])
  }
}
