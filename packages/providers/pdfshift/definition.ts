import type {ProviderDefinition,ProviderMetric} from '../src/provider-registration.ts'

const docs='https://docs.pdfshift.io/api-reference/'
export const families={
 credits:['used_credits','base_allowance','effective_limit','remaining_credits'],
 account:['plan_credits','plan_yearly','hard_credit_limit'],
 pricing:['catalog_plan_credits','catalog_period_price'],invoices:['invoice_count','invoice_document'],templates:['template_count'],
 logs:['daily_logged_requests','daily_sandbox_requests','daily_logged_errors','daily_production_log_credits',
  'daily_production_duration_ms','daily_sandbox_duration_ms','daily_production_output_bytes','daily_sandbox_output_bytes']
} as const
export const sourceDocs={credits:docs+'credits/credits-usage',account:docs+'account/account-details',pricing:docs+'credits/pricing-list',
 invoices:docs+'invoices-list',templates:docs+'templates/list-templates',logs:docs+'logs/list-recent-logs'}
const metrics:ProviderMetric[]=[['used_credits','credits','gauge'],['base_allowance','credits','limit'],['effective_limit','credits','limit'],
 ['remaining_credits','credits','balance'],['plan_credits','credits','limit'],['plan_yearly','count','gauge'],['hard_credit_limit','credits','limit'],
 ['catalog_plan_credits','credits','gauge'],
 ['catalog_period_price','money','gauge'],['invoice_count','count','gauge'],['invoice_document','count','gauge'],['template_count','count','gauge'],
 ['daily_logged_requests','requests','period_total'],['daily_sandbox_requests','requests','period_total'],['daily_logged_errors','requests','period_total'],
 ['daily_production_log_credits','credits','period_total'],['daily_production_duration_ms','ms','period_total'],['daily_sandbox_duration_ms','ms','period_total'],
 ['daily_production_output_bytes','bytes','period_total'],['daily_sandbox_output_bytes','bytes','period_total']]
export const pdfshiftDefinition:ProviderDefinition={
 id:'pdfshift',name:'PDFShift',category:'developer_tools',origin:'https://api.pdfshift.io',docsUrl:sourceDocs.credits,auth:'api_key',risk:'broad',
 scopes:['Account API key from the PDFShift dashboard'],fields:[{id:'apiKey',labelKey:'apiKey',kind:'secret',required:true}],
 capabilities:['usage','balance','quota','subscription'],resources:true,maxRequests:10,history:'day',metrics,
 metadata:Object.fromEntries(Object.entries(families).flatMap(([family,ids])=>ids.map(id=>[id,{
  scope:family==='pricing'||id==='invoice_document'?'resource':'account',grain:family==='logs'?'daily':'instant',
  aggregation:family==='logs'?'sum':'last',semantic:family==='logs'?'delta':id==='used_credits'?'cumulative':'gauge',
  history:family==='logs',sourceDocsUrl:sourceDocs[family as keyof typeof sourceDocs]}])))
}
