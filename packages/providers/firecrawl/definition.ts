import type {ProviderDefinition,ProviderMetric,ProviderMetricMetadata} from '../src/provider-registration.ts'

const docs='https://docs.firecrawl.dev/api-reference/endpoint/'
const concurrencyDocs='https://github.com/firecrawl/firecrawl/blob/bdb4b8769a14aafb8af3d49fa19bee761820bc10/apps/api/src/controllers/v2/concurrency-check.ts'
export const firecrawlMetrics:ProviderMetric[]=[
 ['remaining_credits','credits','balance'],['plan_credits','credits','limit'],
 ['remaining_tokens','tokens','balance'],['plan_tokens','tokens','limit'],
 ['concurrent_jobs','count','gauge'],['concurrency_limit','count','limit'],
 ['queue_jobs','count','gauge'],['active_queue_jobs','count','gauge'],['waiting_queue_jobs','count','gauge'],
 ['queue_concurrency_limit','count','gauge'],['seconds_since_queue_success','seconds','gauge'],
 ['period_usage','credits','period_total'],['period_token_equivalent','tokens','period_total'],
 ['daily_credits','credits','period_total'],['daily_endpoint_credits','credits','period_total'],
 ['recent_activity_jobs','count','gauge'],['recent_endpoint_jobs','count','gauge']
]
const metadata:Record<string,ProviderMetricMetadata>={}
for(const [id,,kind] of firecrawlMetrics){
 const daily=id.startsWith('daily_'),monthly=id.startsWith('period_')
 const resource=id==='daily_endpoint_credits'||id==='recent_endpoint_jobs'
 let doc=docs+'credit-usage'
 if(daily||id==='period_usage')doc+='-historical'
 else if(id==='period_token_equivalent')doc=docs+'token-usage-historical'
 else if(id.endsWith('_tokens'))doc=docs+'token-usage'
 else if(id.includes('queue'))doc=docs+'queue-status'
 else if(id.startsWith('recent_'))doc=docs+'activity'
 else if(id==='concurrent_jobs'||id==='concurrency_limit')doc=concurrencyDocs
 metadata[id]={grain:daily?'daily':monthly?'monthly':'instant',history:daily||monthly,
  semantic:kind==='period_total'?'delta':'gauge',aggregation:kind==='period_total'&&!resource?'sum':'last',
  scope:resource?'resource':'account',sourceDocsUrl:doc}
}
export const firecrawlDefinition:ProviderDefinition={
 id:'firecrawl',name:'Firecrawl',category:'ai',auth:'api_key',risk:'broad',origin:'https://api.firecrawl.dev',
 docsUrl:docs+'credit-usage',capabilities:['balance','quota','usage'],resources:true,history:'day',maxRequests:14,
 scopes:['API key for the selected team, or delegated access to that team with firecrawl:global.'],
 metrics:firecrawlMetrics,metadata
}
