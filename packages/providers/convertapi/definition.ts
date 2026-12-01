import type {ProviderDefinition,ProviderMetric} from '../src/provider-registration.ts'

export const convertapiDocs='https://www.convertapi.com/docs/user-information'
export const accountKeys=['used_conversions','included_conversions','account_active']
export const activityKeys=['daily_conversion_attempts','daily_successful_conversions','daily_failed_conversions']
export const formatKeys=['daily_format_conversion_attempts','daily_format_successful_conversions','daily_format_failed_conversions']
const metrics:ProviderMetric[]=[['used_conversions','count','gauge'],['included_conversions','count','limit'],['account_active','count','gauge'],
 ...[...activityKeys,...formatKeys].map((id):ProviderMetric=>[id,'count','period_total'])]
export const convertapiDefinition:ProviderDefinition={
 id:'convertapi',name:'ConvertAPI',category:'developer_tools',origin:'https://v2.convertapi.com',auth:'api_token',risk:'broad',
 docsUrl:convertapiDocs,fields:[{id:'apiKey',kind:'secret',labelKey:'apiKey',required:true}],
 scopes:['Account Master Token from an Administrator or Owner'],capabilities:['quota','usage'],resources:true,history:'day',maxRequests:2,
 metrics,metadata:Object.fromEntries(metrics.map(([k])=>{
  const daily=k.startsWith('daily_')
  return [k,{scope:k.startsWith('daily_format_')?'resource':'account',grain:daily?'daily':'instant',aggregation:daily?'sum':'last',
   semantic:daily?'delta':k==='used_conversions'?'cumulative':'gauge',history:daily,sourceDocsUrl:daily?'https://v2.convertapi.com/info/openapi':convertapiDocs}]
 }))
}
