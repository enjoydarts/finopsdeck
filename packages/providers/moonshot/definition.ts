import type {ProviderDefinition,ProviderMetric,ProviderMetricMetadata} from '../src/provider-registration.ts'

export const moonshotDocs='https://platform.kimi.ai/docs/admin-api/overview'
const balanceDocs='https://platform.kimi.ai/docs/api/balance'
const accountDocs='https://platform.kimi.ai/docs/admin-api/billing-account'
const billDocs='https://platform.kimi.ai/docs/admin-api/billing-daily-bills'
const productDocs='https://platform.kimi.ai/docs/admin-api/billing-product-bills'
const usageDocs='https://platform.kimi.ai/docs/admin-api/usage'
const ratesDocs='https://platform.kimi.ai/docs/admin-api/rate-limits'
const projectDocs='https://platform.kimi.ai/docs/admin-api/project-spend-limits'
export const counters=[
 ['prompt_tokens','prompt_tokens'],['completion_tokens','completion_tokens'],['cached_tokens','cached_tokens'],
 ['cache_write_5m_tokens','cache_write_5m_tokens'],['cache_write_1h_tokens','cache_write_1h_tokens'],['request_count','requests']
] as const
export const projectCaps=['daily','monthly','total'] as const
const families:ProviderMetric[]=[
 ['available_balance','money','balance'],['cash_balance','money','balance'],['voucher_balance','money','balance'],
 ['admin_available_balance','money','balance'],['cumulative_consumption','money','gauge'],['cumulative_recharges','money','gauge'],['cumulative_vouchers','money','gauge'],
 ['daily_billed_fee','money','cost'],['daily_recharge_deduction','money','gauge'],['daily_voucher_deduction','money','gauge'],
 ['daily_product_fee','money','gauge'],['daily_product_recharge_deduction','money','gauge'],['daily_product_voucher_deduction','money','gauge'],
 ['max_concurrency','count','limit'],['max_requests_per_minute','requests_per_minute','limit'],
 ['max_token_per_minute','tokens','limit'],['max_token_per_day','tokens','limit'],
 ...projectCaps.map((k):ProviderMetric=>['project_'+k+'_spend_limit','money','limit']),
 ...['daily_','project_daily_','project_model_daily_'].flatMap(p=>counters.map(([field,key]):ProviderMetric=>
   [p+key,field==='request_count'?'requests':'tokens','period_total']))
]
function metadata(key:string):ProviderMetricMetadata{
 if(key.startsWith('daily_product_'))return {grain:'daily',scope:'resource',semantic:'money',aggregation:'none',history:true,sourceDocsUrl:productDocs}
 if(counters.some(([,field])=>key.endsWith('daily_'+field))){
  return {grain:'daily',scope:key.startsWith('project_')?'resource':'account',semantic:'delta',aggregation:'sum',history:true,sourceDocsUrl:usageDocs}
 }
 if(['daily_billed_fee','daily_recharge_deduction','daily_voucher_deduction'].includes(key))
  return {grain:'daily',scope:'account',semantic:key==='daily_billed_fee'?'money':'delta',aggregation:'sum',history:true,sourceDocsUrl:billDocs}
 const scope=key.startsWith('project_')?'resource':'account'
 const sourceDocsUrl=scope==='resource'?projectDocs:key.startsWith('max_')?ratesDocs:
  key==='admin_available_balance'||key.startsWith('cumulative_')?accountDocs:balanceDocs
 return {scope,grain:'instant',semantic:'gauge',aggregation:'last',sourceDocsUrl}
}
export const moonshotDefinition:ProviderDefinition={
 id:'moonshot',name:'Moonshot AI / Kimi',category:'ai',docsUrl:moonshotDocs,origin:['https://api.moonshot.ai','https://api.moonshot.cn'],
 auth:'api_key',risk:'broad',scopes:['Admin Key: billing:read and optional org:read; or an inference API key for balance'],
 fields:[{id:'apiKey',kind:'secret',labelKey:'apiKey',required:true},{id:'region',kind:'text',labelKey:'region',required:false}],
 capabilities:['usage','quota','cost','balance'],history:'day',resources:true,maxRequests:11,
 metrics:families,metadata:Object.fromEntries(families.map(([key])=>[key,metadata(key)]))
}
