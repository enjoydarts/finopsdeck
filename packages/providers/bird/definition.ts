import type {ProviderDefinition,ProviderMetric} from '../src/provider-registration.ts'
import {birdOrigins} from '../../plugin-sdk/src/bird.ts'
export const legacyDocs='https://developers.messagebird.com/api/reporting/'
export const walletDocs='https://bird.com/docs/api/reference/list-billing-wallets'
export const quotaDocs='https://bird.com/docs/api/reference/list-workspace-quotas'
export const rateDocs='https://bird.com/docs/api/reference/list-workspace-rate-limits'
export const walletFields=['balance','settled_balance','renewal_reserved','renewal_required','collection_renewal','collection_required','collection_usage_buffer','collection_deficit','credit_limit'] as const
export const quotaUnits=['count','bytes','days'] as const
const metrics:ProviderMetric[]=[['account_balance','money','balance'],['account_credits','credits','balance'],
  ...walletFields.map((f):ProviderMetric=>['wallet_'+f,'money',f==='balance'?'balance':f==='credit_limit'?'limit':'gauge']),
  ['legacy_daily_count','count','period_total'],['legacy_daily_duration','seconds','period_total'],['workspace_daily_count','count','period_total'],['workspace_daily_distinct','count','gauge'],
  ...quotaUnits.flatMap(unit=>['limit','used','remaining'].map((role):ProviderMetric=>['quota_'+unit+'_'+role,unit,role==='limit'?'limit':'gauge'])),
  ['quota_switch','count','gauge'],['rate_limit','count','limit'],['rate_remaining','count','gauge'],['rate_window','seconds','gauge']]
export const birdDefinition:ProviderDefinition={
  id:'bird',name:'Bird (MessageBird)',category:'communication',auth:'api_token',risk:'broad',
  origin:birdOrigins,docsUrl:'https://bird.com/docs/api',capabilities:['balance','usage','quota'],
  scopes:['MessageBird live REST access key or regional Bird workspace read key'],metrics,history:'day',maxRequests:11,
  metadata:Object.fromEntries(metrics.map(([key])=>{
    const daily=key.includes('_daily_')
    const url=key.startsWith('legacy_')?legacyDocs:key.startsWith('wallet_')?walletDocs:key.startsWith('quota_')?quotaDocs:
      key.startsWith('rate_')?rateDocs:key.startsWith('account_')?'https://developers.messagebird.com/api/balance/':'https://bird.com/openapi.json'
    return [key,{grain:daily?'daily':'instant',scope:key.startsWith('account_')?'account':'resource',aggregation:key==='workspace_daily_distinct'?'none':daily?'sum':'last',history:daily,sourceDocsUrl:url}]
  }))
}
