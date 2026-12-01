import type {ProviderDefinition,ProviderMetric} from '../src/provider-registration.ts'

const base='https://docs.aimlapi.com/api-references/service-endpoints/'
export const aimlapiDocs={billing:base+'account-balance',usage:base+'api-key-usage',keys:base+'api-key-management'}
export const sources={wallet:'aimlapi-wallet',settings:'aimlapi-billing-detail',legacy:'aimlapi-legacy-credits',cost:'aimlapi-model-charges',
  movements:'aimlapi-wallet-movements',usage:'aimlapi-key-usage',keys:'aimlapi-key-inventory',managed:'aimlapi-managed-key-usage',models:'aimlapi-key-model-usage',managedModels:'aimlapi-managed-key-model-usage'} as const
export const settingsKeys=['auto_topup_enabled','auto_topup_threshold','auto_topup_amount']
export const legacyKeys=['balance_credits','low_balance_threshold','low_balance']
export const chargeKeys=['daily_reported_model_cost','daily_model_charge_credits','daily_model_charges','daily_model_charge_amount']
export const movementKeys=['daily_wallet_movement_amount','daily_wallet_movement_credits','daily_wallet_movements']
export const usageKeys=['daily_key_spend','daily_key_charged_requests','daily_key_model_spend','daily_key_model_charged_requests',
  'daily_key_model_requests','daily_key_model_succeeded_requests','daily_key_model_failed_requests',
  'daily_key_model_input_tokens','daily_key_model_output_tokens','daily_key_model_total_tokens']
export const limitIds={day:'daily_key_spending_limit',week:'weekly_key_spending_limit',month:'monthly_key_spending_limit',no_reset:'lifetime_key_spending_limit'} as const
export const keyKeys=['key_disabled',...Object.values(limitIds)]
const metrics:ProviderMetric[]=[
 ['balance_credits','credits','balance'],['low_balance_threshold','credits','gauge'],['low_balance','count','gauge'],
 ['wallet_balance','money','balance'],['auto_topup_enabled','count','gauge'],['auto_topup_threshold','money','gauge'],['auto_topup_amount','money','gauge'],
 ['daily_reported_model_cost','money','cost'],['daily_model_charge_credits','credits','period_total'],['daily_model_charges','count','period_total'],
 ['daily_model_charge_amount','money','gauge'],['daily_wallet_movement_amount','money','gauge'],['daily_wallet_movement_credits','credits','period_total'],
 ['daily_wallet_movements','count','period_total'],['visible_keys','count','gauge'],['key_disabled','count','gauge'],
 ...Object.values(limitIds).map((id):ProviderMetric=>[id,'money','limit']),
 ...usageKeys.map((id):ProviderMetric=>id.endsWith('spend')?[id,'money','gauge']:[id,id.endsWith('_tokens')?'tokens':'requests','period_total'])
]
export const aimlapiDefinition:ProviderDefinition={
 id:'aimlapi',name:'AI/ML API',category:'ai',origin:'https://api.aimlapi.com',auth:'api_key',risk:'broad',
 docsUrl:aimlapiDocs.billing,capabilities:['balance','cost','usage','quota'],maxRequests:16,history:'day',resources:true,
 scopes:['Regular API key for account billing and own-key usage','Optional management key for key inventory and attributed usage'],
 fields:[{id:'apiKey',kind:'secret',labelKey:'apiKey',required:true},{id:'managementKey',kind:'secret',labelKey:'managementKey',required:false}],
 metrics,metadata:Object.fromEntries(metrics.map(([id,,kind])=>{
  const key=keyKeys.includes(id)||usageKeys.includes(id),inventory=keyKeys.includes(id)||id==='visible_keys'
  const daily=!inventory&&id.startsWith('daily_'),resource=key||legacyKeys.includes(id)||movementKeys.includes(id)||id==='daily_model_charge_amount'
  return [id,{scope:resource?'resource':'account',grain:daily?'daily':'instant',history:daily,aggregation:kind==='period_total'||kind==='cost'?'sum':'last',
   sourceDocsUrl:inventory?aimlapiDocs.keys:key?aimlapiDocs.usage:aimlapiDocs.billing}]
 }))
}
