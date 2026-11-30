import type {ProviderDefinition,ProviderMetric} from '../../src/provider-registration.ts'

const apiKey = {id:'apiKey',labelKey:'apiKey',kind:'secret',required:true} as const
const org = {id:'organizationId',labelKey:'organizationId',kind:'text',required:true} as const
const billingCurrency = {id:'billingCurrency',labelKey:'billingCurrency',kind:'text',required:true} as const
const daily = {grain:'daily',scope:'account',history:true,aggregation:'sum'} as const
const balance = ['account_balance','money','balance'] as const
export const dnsimpleFinancialMetrics: readonly ProviderMetric[] = [
  ['daily_issued_charges','money','cost'],['daily_collected_charges','money','gauge'],
  ['daily_outstanding','money','gauge'],['daily_refunded_charges','count','period_total'],
  ['daily_product_charges','money','cost']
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
    docsUrl:'https://api.gandi.net/docs/billing/',auth:'api_token',risk:'read_only',capabilities:['balance','cost'],
    scopes:['Billing information read'],fields:[org,apiKey,{...billingCurrency,required:false}],
    metrics:[balance,['prepaid_warning_threshold','money','gauge'],['annual_purchases','money','gauge'],['outstanding_orders','money','cost']]
  },
  {
    id:'dnsimple',name:'DNSimple',category:'platform',origin:'https://api.dnsimple.com',
    docsUrl:'https://developer.dnsimple.com/v2/billing-charges/',auth:'api_token',risk:'broad',
    capabilities:['cost','usage'],history:'day',resources:true,maxRequests:3,
    fields:[org,apiKey,billingCurrency],
    metrics:[...dnsimpleFinancialMetrics,['domain_count','count','gauge'],['zone_count','count','gauge']],
    metadata:{
      ...Object.fromEntries(dnsimpleFinancialMetrics.map(([id,,kind]) => [id,{
        ...daily,aggregation:kind === 'gauge' ? 'last' : 'sum'
      }])),
      daily_product_charges:{...daily,scope:'resource'}
    }
  }
]
