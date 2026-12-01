import type {ProviderDefinition,ProviderMetric,ProviderMetricMetadata} from '../src/provider-registration.ts'

export const accountDocs='https://github.com/mailtrap/mailtrap-openapi/blob/main/specs/account-management.openapi.yml'
export const sendingDocs='https://github.com/mailtrap/mailtrap-openapi/blob/main/specs/email-sending.openapi.yml'
export const marketingDocs='https://github.com/mailtrap/mailtrap-openapi/blob/main/specs/email-campaigns.openapi.yml'
export const cycleMeters=[
 ['testing','sent_messages_count','sandbox_sent'],
 ['testing','forwarded_messages_count','sandbox_forwarded'],
 ['sending','sent_messages_count','sending_sent'],
 ['marketing','sent_messages_count','marketing_sent']
] as const
export const liveKeys=['delivery','bounce','open','click','spam'] as const
export const marketingKeys=[...liveKeys,'unsubscription'] as const

export const cycleKeys=cycleMeters.flatMap(([, ,id])=>['cycle_'+id+'_used','cycle_'+id+'_limit'])
export function dailyKeys(product:'sending'|'marketing'){
 const names=product==='sending'?liveKeys:marketingKeys
 const keys=names.flatMap(name=>['daily_'+product+'_'+name+'_count','daily_'+product+'_'+name+'_rate'])
 if(product==='marketing')keys.push('daily_marketing_sent_count')
 return keys
}
const metrics:ProviderMetric[]=[
 ['accessible_accounts','count','gauge'],
 ...cycleKeys.map((k):ProviderMetric=>[k,'emails',k.endsWith('_limit')?'limit':'gauge']),
 ...[...dailyKeys('sending'),...dailyKeys('marketing')].map((k):ProviderMetric=>
  k.endsWith('_rate')?[k,'percent','gauge']:[k,'emails','period_total'])
]
function metadata(id:string):ProviderMetricMetadata{
 if(id.startsWith('daily_')){
  const sending=id.startsWith('daily_sending_'),rate=id.endsWith('_rate')
  return {scope:sending?'resource':'account',grain:'daily',semantic:rate?'ratio':'delta',
   aggregation:rate?'last':'sum',history:true,sourceDocsUrl:sending?sendingDocs:marketingDocs}
 }
 return {scope:'account',grain:'instant',semantic:id.endsWith('_used')?'cumulative':'gauge',aggregation:'last',
  history:false,sourceDocsUrl:accountDocs}
}
export const mailtrapDefinition:ProviderDefinition={
 id:'mailtrap',name:'Mailtrap',category:'email',auth:'api_token',risk:'broad',origin:'https://mailtrap.io',
 scopes:['Viewer access to the account for Email Marketing statistics','Read access to Email Live Sending statistics and billing usage'],
 docsUrl:accountDocs,fields:[{id:'accountId',labelKey:'accountId',kind:'text',required:false},{id:'apiKey',labelKey:'apiKey',kind:'secret',required:true}],
 capabilities:['usage','quota'],history:'day',resources:true,maxRequests:9,metrics,
 metadata:Object.fromEntries(metrics.map(([id])=>[id,metadata(id)]))
}
