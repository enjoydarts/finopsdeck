import type {ProviderDefinition, ProviderMetric, ProviderMetricMetadata} from '../src/provider-registration.ts'

export const serpexDocs='https://serpex.dev/docs/api/usage'
export const serpexWindows=[1,7,30] as const
export type SerpexWindow=typeof serpexWindows[number]
export const serpexSources={
 credits:'serpex-credits', sample:'serpex-recent-sample', rate:'serpex-rate-limit',
 usage:(days:SerpexWindow)=>'serpex-usage-'+days+'d',
 products:(days:SerpexWindow)=>'serpex-products-'+days+'d'
}
export const serpexCounts=[
 ['totalRequests','requests'],['successfulRequests','successful'],
 ['failedRequests','failed'],['noResultsRequests','no_results']
] as const
export const serpexSampleKeys=['recent_sample_requests','recent_sample_cached_requests','recent_sample_content_requested','recent_sample_max_response_ms'] as const

const metrics:ProviderMetric[]=[['remaining_credits','credits','balance'],['credits_used','credits','gauge'],
 ['requests_per_second_limit','requests_per_second','limit'],['requests_per_second_remaining','requests','gauge']]
for(const days of serpexWindows){
 for(const [,key] of serpexCounts)metrics.push([key+'_'+days+'d','requests','gauge'])
 metrics.push(['product_requests_'+days+'d','requests','gauge'])
}
for(const key of serpexSampleKeys)metrics.push([key,key==='recent_sample_max_response_ms'?'ms':'requests','gauge'])

const metadata:Record<string,ProviderMetricMetadata>={}
for(const [key] of metrics)metadata[key]={
 scope:key.startsWith('product_')||key.startsWith('recent_sample_')?'resource':'account',grain:'instant',
 semantic:key==='credits_used'?'cumulative':'gauge',aggregation:'last',history:false,
 sourceDocsUrl:key.startsWith('requests_per_second_')?'https://serpex.dev/docs/getting-started/rate-limits':serpexDocs
}
export const serpexDefinition:ProviderDefinition={
 id:'serpex',name:'Serpex',category:'developer_tools',auth:'api_key',risk:'broad',origin:'https://api.serpex.dev',
 docsUrl:serpexDocs,scopes:['API key with access to the organization’s credits. Usage covers all organization keys.'],
 fields:[{id:'apiKey',kind:'secret',labelKey:'apiKey',required:true}],capabilities:['balance','usage','quota'],
 maxRequests:3,resources:true,metrics,metadata
}
