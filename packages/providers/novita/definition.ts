import type {ProviderDefinition,ProviderMetric,ProviderMetricMetadata} from '../src/provider-registration.ts'

const docs = 'https://docs.novita.ai/api-reference/'
export const balanceFields = [
  ['availableBalance','available_balance'],['cashBalance','cash_balance'],['creditLimit','credit_limit'],
  ['pendingCharges','pending_charges'],['outstandingInvoices','outstanding_invoices']
] as const
export const invoiceFields = [
  ['totalAmountDecimal','totalAmount','invoice_payable',4],
  ['originAmountDecimal','originTotalAmount','invoice_original',4],
  ['cashPayAmountDecimal','cashPayAmount','invoice_cash_paid',4],
  ['voucherPayAmountDecimal','voucherPayAmount','invoice_vouchers',4],
  ['debtAmountDecimal','debtAmount','invoice_debt',4],
  ['repaidAmountDecimal','repaidAmount','invoice_repaid',4],
  ['taxAmountDecimal','taxAmount','invoice_tax',2],
  ['grossAmountDecimal','grossAmount','invoice_gross',2]
] as const
export const llmFields = [
  ['billNum0','monthly_llm_input_tokens'],['billNum1','monthly_llm_output_tokens'],
  ['billNum2','monthly_llm_cache_read_tokens'],['billNum3','monthly_llm_cache_write_5m_tokens'],
  ['billNum5','monthly_llm_cache_write_1h_tokens'],['requestCount','monthly_llm_requests']
] as const
export const transactionTypes = ['recharge','refund','consume'] as const
export const quotas = [['RPM','rpm_limit','requests'],['TPM','tpm_limit','tokens'],['IPM','ipm_limit','images']] as const

const balances:ProviderMetric[] = balanceFields.map(([,id])=>[id,'money',id.endsWith('_balance') ? 'balance' : id==='credit_limit' ? 'limit' : 'gauge'])
const invoices:ProviderMetric[] = [...invoiceFields.map(([, ,id]):ProviderMetric=>[id,'money',id==='invoice_gross' ? 'cost' : 'gauge']),
  ['invoice_precision_difference','money','gauge']]
const payg:ProviderMetric[] = [['monthly_payg_amount','money','gauge']]
const llm:ProviderMetric[] = llmFields.map(([field,id])=>[id,field==='requestCount' ? 'requests' : 'tokens','period_total'])
const fixed:ProviderMetric[] = [['monthly_fixed_amount','money','gauge']]
const keys:ProviderMetric[] = [['monthly_key_amount','money','gauge'],['monthly_key_requests','requests','period_total']]
const transactions:ProviderMetric[] = transactionTypes.map(t=>['monthly_transaction_'+t,'money','gauge'])
const limits:ProviderMetric[] = quotas.map(([,id,unit])=>[id,unit,'limit'])
function metadata(metrics:ProviderMetric[],page:string,scope:'resource'|'account',history=true) {
  return Object.fromEntries(metrics.map(([id]):[string,ProviderMetricMetadata]=>[id,{history,scope,sourceDocsUrl:docs+page,
    grain:history?'monthly':'instant',aggregation:history?'none':'last'}]))
}
export const novitaDefinition:ProviderDefinition = {
  auth:'api_key',category:'ai',risk:'broad',id:'novita',name:'Novita AI',origin:'https://api.novita.ai',
  docsUrl:docs+'basic-get-user-balance',capabilities:['balance','quota','cost','usage'],history:'month',resources:true,maxRequests:11,
  metrics:[...balances,...invoices,...payg,...llm,...fixed,...keys,...transactions,...limits],
  metadata:{...metadata(balances,'basic-get-user-balance','account',false),...metadata(invoices,'basic-query-monthly-bill','resource'),
    ...metadata(payg,'basic-query-usage-based-billing','account'),...metadata(llm,'basic-query-usage-based-billing','resource'),
    ...metadata(fixed,'basic-query-fixed-term-billing','resource'),...metadata(keys,'basic-query-apikey-bill','resource'),
    ...metadata(transactions,'basic-query-transaction','account'),...metadata(limits,'quota-list','resource',false)}
}
