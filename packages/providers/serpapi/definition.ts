import type {ProviderDefinition,ProviderMetricMetadata} from '../src/provider-registration.ts'

export const accountDocs='https://serpapi.com/account-api'
const quoteDocs='https://learn.microsoft.com/en-us/connectors/serpapi/#accountinfo'
const account:ProviderMetricMetadata={scope:'account',grain:'instant',aggregation:'last',semantic:'gauge',history:false,sourceDocsUrl:accountDocs}
const marker:ProviderMetricMetadata={...account,scope:'resource'}

export const serpapiDefinition:ProviderDefinition={
 id:'serpapi',name:'SerpApi',category:'developer_tools',origin:'https://serpapi.com',docsUrl:accountDocs,auth:'api_key',risk:'broad',
 scopes:['Account API for the shared SerpApi account of the supplied private key'],
 capabilities:['usage','quota','balance','subscription'],resources:true,maxRequests:1,
 metrics:[['plan_price','money','gauge'],['monthly_search_limit','requests','limit'],['plan_searches_left','requests','gauge'],
  ['extra_credits','credits','balance'],['searches_left','requests','gauge'],['monthly_searches','requests','gauge'],
  ['hourly_searches','requests','gauge'],['last_hour_searches','requests','gauge'],['hourly_limit','requests','limit'],
  ['plan_tier','count','gauge'],['renewal_scheduled','count','gauge'],['account_active','count','gauge']],
 metadata:{plan_price:{...account,semantic:'money',sourceDocsUrl:quoteDocs},monthly_search_limit:account,plan_searches_left:account,
  extra_credits:account,searches_left:account,monthly_searches:{...account,semantic:'cumulative'},hourly_searches:account,last_hour_searches:account,
  hourly_limit:account,plan_tier:marker,renewal_scheduled:marker,account_active:account}
}
