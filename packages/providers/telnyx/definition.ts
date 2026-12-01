import type {ProviderMetric} from '../src/provider-registration.ts'
export const telnyxSpec='https://raw.githubusercontent.com/team-telnyx/openapi/master/openapi/spec3.json'
export const telnyxMetrics:ProviderMetric[]=[
  ['account_balance','money','balance'],['available_credit','money','gauge'],['credit_limit','money','limit'],['pending_amount','money','gauge'],
  ['invoice_paid','count','gauge'],
  ['managed_account_balance','money','balance'],['managed_available_credit','money','gauge'],
  ['managed_credit_limit','money','limit'],['managed_pending_amount','money','gauge'],
  ['managed_rollup_billing','count','gauge'],['managed_custom_pricing','count','gauge'],
  ['global_channels_limit','count','limit'],['global_channels_allocated','count','gauge'],['global_channels_available','count','gauge'],
  ['daily_product_cost','money','period_total'],['daily_product_usage','units','period_total']
]
export const telnyxSources={
  balance:'telnyx-balance', invoices:'telnyx-invoices', managed:'telnyx-managed-accounts',
  channels:'telnyx-outbound-channels',options:'telnyx-usage-options',product:'telnyx-product-usage',
  managedBalance:'telnyx-managed-balance'
} as const
