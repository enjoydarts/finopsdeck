import type {ProviderDefinition,ProviderMetric} from '../src/provider-registration.ts'
import {subKeys,grantKeys,invoiceFields,invoiceStates,llmFields,routingFields,walletFields} from './data.ts'
const cloud='https://github.com/hanzoai/cloud/blob/4eb4b8ecb8238943335fa3ffe22179f9c8142f1b/apps/'
export const hanzoDocs=cloud+'billing/billing.go'
const metrics:ProviderMetric[]=[
 ...walletFields.map(([,key]):ProviderMetric=>[key,'money',['amount_due','credit_line_remaining','credit_line_limit'].includes(key)?'gauge':'balance']),
 ['daily_reported_spend','money','cost'],['daily_product_spend','money','gauge'],['daily_product_debits','count','period_total'],
 ...llmFields.map(([f,key]):ProviderMetric=>[key,f.endsWith('Cents')?'money':f==='models'?'count':f==='requests'?'requests':'tokens',f.endsWith('Cents')||f==='models'?'gauge':'period_total']),
 ...routingFields.map(([f,key]):ProviderMetric=>[key,f==='accounts'?'count':f==='requests'?'requests':f==='costCents'?'money':'tokens','gauge']),
 ['cap_threshold','money','gauge'],['cap_rate_limit','requests_per_minute','limit'],['cap_enforcing','count','gauge'],['cap_warning_percent','percent','gauge'],
 ...subKeys.map((key):ProviderMetric=>[key,/amount|price|period_paid/.test(key)?'money':'count','gauge']),
 ['spendable_credit_balance','money','balance'],
 ...grantKeys.map((key):ProviderMetric=>[key,key==='grant_amount'||key==='grant_remaining'?'money':'count','gauge']),
 ...invoiceFields.map(([,key]):ProviderMetric=>[key,'money','gauge']),
 ...invoiceStates.map((s):ProviderMetric=>['invoice_status_'+s,'count','gauge'])
]
export const hanzoDefinition:ProviderDefinition={
 id:'hanzo',category:'cloud',name:'Hanzo',origin:'https://api.hanzo.ai',auth:'api_key',risk:'read_only',scopes:['read:billing','read:usage'],
 docsUrl:hanzoDocs,capabilities:['balance','usage','cost','quota','subscription'],history:'day',resources:true,maxRequests:13,metrics,
 metadata:Object.fromEntries(metrics.map(([key,unit,kind])=>{
  const daily=key.startsWith('daily_'),invoice=key.startsWith('invoice_'),grant=key.startsWith('grant_'),routed=key.startsWith('routed_'),llm=key.startsWith('daily_llm_')
  return [key,{grain:daily?'daily':invoice?'unknown':'instant',scope:invoice||grant||routed||key.startsWith('daily_product_')||key.startsWith('cap_')||key.startsWith('subscription_')?'resource':'account',
   aggregation:kind==='period_total'||kind==='cost'?'sum':invoice?'none':'last',history:daily,
   semantic:unit==='money'?'money':kind==='period_total'?'delta':'gauge',
   sourceDocsUrl:cloud+(key.startsWith('cap_')?'billing/alerts.go':key.startsWith('subscription_')?'billing/subscriptions.go':llm?'usage/usage.go':invoice?'billing/invoices.go':grant||key==='spendable_credit_balance'?'billing/credits.go':
    routed?'billing/usage_accounts.go':daily?'billing/usage_coresident.go':'billing/ledger.go')}]
 }))
}
