import type { ProviderDefinition, ProviderMetric, ProviderMetricMetadata } from '../../src/provider-registration.ts'

const key = {auth:'api_key',category:'ai',risk:'broad'} as const
const gauge = {semantic:'gauge',aggregation:'last',grain:'instant',scope:'account'} as const
const monthly = {grain:'monthly',scope:'account',aggregation:'last'} as const
const historicalMonth = {...monthly,history:true} as const
const veniceUsageDocs = 'https://docs.venice.ai/api-reference/endpoint/billing/usage-analytics'
const veniceLedgerDocs = 'https://docs.venice.ai/api-reference/endpoint/billing/usage-history'
const veniceModelKeys = ['daily_model','daily_model_breakdown','daily_key'] as const
const veniceDetails = veniceModelKeys.flatMap((key):ProviderMetric[] => [
  [key+'_usd','money','gauge'],[key+'_diem','diem','period_total'],[key+'_quantity','units','period_total']
])
const veniceSettlement:ProviderMetric[] = [['daily_ledger_usd_debits','money','gauge'],['daily_ledger_diem_debits','diem','period_total'],
  ['daily_ledger_bundled_debits','money','gauge'],['daily_ledger_earned_debits','money','gauge']]
const novitaBillDocs = 'https://novita.ai/docs/api-reference/basic-query-monthly-bill'
const nanoQuotaDocs = 'https://docs.nano-gpt.com/api-reference/endpoint/subscription-usage'
export const tavilyOperations = ['search','extract','crawl','map','research'] as const
export const nanoQuotas = [
  ['dailyInputTokens','daily_input_tokens','tokens'],['weeklyInputTokens','weekly_input_tokens','tokens'],
  ['dailyImages','daily_images','count'],['tokens','trial_tokens','tokens']
] as const
export const novitaBillFields = [
  ['totalAmountDecimal','totalAmount','invoice_payable',4],
  ['originAmountDecimal','originTotalAmount','invoice_original',4],
  ['cashPayAmountDecimal','cashPayAmount','invoice_cash_paid',4],
  ['voucherPayAmountDecimal','voucherPayAmount','invoice_vouchers',4],
  ['debtAmountDecimal','debtAmount','invoice_debt',4],
  ['repaidAmountDecimal','repaidAmount','invoice_repaid',4],
  ['taxAmountDecimal','taxAmount','invoice_tax',2],
  ['grossAmountDecimal','grossAmount','invoice_gross',2]
] as const

const nanoQuotaMetrics = nanoQuotas.flatMap(([,id,unit]): ProviderMetric[] => [
  [id + '_used',unit,'gauge'],[id + '_remaining',unit,'gauge'],[id + '_limit',unit,'limit']
])
const tavilyMetrics: ProviderMetric[] = [
  ['plan_used','credits','gauge'],['plan_limit','credits','limit'],['paygo_used','credits','gauge'],
  ['paygo_limit','credits','limit'],...tavilyOperations.map((op): ProviderMetric => [op + '_credits','credits','gauge'])
]
function describe(metrics: readonly ProviderMetric[], metadata: ProviderMetricMetadata) {
  return Object.fromEntries(metrics.map(([id]) => [id,metadata]))
}

