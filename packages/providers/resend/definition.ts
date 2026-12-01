import type {ProviderDefinition,ProviderMetric,ProviderMetricMetadata} from '../src/provider-registration.ts'

export const usageDocs='https://resend.com/docs/api-reference/usage/retrieve-usage'
export const metricsDocs='https://resend.com/docs/api-reference/emails/get-metrics'
export const resendQuotas=[
  ['contacts','count',false],['segments','count',true],['broadcasts','count',true],['domains','count',true],
  ['ai_credits','credits',true],['automation_runs','count',false]
] as const
export const emailCounts=['received','sent','delivered','complained','suppressed','bounced','bounced_transient','bounced_permanent',
  'bounced_undetermined','opened','clicked','unsubscribed','delivery_delayed','failed','unique_opened','unique_clicked'] as const
export const emailRates=['delivery_rate','open_rate','click_rate','bounce_rate','complaint_rate','unsubscribe_rate'] as const
export const emailMetrics=[...emailCounts,...emailRates] as const
export const usageMetrics:ProviderMetric[]=[
  ...['daily','monthly'].flatMap(window=>['emails','limit','remaining','sent','received'].map((role):ProviderMetric=>
    [window+'_'+role,'emails',role==='limit'?'limit':'gauge'])),
  ...resendQuotas.flatMap(([key,unit])=>['used','limit','remaining'].filter(role=>key!=='broadcasts'||role!=='remaining').map((role):ProviderMetric=>
    [key+'_'+role,unit,role==='limit'?'limit':'gauge'])),
  ['ai_credit_next_increase_seconds','seconds','gauge'],['rate_limit_requests','requests','limit'],['rate_limit_duration_ms','ms','gauge']
]
function reportMetrics(prefix:string):ProviderMetric[]{
  return emailMetrics.map(key=>{
    const rate=key.endsWith('_rate'),event=key==='opened'||key==='clicked'||key==='unsubscribed'
    return [prefix+key,rate?'percent':event?'count':'emails',rate?'gauge':'period_total']
  })
}
export const resendDefinition:ProviderDefinition={
  id:'resend',name:'Resend',category:'email',origin:'https://api.resend.com',auth:'api_key',risk:'broad',docsUrl:usageDocs,
  capabilities:['usage','quota'],scopes:['Full access to the selected Resend team'],resources:true,history:'day',maxRequests:3,
  metrics:[...usageMetrics,...reportMetrics('metrics_daily_'),...reportMetrics('domain_metrics_daily_')],
  metadata:Object.fromEntries([...usageMetrics.map(([id]):[string,ProviderMetricMetadata]=>[id,{scope:'account',semantic:'gauge',
    grain:'instant',aggregation:'last',sourceDocsUrl:usageDocs}]),
    ...['metrics_daily_','domain_metrics_daily_'].flatMap(prefix=>reportMetrics(prefix).map(([id,unit]):[string,ProviderMetricMetadata]=>
      [id,{scope:prefix.startsWith('domain')?'resource':'account',grain:'daily',semantic:unit==='percent'?'ratio':'delta',
        history:true,aggregation:unit==='percent'?'none':'sum',sourceDocsUrl:metricsDocs}]))])
}
