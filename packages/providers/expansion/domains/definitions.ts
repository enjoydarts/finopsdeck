import type {ProviderDefinition,ProviderMetric} from '../../src/provider-registration.ts'

const apiKey = {id:'apiKey',labelKey:'apiKey',kind:'secret',required:true} as const
const org = {id:'organizationId',labelKey:'organizationId',kind:'text',required:true} as const
const billingCurrency = {id:'billingCurrency',labelKey:'billingCurrency',kind:'text',required:true} as const
const daily = {grain:'daily',scope:'account',history:true,aggregation:'none'} as const
const balance = ['account_balance','money','balance'] as const
export const dnsimpleFinancialMetrics: readonly ProviderMetric[] = [
  ['daily_issued_charges','money','gauge'],['daily_collected_charges','money','gauge'],
  ['daily_outstanding','money','gauge'],['daily_refunded_charges','count','period_total'],
  ['daily_product_charges','money','gauge'],['invoice_issued_amount','money','cost'],
  ['invoice_wallet_paid','money','gauge'],['invoice_refunded','count','gauge']
]

export const domainDefinitions: readonly ProviderDefinition[] = [
  {
    id:'dynadot',name:'Dynadot',category:'platform',origin:'https://api.dynadot.com',
    docsUrl:'https://www.dynadot.com/domain/api-commands',auth:'api_key',risk:'broad',capabilities:['balance'],
    metrics:[balance]
  },
  {
    id:'namesilo',name:'NameSilo',category:'platform',origin:'https://www.namesilo.com',
    docsUrl:'https://www.namesilo.com/api-reference/pages?uid=account/get-account-balance',auth:'api_key',risk:'broad',
    capabilities:['balance'],fields:[apiKey,billingCurrency],metrics:[balance]
  },
  {
    id:'gandi',name:'Gandi',category:'platform',origin:'https://api.gandi.net',
    docsUrl:'https://api.gandi.net/docs/billing/',auth:'api_token',risk:'broad',capabilities:['balance','usage'],resources:true,maxRequests:10,
    scopes:['View billing admin','View organization (automatic discovery)','See and renew domain names (optional)'],
    fields:[{...org,required:false},apiKey,{...billingCurrency,required:false}],
    metrics:[balance,['prepaid_warning_threshold','money','gauge'],['rolling_12_month_purchases','money','gauge'],
      ['uninvoiced_term_orders','money','gauge'],['prepaid_monthly_invoice','count','gauge'],['price_grid','count','gauge'],
      ['domain_count','count','gauge'],['domain_autorenew_count','count','gauge'],['domain_autorenew_enabled','count','gauge'],
      ['domain_days_until_registry_expiry','days','gauge']],
    metadata:{
      ...Object.fromEntries(['account_balance','prepaid_warning_threshold','rolling_12_month_purchases','uninvoiced_term_orders','prepaid_monthly_invoice','price_grid'].map(key=>
        [key,{grain:'instant',scope:key==='price_grid'?'resource':'account',aggregation:'last',sourceDocsUrl:'https://api.gandi.net/docs/billing/'}])),
      ...Object.fromEntries(['domain_count','domain_autorenew_count','domain_autorenew_enabled','domain_days_until_registry_expiry'].map(key=>
        [key,{grain:'instant',scope:['domain_count','domain_autorenew_count'].includes(key)?'unknown':'resource',aggregation:'last',sourceDocsUrl:'https://api.gandi.net/docs/domains/'}]))
    }
  },
  {
    id:'dnsimple',name:'DNSimple',category:'platform',origin:'https://api.dnsimple.com',
    docsUrl:'https://developer.dnsimple.com/v2/billing-charges/',auth:'api_token',risk:'broad',
    capabilities:['cost','usage'],history:'day',resources:true,maxRequests:12,
    scopes:['Billing: Read-only','Domains: Read-only (optional)','Zones: Read-only (optional)'],
    fields:[org,apiKey,billingCurrency],
    metrics:[...dnsimpleFinancialMetrics,['domain_count','count','gauge'],['zone_count','count','gauge'],
      ['daily_dns_queries','requests','period_total'],['daily_zone_queries','requests','period_total']],
    metadata:{
      ...Object.fromEntries(dnsimpleFinancialMetrics.map(([id,unit]) => [id,{
        ...daily,scope:id.startsWith('invoice_') ? 'resource' : 'account',
        ...(unit === 'money' ? {semantic:'money'} : {})
      }])),
      daily_outstanding:{...daily,semantic:'money',history:false},
      daily_product_charges:{...daily,scope:'resource',semantic:'money'},
      domain_count:{grain:'instant',scope:'unknown',aggregation:'last',sourceDocsUrl:'https://developer.dnsimple.com/v2/domains/'},
      zone_count:{grain:'instant',scope:'unknown',aggregation:'last',sourceDocsUrl:'https://developer.dnsimple.com/v2/zones/'},
      daily_dns_queries:{...daily,aggregation:'sum',sourceDocsUrl:'https://developer.dnsimple.com/v2/dns-analytics/'},
      daily_zone_queries:{...daily,scope:'resource',aggregation:'sum',sourceDocsUrl:'https://developer.dnsimple.com/v2/dns-analytics/'}
    }
  }
]