export const aiDefinitions: readonly ProviderDefinition[] = [
  {...key,id:'aimlapi',name:'AI/ML API',origin:'https://api.aimlapi.com',
    docsUrl:'https://docs.aimlapi.com/api-references/service-endpoints/account-balance',risk:'read_only',
    scopes:['GET /v1/billing/balance'],capabilities:['balance'],
    metrics:[['balance_credits','credits','balance'],['low_balance_threshold','credits','gauge']],
    metadata:{balance_credits:gauge}},
  {...key,id:'venice',name:'Venice',origin:'https://api.venice.ai',
    docsUrl:'https://docs.venice.ai/api-reference/endpoint/billing/balance',scopes:['Admin'],
    capabilities:['balance','cost','quota','usage'],history:'day',maxRequests:10,resources:true,
    metrics:[['usd_balance','money','balance'],['diem_balance','diem','balance'],['diem_allocation','diem','limit'],
      ['bundled_credits','money','balance'],['earned_credits','money','balance'],
      ['daily_usd_cost','money','cost'],['daily_diem_used','diem','period_total'],...veniceDetails,...veniceSettlement],
    metadata:{
      ...Object.fromEntries(['usd_balance','diem_balance','diem_allocation','bundled_credits','earned_credits'].map(key => [key,
        {...gauge,sourceDocsUrl:'https://docs.venice.ai/api-reference/endpoint/billing/balance'}])),
      daily_usd_cost:{grain:'daily',aggregation:'sum',scope:'account',history:true,sourceDocsUrl:veniceUsageDocs},
      daily_diem_used:{grain:'daily',aggregation:'sum',scope:'account',history:true,sourceDocsUrl:veniceUsageDocs},
      ...describe(veniceDetails,{grain:'daily',aggregation:'none',scope:'resource',history:true,sourceDocsUrl:veniceUsageDocs}),
      ...describe(veniceSettlement,{grain:'daily',aggregation:'none',scope:'account',history:true,sourceDocsUrl:veniceLedgerDocs})
    }},
  {...key,id:'tavily',name:'Tavily',origin:'https://api.tavily.com',
    docsUrl:'https://docs.tavily.com/documentation/api-reference/endpoint/usage',capabilities:['usage','quota'],
    metrics:tavilyMetrics,metadata:describe(tavilyMetrics,monthly)},
  {...key,id:'firecrawl',name:'Firecrawl',origin:'https://api.firecrawl.dev',
    docsUrl:'https://docs.firecrawl.dev/api-reference/endpoint/credit-usage',capabilities:['balance','quota','usage'],history:'month',
    metrics:[['remaining_credits','credits','balance'],['plan_credits','credits','limit'],['period_usage','credits','period_total']],
    metadata:{remaining_credits:gauge,period_usage:{...historicalMonth,aggregation:'sum',
      sourceDocsUrl:'https://docs.firecrawl.dev/api-reference/endpoint/credit-usage-historical'}}},
  {...key,id:'novita',name:'Novita AI',origin:'https://api.novita.ai',
    docsUrl:'https://novita.ai/docs/api-reference/basic-get-user-balance',capabilities:['balance','quota','cost'],history:'month',
    metrics:[['available_balance','money','balance'],['cash_balance','money','balance'],['credit_limit','money','limit'],
      ['pending_charges','money','gauge'],['outstanding_invoices','money','gauge'],
      ...novitaBillFields.map(([, ,id]): ProviderMetric => [id,'money',id === 'invoice_payable' ? 'cost' : 'gauge'])],
    metadata:Object.fromEntries(novitaBillFields.map(([, ,id]) => [id,{...historicalMonth,semantic:'money',sourceDocsUrl:novitaBillDocs}]))},
  {...key,id:'siliconflow',name:'SiliconFlow',origin:'https://api.siliconflow.com',
    docsUrl:'https://docs.siliconflow.com/en/api-reference/userinfo/get-user-info',capabilities:['balance'],
    metrics:[['total_balance','money','balance'],['charge_balance','money','balance'],['credit_balance','money','balance']]},
  {...key,id:'nanogpt',name:'NanoGPT',origin:'https://api.nano-gpt.com',
    docsUrl:'https://docs.nano-gpt.com/api-reference/endpoint/check-balance',capabilities:['balance','quota','usage'],
    metrics:[['usd_balance','money','balance'],['nano_balance','units','balance'],...nanoQuotaMetrics],
    metadata:{nano_balance:gauge,...describe(nanoQuotaMetrics,{...gauge,sourceDocsUrl:nanoQuotaDocs})}}
]
