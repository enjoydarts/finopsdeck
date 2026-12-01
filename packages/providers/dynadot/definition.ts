import type {ProviderDefinition,ProviderMetric,ProviderMetricMetadata} from '../src/provider-registration.ts'

const docs='https://www.dynadot.com/domain/api-commands'
export const dynadotSources={balance:'dynadot-balance',tier:'dynadot-tier',domains:'dynadot-domains',orders:'dynadot-orders',amounts:'dynadot-order-amounts'} as const
export const families={
 balance:[['account_balance','money','balance']],
 tier:[['price_level','count','gauge'],['tier_api_requests_per_minute','requests_per_minute','gauge'],['tier_api_threads','count','gauge']],
 domains:[['listed_domains','count','gauge'],['active_domains','count','gauge'],['moved_domains','count','gauge'],
  ['domain_active','count','gauge'],['domain_locked','count','gauge'],['domain_on_hold','count','gauge'],['domain_disabled','count','gauge'],
  ['domain_days_to_expiry','days','gauge']],
 orders:[['order_status','count','gauge'],['order_item_count','count','gauge']],amounts:[['order_reported_total','money','gauge'],['order_reported_paid','money','gauge']]
} as const satisfies Record<string,readonly ProviderMetric[]>
const refs={balance:'get_account_balance',tier:'tld_price',domains:'list_domain',orders:'order_list',amounts:'order_list'}
function metadata(family:keyof typeof families,key:string):ProviderMetricMetadata{
 const documentedOrder=family==='orders'||family==='amounts'
 const account=family==='balance'||family==='tier'||key.endsWith('_domains')
 return {scope:account?'account':'resource',semantic:'gauge',grain:documentedOrder?'daily':'instant',aggregation:'last',
  sourceDocsUrl:docs+'#'+refs[family],...(documentedOrder?{history:true}:{})}
}
export const dynadotDefinition:ProviderDefinition={id:'dynadot',name:'Dynadot',category:'platform',origin:'https://api.dynadot.com',
 docsUrl:docs,auth:'api_key',risk:'broad',capabilities:['balance','usage','subscription'],resources:true,history:'day',maxRequests:12,
 scopes:['Production API key for get_account_balance, tld_price, list_domain and order_list'],
 metrics:Object.values(families).flat(),metadata:Object.fromEntries(Object.entries(families).flatMap(([f,metrics])=>metrics.map(([key])=>[key,metadata(f as keyof typeof families,key)])))}
