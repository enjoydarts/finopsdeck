import type {ProviderDefinition,ProviderMetricMetadata} from '../src/provider-registration.ts'

const docs='https://betterstack.com/docs/uptime/api/usage/'
const date=(page:string,scope:'account'|'resource'):ProviderMetricMetadata=>({scope,grain:'daily',history:true,aggregation:'none',sourceDocsUrl:docs+page+'/'})
const price:ProviderMetricMetadata={scope:'resource',grain:'instant',aggregation:'last',sourceDocsUrl:docs+'pricing/'}
export const betterstackDefinition:ProviderDefinition={
  id:'betterstack',name:'Better Stack',category:'developer_tools',origin:'https://betterstack.com',
  docsUrl:docs+'overview/',auth:'api_token',risk:'broad',scopes:['Read-only global API token'],
  capabilities:['cost','usage','quota'],maxRequests:16,history:'day',resources:true,
  metrics:[['previous_day_log_bytes','bytes','period_total'],['previous_day_account_cost','money','cost'],
    ['previous_day_product_cost','money','cost'],['previous_day_log_source_bytes','bytes','period_total'],
    ['previous_day_item_quantity','units','gauge'],['previous_day_item_cost','money','gauge'],
    ['included_quantity','units','limit'],['included_spend','money','limit'],['plan_price','money','gauge'],['price_quantity','units','gauge']],
  metadata:{previous_day_log_bytes:date('per-product','account'),previous_day_account_cost:date('overview','account'),
    previous_day_product_cost:date('overview','resource'),previous_day_log_source_bytes:date('per-product','resource'),
    previous_day_item_quantity:date('per-product','resource'),previous_day_item_cost:date('per-product','resource'),
    included_quantity:price,included_spend:price,plan_price:price,price_quantity:price}
}
