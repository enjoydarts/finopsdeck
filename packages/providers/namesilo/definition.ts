import type {ProviderDefinition,ProviderMetric,ProviderMetricMetadata} from '../src/provider-registration.ts'

const base='https://www.namesilo.com/api-reference/pages?uid='
const metrics:ProviderMetric[]=[
 ['account_balance','money','balance'],['active_domains','count','gauge'],['active_portfolios','count','gauge'],
 ['expiring_domains_100_days','count','gauge'],['daily_order_count','count','period_total'],
 ['daily_gross_order_amount','money','gauge'],['order_reported_credit_line_count','count','gauge'],
 ['order_reported_credit_amount','money','gauge']
]
const pages:Record<string,string>={account_balance:'account/get-account-balance',active_domains:'domains/list-domains',
 active_portfolios:'portfolio/portfolio-list',expiring_domains_100_days:'account/count-expiring-domains'}
function metadata(id:string):ProviderMetricMetadata{
 const credits=id.startsWith('order_'),daily=credits||id.startsWith('daily_')
 return {scope:credits?'resource':'account',grain:daily?'daily':'instant',history:daily,
  aggregation:id==='daily_order_count'?'sum':daily?'none':'last',sourceDocsUrl:base+(pages[id]??(credits?'account/order-details':'account/list-orders'))}
}
export const nameSiloDefinition:ProviderDefinition={
 id:'namesilo',name:'NameSilo',category:'platform',origin:'https://www.namesilo.com',auth:'api_key',risk:'broad',
 docsUrl:base+pages.account_balance,fields:[{id:'apiKey',kind:'secret',labelKey:'apiKey',required:true},
  {id:'orderCurrency',kind:'text',labelKey:'orderCurrency',required:false}],
 scopes:['Account API key issued in API Manager'],capabilities:['balance','usage'],history:'day',resources:true,maxRequests:10,
 metrics,metadata:Object.fromEntries(metrics.map(([id])=>[id,metadata(id)]))
}
