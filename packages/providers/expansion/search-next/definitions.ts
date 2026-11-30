import type {ProviderDefinition, ProviderMetric, ProviderMetricMetadata} from '../../src/provider-registration.ts'

const base = {auth:'api_key',category:'developer_tools',risk:'broad'} as const
export const apifyUsageDocs = 'https://docs.apify.com/api/v2/users-me-usage-monthly-get'
export const brightCostsDocs = 'https://docs.brightdata.com/api-reference/account-management-api/Export_cost_breakdown'
export const brightFreeDocs = 'https://docs.brightdata.com/api-reference/account-management-api/Get_free_tier_credits'
export const searchDocs = {
  apify:'https://docs.apify.com/api/v2/users-me-limits-get',
  serpapi:'https://serpapi.com/account-api',
  searchapi:'https://www.searchapi.io/docs/account-api',
  scrapingbee:'https://www.scrapingbee.com/documentation/#usage',
  scrapingant:'https://docs.scrapingant.com/api-credits-usage',
  scraperapi:'https://docs.scraperapi.com/account-management/credit-usage',
  dataforseo:'https://docs.dataforseo.com/v3/appendix/user_data/',
  serpex:'https://serpex.dev/docs/api/usage',
  brightdata:'https://docs.brightdata.com/api-reference/account-management-api/Get_total_balance_through_API'
} as const

// Provider columns, the shared suffix for usage and limit metrics, and the native unit.
export const apifyMeters = [
  ['monthlyUsageUsd','maxMonthlyUsageUsd','monthly_usage','money'],
  ['monthlyActorComputeUnits','maxMonthlyActorComputeUnits','compute_units','units'],
  ['monthlyExternalDataTransferGbytes','maxMonthlyExternalDataTransferGbytes','external_gb','units'],
  ['monthlyProxySerps','maxMonthlyProxySerps','proxy_serps','requests'],
  ['monthlyResidentialProxyGbytes','maxMonthlyResidentialProxyGbytes','residential_proxy_gb','units'],
  ['monthlyUnblockerUnits','maxMonthlyUnblockerUnits','unblocker_units','units'],
  ['actorMemoryGbytes','maxActorMemoryGbytes','actor_memory_gb','units'],
  ['actorCount','maxActorCount','actors','count'],['actorTaskCount','maxActorTaskCount','tasks','count'],
  ['activeActorJobCount','maxConcurrentActorJobs','concurrent_jobs','count'],
  ['teamAccountSeatCount','maxTeamAccountSeatCount','team_seats','count'],
  ['scheduleCount','maxScheduleCount','schedules','count']
] as const
const daily: ProviderMetricMetadata = {grain:'daily',history:true,aggregation:'sum',scope:'account',semantic:'money'}
const gauge = {semantic:'gauge',aggregation:'last'} as const

