import type {ProviderDefinition,ProviderMetric} from '../src/provider-registration.ts'
export const plivoMetrics:ProviderMetric[]=[
  ['account_balance','money','balance'],['automatic_recharge_enabled','count','gauge'],['trial_account','count','gauge'],['prepaid_billing','count','gauge'],
  ['daily_reported_spend','money','cost'],['closed_month_reported_spend','money','gauge'],['month_to_date_reported_spend','money','gauge'],
  ['daily_subaccount_spend','money','gauge'],['reported_other_charge_amount','money','gauge'],['reported_other_charge_units','units','gauge'],
  ['daily_product_spend','money','gauge'],['daily_product_surcharge','money','gauge'],['daily_message_segments','count','period_total'],
  ['daily_calls','count','period_total'],['daily_transcriptions','count','period_total'],['daily_duration_seconds','seconds','period_total']
]
export const plivoDocs='https://www.plivo.com/docs/account/api/usage-summary'
export const plivoMetadata:ProviderDefinition['metadata']=Object.fromEntries(plivoMetrics.map(([id,unit,kind])=>{
  const daily=id.startsWith('daily_'),monthly=id.includes('month'),nativeCharge=id.startsWith('reported_other_charge')
  return [id,{grain:nativeCharge?'unknown':daily?'daily':monthly?'monthly':'instant',scope:nativeCharge||daily&&id!=='daily_reported_spend'?'resource':'account',
    history:daily||nativeCharge||id==='closed_month_reported_spend',aggregation:nativeCharge?'none':
      daily?'sum':'last',semantic:unit==='money'?'money':kind==='period_total'?'delta':'gauge',
    sourceDocsUrl:daily||monthly||nativeCharge?plivoDocs:'https://www.plivo.com/docs/account/api/account'}]
}))
