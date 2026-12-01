import type {ProviderDefinition,ProviderMetricMetadata} from '../src/provider-registration.ts'

export const scrapingAntDocs='https://docs.scrapingant.com/api-credits-usage'
export const scrapingAntSource='scrapingant-subscription'

const account:ProviderMetricMetadata={scope:'account',grain:'instant',aggregation:'last',semantic:'gauge',history:false,sourceDocsUrl:scrapingAntDocs}
const resource:ProviderMetricMetadata={...account,scope:'resource'}

export const scrapingAntDefinition:ProviderDefinition={
 id:'scrapingant',name:'ScrapingAnt',category:'developer_tools',origin:'https://api.scrapingant.com',auth:'api_key',risk:'broad',
 docsUrl:scrapingAntDocs,scopes:['API key for the active subscription of the connected ScrapingAnt account'],
 fields:[{id:'apiKey',kind:'secret',labelKey:'apiKey',required:true}],capabilities:['balance','usage','quota'],maxRequests:1,resources:true,
 metrics:[['remaining_credits','credits','balance'],['credit_limit','credits','limit'],['credits_used','credits','gauge'],
  ['plan_tier','count','gauge'],['subscription_period','count','gauge']],
 metadata:{remaining_credits:account,credit_limit:account,credits_used:account,plan_tier:resource,subscription_period:resource}
}