export const nextSearchDefinitions: readonly ProviderDefinition[] = [
  {...base,id:'apify',name:'Apify',origin:'https://api.apify.com',docsUrl:searchDocs.apify,
    capabilities:['cost','usage','quota'],history:'day',resources:true,
    metrics:[...apifyMeters.flatMap(([, ,id,unit]):ProviderMetric[] => [
      [id === 'monthly_usage' ? 'monthly_usage_cost' : id + '_used',unit,id === 'monthly_usage' ? 'cost' : 'gauge'],
      [id + '_limit',unit,'limit']
    ]),['daily_usage_cost','money','cost'],['daily_service_cost','money','cost']],
    metadata:{monthly_usage_cost:{grain:'monthly',aggregation:'last'},daily_usage_cost:{...daily,sourceDocsUrl:apifyUsageDocs},
      daily_service_cost:{...daily,sourceDocsUrl:apifyUsageDocs,scope:'resource'}}},
  {...base,id:'serpapi',name:'SerpApi',origin:'https://serpapi.com',docsUrl:searchDocs.serpapi,capabilities:['usage','quota','balance'],
    metrics:[['plan_price','money','gauge'],['monthly_search_limit','requests','limit'],['plan_searches_left','requests','gauge'],
      ['extra_credits','credits','balance'],['searches_left','requests','gauge'],['monthly_searches','requests','gauge'],
      ['hourly_searches','requests','gauge'],['last_hour_searches','requests','gauge'],['hourly_limit','requests','limit']],
    metadata:{extra_credits:gauge,plan_price:{grain:'monthly',semantic:'money',aggregation:'last'}}},
  {...base,id:'searchapi',name:'SearchApi',origin:'https://www.searchapi.io',docsUrl:searchDocs.searchapi,capabilities:['usage','quota','balance'],
    metrics:[['monthly_searches','requests','gauge'],['monthly_search_limit','requests','limit'],['remaining_credits','credits','balance'],
      ['searches_left','requests','gauge'],['hourly_searches','requests','gauge'],['hourly_limit','requests','limit']],
    metadata:{remaining_credits:gauge}},
  {...base,id:'scrapingbee',name:'ScrapingBee',origin:'https://app.scrapingbee.com',docsUrl:searchDocs.scrapingbee,capabilities:['usage','quota'],
    metrics:[['credits_used','credits','gauge'],['credit_limit','credits','limit'],['concurrent_requests','requests','gauge'],['concurrency_limit','requests','limit']]},
  {...base,id:'scrapingant',name:'ScrapingAnt',origin:'https://api.scrapingant.com',docsUrl:searchDocs.scrapingant,capabilities:['quota','balance'],
    metrics:[['remaining_credits','credits','balance'],['credit_limit','credits','limit']],metadata:{remaining_credits:gauge}},
  {...base,id:'scraperapi',name:'ScraperAPI',origin:'https://api.scraperapi.com',docsUrl:searchDocs.scraperapi,capabilities:['usage'],
    metrics:[['request_count','requests','gauge'],['failed_requests','requests','gauge'],['concurrent_requests','requests','gauge']]},
  {...base,id:'dataforseo',name:'DataForSEO',origin:'https://api.dataforseo.com',docsUrl:searchDocs.dataforseo,
    capabilities:['cost','usage','balance','quota'],auth:'basic',
    fields:[{id:'username',labelKey:'username',kind:'text',required:true},{id:'apiKey',labelKey:'apiKey',kind:'secret',required:true}],
    metrics:[['balance','money','balance'],['total_deposits','money','counter'],['daily_spend','money','cost'],
      ['minute_spend','money','gauge'],['daily_spend_limit','money','limit'],['minute_spend_limit','money','limit'],
      ['daily_requests','requests','gauge'],['minute_requests','requests','gauge'],
      ['daily_request_limit','requests','limit'],['minute_request_limit','requests','limit']],
    metadata:{daily_spend:{grain:'daily',aggregation:'last'}}},
  {...base,id:'serpex',name:'Serpex',origin:'https://api.serpex.dev',docsUrl:searchDocs.serpex,capabilities:['usage','balance'],
    metrics:[['remaining_credits','credits','balance'],['credits_used','credits','gauge'],['requests_7d','requests','gauge'],
      ['successful_7d','requests','gauge'],['failed_7d','requests','gauge'],['no_results_7d','requests','gauge']],
    metadata:{remaining_credits:gauge}},
  {...base,id:'brightdata',name:'Bright Data',origin:'https://api.brightdata.com',docsUrl:searchDocs.brightdata,scopes:['Finance'],
    capabilities:['usage','balance','quota','cost'],history:'day',resources:true,
    metrics:[['balance','money','balance'],['credit','money','balance'],['prepayment','money','gauge'],['pending_costs','money','gauge'],
      ['free_credit_limit','credits','limit'],['free_credits_used','credits','gauge'],['free_credits_left','credits','balance'],
      ['daily_cost','money','cost'],['daily_product_cost','money','cost']],
    metadata:{daily_cost:{...daily,sourceDocsUrl:brightCostsDocs},daily_product_cost:{...daily,scope:'resource',sourceDocsUrl:brightCostsDocs},
      free_credit_limit:{grain:'monthly',sourceDocsUrl:brightFreeDocs},free_credits_used:{grain:'monthly',sourceDocsUrl:brightFreeDocs},
      free_credits_left:{...gauge,sourceDocsUrl:brightFreeDocs}}}
]
