import type {ProviderDefinition} from '../src/provider-registration.ts'

export const usageDocs='https://www.scrapingbee.com/documentation/#usage'
export const cliDocs='https://github.com/ScrapingBee/scrapingbee-cli/blob/81fda75cb31cc0e30a2ad3a2732a89e30e010304/src/scrapingbee_cli/commands/usage.py#L74-L103'
export const scrapingBeeDefinition:ProviderDefinition={
 id:'scrapingbee',name:'ScrapingBee',category:'developer_tools',origin:'https://app.scrapingbee.com',docsUrl:usageDocs,auth:'api_key',risk:'broad',
 capabilities:['balance','usage','quota','subscription'],maxRequests:9,resources:true,
 metrics:[['credit_limit','credits','limit'],['credits_used','credits','gauge'],['remaining_credits','credits','balance'],
  ['concurrency_limit','requests','limit'],['concurrent_requests','requests','gauge'],['renewal_scheduled','count','gauge']],
 metadata:Object.fromEntries(['credit_limit','credits_used','remaining_credits','concurrency_limit','concurrent_requests','renewal_scheduled'].map(key=>[key,{
  scope:key==='renewal_scheduled'?'resource':'account',grain:'instant',aggregation:'last',semantic:key==='credits_used'?'cumulative':'gauge',history:false,
  sourceDocsUrl:key==='renewal_scheduled'||key==='remaining_credits'?cliDocs:usageDocs}]))
}
