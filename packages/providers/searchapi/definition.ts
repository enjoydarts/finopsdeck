import type {ProviderDefinition,ProviderMetric,ProviderMetricMetadata} from '../src/provider-registration.ts'

export const searchApiDocs={account:'https://www.searchapi.io/docs/account-api',analytics:'https://www.searchapi.io/docs/search-analytics-api'}
export const searchApiSources={account:'searchapi-account',hourly:'searchapi-hourly',subscription:'searchapi-subscription',
 analytics:'searchapi-analytics',engines:'searchapi-analytics-engines'} as const
export const searchApiMeasures=[
 ['searches','requests'],['successful_searches','requests'],['failed_searches','requests'],
 ['average_response_seconds','seconds'],['success_rate','percent'],['error_rate','percent']
] as const

const current:ProviderMetric[]=[['monthly_searches','requests','gauge'],['monthly_search_limit','requests','limit'],
 ['remaining_credits','credits','balance'],['searches_left','requests','gauge'],['hourly_searches','requests','gauge'],
 ['hourly_limit','requests','limit'],['automatic_early_renewal_enabled','count','gauge'],['subscription_period_active','count','gauge']]
const metadata:Record<string,ProviderMetricMetadata>={}
for(const [key] of current)metadata[key]={scope:'account',grain:'instant',aggregation:'last',semantic:'gauge',history:false,sourceDocsUrl:searchApiDocs.account}
const daily:ProviderMetric[]=[]
for(const scope of ['account','resource'] as const)for(const [suffix,unit] of searchApiMeasures){
 const key='daily_'+(scope==='resource'?'engine_':'')+suffix, count=unit==='requests'
 daily.push([key,unit,count?'period_total':'gauge'])
 metadata[key]={scope,grain:'daily',aggregation:count?'sum':'last',semantic:count?'delta':'gauge',history:true,sourceDocsUrl:searchApiDocs.analytics}
}
export const searchApiDefinition:ProviderDefinition={
 id:'searchapi',name:'SearchApi',category:'developer_tools',origin:'https://www.searchapi.io',auth:'api_key',risk:'broad',docsUrl:searchApiDocs.account,
 scopes:['Account API key. The Search Analytics API requires the Scale plan or above.'],
 fields:[{id:'apiKey',labelKey:'apiKey',kind:'secret',required:true},{id:'zeroRetention',labelKey:'zeroRetention',kind:'text',required:false}],
 capabilities:['balance','quota','usage','subscription'],maxRequests:2,history:'day',resources:true,metrics:[...current,...daily],metadata
}
