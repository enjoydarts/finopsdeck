import type {ProviderDefinition,ProviderMetric,ProviderMetricMetadata} from '../src/provider-registration.ts'
import type {MetricKind,Unit} from '../../plugin-sdk/src/types.ts'

export const getblockSchema='https://public-api.getblock.io/docs/v1/openapi.yaml'
export const source=(family:string)=>'getblock-'+(family.startsWith('stats/')?family:family.replaceAll('_','-'))
export const families={
 prepaid:['prepaid_balance'],cu:['compute_units_remaining','plan_compute_units_remaining','extra_compute_units_remaining'],
 plan:['has_plan','plan_selected','plan_trial','plan_grace','plan_rps_limit','plan_cu_allowance','plan_token_limit','cu_replenishment'],
 tokens:['endpoint_tokens','endpoint_tokens_by_dimension'],
 dedicated:['dedicated_nodes','node_state','node_apis','node_addons','auto_renew'],
 limitless:['limitless_nodes','node_state','node_apis','node_rps_limit','auto_renew'],
 subscriptions:['subscriptions','subscription_state'],
 pricing:['plan_base_quote','plan_first_quote','plan_renewal_quote'],
 limits:['webhook_plan_required','webhook_count_limit','webhook_addresses_per_hook','webhook_inline_limit','webhook_list_refs_limit','addresses_per_list','address_lists_limit','webhook_addresses_limit','webhook_addresses_unlimited','webhook_event_rate','webhook_burst_limit','webhook_addresses_used'],
 webhooks:['webhooks','webhook_state'],
 address_lists:['address_lists','address_list_entries'],
 stats:['webhook_delivered_total','webhook_failed_total','webhook_rate_limited_total','webhook_window_delivered','webhook_window_failed']
} as const
export type Family=keyof typeof families
const caps=new Set<string>(['plan_rps_limit','plan_token_limit','plan_cu_allowance','node_rps_limit','webhook_count_limit','webhook_addresses_per_hook','webhook_inline_limit','webhook_list_refs_limit','addresses_per_list','address_lists_limit','webhook_addresses_limit','webhook_event_rate','webhook_burst_limit'])
const acct=new Set<string>([...families.prepaid,...families.cu,...families.limits,'has_plan','plan_trial','plan_grace','plan_rps_limit','plan_cu_allowance','plan_token_limit','endpoint_tokens','dedicated_nodes','limitless_nodes','subscriptions','webhooks','address_lists'])
const metrics:ProviderMetric[]=[],metadata:Record<string,ProviderMetricMetadata>={}
for(const k of new Set<string>(Object.values(families).flat())){
 let unit:Unit='count',kind:MetricKind=caps.has(k)?'limit':'gauge'
 if(k==='prepaid_balance'){unit='money';kind='balance'}
 else if(k.includes('compute_units'))unit='units'
 else if(k==='plan_cu_allowance')unit='compute_units'
 else if(k.includes('rps_limit'))unit='requests_per_second'
 else if(k==='webhook_event_rate')unit='operations_per_second'
 else if(k.endsWith('_quote'))unit='money_per_unit'
 metrics.push([k,unit,kind])
 metadata[k]={scope:acct.has(k)?'account':'resource',grain:'instant',aggregation:'last',sourceDocsUrl:getblockSchema}
}
export const getblockDefinition:ProviderDefinition={id:'getblock',name:'GetBlock',category:'cloud',origin:'https://public-api.getblock.io',
 docsUrl:'https://docs.getblock.dev/platform-api/overview/',auth:'api_key',risk:'broad',resources:true,maxRequests:16,capabilities:['balance','usage','quota','subscription'],
 scopes:['Account-wide GetBlock Platform API key created in Settings → API Keys. The key also permits resource changes.'],metrics,metadata}
