import type {ProviderDefinition,ProviderMetric} from '../src/provider-registration.ts'

export const bulkSmsDocs='https://www.bulksms.com/developer/json/v1/openapi.yaml'
export const profileMetrics=['account_credits','credit_limit','daily_message_limit','daily_messages_remaining'] as const
export const messageMetrics={
  counts:['daily_sent_messages','daily_received_messages'],
  parts:['daily_sent_parts','daily_received_parts'],
  credits:['daily_sent_credits','daily_received_credits']
} as const
export const bulkSmsSources={profile:'bulksms-profile',counts:'bulksms-message-counts',parts:'bulksms-message-parts',credits:'bulksms-message-credits'} as const
export const bulkSmsMaxPages=5
const metrics:ProviderMetric[]=[
  ['account_credits','credits','balance'],['credit_limit','credits','limit'],
  ['daily_message_limit','count','limit'],['daily_messages_remaining','count','gauge'],
  ...Object.entries(messageMetrics).flatMap(([key,ids])=>ids.map((id):ProviderMetric=>[id,key==='credits'?'credits':'count','period_total']))
]
export const bulkSmsDefinition:ProviderDefinition={
  id:'bulksms',name:'BulkSMS',category:'communication',docsUrl:bulkSmsDocs,origin:'https://api.bulksms.com',
  capabilities:['balance','quota','usage'],auth:'basic',risk:'broad',history:'day',maxRequests:bulkSmsMaxPages+1,
  fields:[{id:'keyId',labelKey:'keyId',kind:'text',required:true},{id:'apiKey',labelKey:'apiKey',kind:'secret',required:true}],
  metrics,metadata:Object.fromEntries(metrics.map(([id,,kind])=>[id,{scope:'account',grain:kind==='period_total'?'daily':'instant',
    aggregation:kind==='period_total'?'sum':'last',history:kind==='period_total',sourceDocsUrl:bulkSmsDocs}]))
}

export function bulkSmsRecentDayStart(now:number):string {
  const day=86_400_000
  return new Date((Math.ceil(now/day)-7)*day).toISOString().slice(0,10)
}
