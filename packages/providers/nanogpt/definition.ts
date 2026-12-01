import type {ProviderDefinition,ProviderMetric,ProviderMetricMetadata} from '../src/provider-registration.ts'
import {nanoOrigins} from '../../plugin-sdk/src/nanogpt.ts'
const base='https://docs.nano-gpt.com/api-reference/'
export const nanoDocs={balance:base+'endpoint/check-balance',quota:base+'endpoint/subscription-usage',
  management:base+'management-api',limits:base+'miscellaneous/rate-limits',usage:base+'endpoint/usage'}
export const quotaFields=[
  ['dailyInputTokens','daily_input_tokens','tokens'],['weeklyInputTokens','weekly_input_tokens','tokens'],
  ['dailyImages','daily_images','count'],['tokens','trial_tokens','tokens']
] as const
export const capFields=(['daily','weekly','monthly'] as const).flatMap(period=>([
  [period==='daily'?'daily_rpd_limit':period+'_request_limit','requests','requests'],
  [period+'_usd_limit','usd','money'],[period+'_input_token_limit','input_tokens','tokens'],
  [period+'_subscription_input_token_limit','subscription_input_tokens','tokens']
] as const).map(([field,meter,unit])=>({field,id:'key_'+period+'_'+meter+'_limit',period,meter,unit})))
export const usageFields=[
  ['costUsd','gross_usd','money'],['refundedUsd','refunded_usd','money'],['netCostUsd','net_cost','money'],
  ['requests','requests','requests'],['inputTokens','input_tokens','tokens'],['outputTokens','output_tokens','tokens'],
  ['reasoningTokens','reasoning_tokens','tokens'],['totalTokens','total_tokens','tokens']
] as const
export const cacheFields=[
  ['cacheCreationInputTokens','cache_creation_input_tokens','tokens'],['cacheReadInputTokens','cache_read_input_tokens','tokens'],
  ['cacheCreationReportedRequests','cache_creation_reported_requests','requests'],['cacheReadReportedRequests','cache_read_reported_requests','requests']
] as const
export const dailyFields=[...usageFields,...cacheFields] as const
const quotaMetrics=quotaFields.flatMap(([,name,unit])=>['limit','used','remaining'].map((role):ProviderMetric=>
  [name+'_'+role,unit,role==='limit'?'limit':'gauge']))
const metrics:ProviderMetric[]=[['usd_balance','money','balance'],['nano_balance','xno','balance'],['subscription_active','count','gauge'],
  ...quotaMetrics,...capFields.map(({id,unit}):ProviderMetric=>[id,unit,'limit']),
  ...['key','model'].flatMap(scope=>dailyFields.map(([,name,unit]):ProviderMetric=>['daily_'+scope+'_'+name,unit,
    name==='net_cost'&&scope==='key'?'cost':unit==='money'?'gauge':'period_total']))]
const metadata=Object.fromEntries(metrics.map(([id]):[string,ProviderMetricMetadata]=>{
  const daily=/^daily_(?:key|model)_/.test(id),cap=id.startsWith('key_')
  return [id,{grain:daily?'daily':'instant',scope:daily||cap?'resource':'account',aggregation:daily?'none':'last',history:daily,
    sourceDocsUrl:daily?nanoDocs.usage:cap?nanoDocs.limits:id.endsWith('balance')?nanoDocs.balance:nanoDocs.quota}]
}))
export const nanogptDefinition:ProviderDefinition={id:'nanogpt',category:'ai',name:'NanoGPT',origin:nanoOrigins,
  auth:'api_key',risk:'broad',docsUrl:'https://docs.nano-gpt.com/authentication',
  scopes:['Usage-only management token (usage:read); optional api_keys:read for configured limits, or an existing inference key for its own usage and personal balances'],
  capabilities:['usage','cost','balance','quota','subscription'],history:'day',resources:true,maxRequests:3,metrics,metadata}
