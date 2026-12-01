import {chargebackIds} from './chargeback.ts'
import type {ProviderDefinition,ProviderMetric,ProviderMetricMetadata} from '../src/provider-registration.ts'
import {inferenceIds,invoiceFields,priceFields} from './adapter.ts'

const docs='https://docs.aircloud.dev/'
const metrics:ProviderMetric[]=[
  ['available_balance','money','balance'],['ledger_balance','money','balance'],['unposted_usage_cost','money','gauge'],
  ['daily_cost','money','cost'],['daily_billable_seconds','seconds','period_total'],['daily_usage_records','count','period_total'],
  ['month_accrued_amount','money','gauge'],['projected_remaining','money','gauge'],['predicted_total','money','gauge'],
  ['hourly_burn_rate','money_per_hour','gauge'],['active_lease_count','count','gauge'],
  ...invoiceFields.map((field):ProviderMetric=>['invoice_'+field,'money','gauge']),['transaction_amount','money','gauge'],
  ...priceFields.map(([,id]):ProviderMetric=>[id,'money_per_unit','gauge']),
  ...chargebackIds.map((id):ProviderMetric=>[id,id.endsWith('spend') ? 'money' : id.endsWith('requests') ? 'requests' : 'tokens',id.endsWith('spend')?'gauge':'period_total']),
  ...inferenceIds.map((id):ProviderMetric=>[id,id.endsWith('requests')?'requests':'tokens','gauge'])
]
function meta(key:string):ProviderMetricMetadata {
  if (key.startsWith('daily_inference_')) return {grain:'daily',scope:'resource',aggregation:'none',history:true,sourceDocsUrl:docs+'governance/usage-attribution'}
  if (key.startsWith('daily_')) return {grain:'daily',scope:'account',aggregation:'sum',history:true,sourceDocsUrl:docs+'billing-get-usage-summary'}
  const resource=key.startsWith('invoice_') || key==='transaction_amount' || key.startsWith('realtime_') ||
    key.startsWith('inference_model_') || key.startsWith('inference_project_')
  const page=key.startsWith('invoice_') ? 'billing-list-invoices' : key==='transaction_amount' ? 'billing-list-transactions' :
    key.startsWith('realtime_') ? 'inference-pricing-list-current-prices' : key.startsWith('inference_') ? 'inference-get-usage' :
    ['available_balance','ledger_balance','unposted_usage_cost'].includes(key) ? 'billing-get-balance' : 'billing-get-usage-forecast'
  return {scope:resource ? 'resource':'account',grain:key.startsWith('invoice_')?'unknown':'instant',
    aggregation:'last',sourceDocsUrl:docs+page}
}
export const aircloudDefinition:ProviderDefinition={
  id:'aircloud',name:'Aircloud',category:'cloud',origin:'https://plane.aircloud.dev',docsUrl:docs+'account/billing',
  auth:'api_key',risk:'broad',scopes:['Organization-scoped key','usage:read for inference usage'],capabilities:['balance','cost','usage'],
  history:'day',resources:true,maxRequests:16,fields:[{id:'apiKey',labelKey:'apiKey',kind:'secret',required:true},
    {id:'billingAccountUuid',labelKey:'billingAccountUuid',kind:'text',required:true}],
  metrics,metadata:Object.fromEntries(metrics.map(([key])=>[key,meta(key)]))
}
