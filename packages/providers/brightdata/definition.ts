import {brightDataCostViews} from '../../plugin-sdk/src/brightdata-usage.ts'
import type {ProviderDefinition,ProviderMetric,ProviderMetricMetadata} from '../src/provider-registration.ts'

const docs='https://docs.brightdata.com/api-reference/account-management-api/'
const balance=docs+'Get_total_balance_through_API'
const free=docs+'Get_free_tier_credits'
const cost=docs+'Export_cost_breakdown'
const pricing=docs+'Get_pricing_plans'
const recharge=docs+'Get_auto_recharge_settings'
const priceKeys=['regular_recharge_available','regular_recharge_enabled','dataset_recharge_available','dataset_recharge_enabled'] as const
const rechargeAmounts=['recharge_amount','recharge_threshold','recharge_minimum','recharge_maximum'] as const
const meta=(sourceDocsUrl:string,scope:'account'|'resource'='account',grain:ProviderMetricMetadata['grain']='instant'):ProviderMetricMetadata=>
  ({scope,grain,aggregation:'last',sourceDocsUrl})
export const brightdataDefinition:ProviderDefinition={
  id:'brightdata',name:'Bright Data',category:'developer_tools',auth:'api_key',risk:'broad',scopes:['Finance'],
  origin:'https://api.brightdata.com',docsUrl:balance,capabilities:['usage','balance','quota','cost','subscription'],
  resources:true,history:'day',maxRequests:13,
  metrics:[['balance','money','balance'],['credit','money','balance'],['prepayment','money','gauge'],['pending_costs','money','gauge'],
    ['free_tier_enabled','count','gauge'],['free_credit_limit','credits','limit'],['free_credits_used','credits','gauge'],['free_credits_left','credits','balance'],
    ['daily_cost','money','cost'],...brightDataCostViews.map(([view,key]):ProviderMetric=>[key,'money',view==='products'?'cost':'gauge']),
    ['plan_monthly_commitment','money','gauge'],['plan_unit_price','money_per_unit','gauge'],
    ...priceKeys.map((k):ProviderMetric=>[k,'count','gauge']),...rechargeAmounts.map((k):ProviderMetric=>[k,'money','gauge'])],
  metadata:{...Object.fromEntries(['balance','credit','prepayment','pending_costs'].map(k=>[k,meta(balance)])),
    ...Object.fromEntries(['free_credit_limit','free_credits_used','free_credits_left'].map(k=>[k,meta(free,'account','monthly')])),
    free_tier_enabled:meta(free),daily_cost:{grain:'daily',history:true,aggregation:'sum',scope:'account',semantic:'money',sourceDocsUrl:cost},
    ...Object.fromEntries(brightDataCostViews.map(([,key])=>[key,{grain:'daily',history:true,aggregation:'none',scope:'resource',semantic:'money',sourceDocsUrl:cost}])),
    plan_monthly_commitment:meta(pricing,'resource','monthly'),plan_unit_price:meta(pricing,'resource'),
    ...Object.fromEntries([...rechargeAmounts,...priceKeys].map(k=>[k,meta(recharge)]))}
}
