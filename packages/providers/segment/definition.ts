import type {ProviderDefinition,ProviderMetric,ProviderMetricMetadata} from '../src/provider-registration.ts'

const usage='https://docs.segmentapis.com/tag/API-Calls/'
const mtu='https://docs.segmentapis.com/tag/Monthly-Tracked-Users/'
const events='https://docs.segmentapis.com/tag/Events/'
export const countIds=['identified_users','never_identified_users','anonymous_users','anonymous_identified_users','monthly_tracked_users'] as const
export const segmentMetrics:ProviderMetric[]=['','source_'].flatMap(prefix=>[
 [prefix+'month_api_calls','requests','gauge'] as const,
 ...countIds.map((key):ProviderMetric=>[prefix+key,'count','gauge']),
 [prefix+'daily_valid_events','count','period_total'] as const
])
function definition(id:string):ProviderMetricMetadata{
 const volume=id.endsWith('daily_valid_events')
 return {scope:id.startsWith('source_')?'resource':'account',grain:'daily',semantic:volume?'delta':'cumulative',
  aggregation:volume?'sum':'last',history:true,sourceDocsUrl:volume?events:id.endsWith('month_api_calls')?usage:mtu}
}
export const segmentDefinition:ProviderDefinition={
 id:'segment',name:'Twilio Segment',category:'developer_tools',origin:['https://api.segmentapis.com','https://eu1.api.segmentapis.com'],
 auth:'api_token',risk:'broad',docsUrl:usage,scopes:['Workspace Public API token with access to usage and event volume'],
 fields:[{id:'site',labelKey:'site',kind:'text',required:true},{id:'apiKey',labelKey:'apiKey',kind:'secret',required:true}],
 capabilities:['usage'],history:'day',resources:true,maxRequests:12,metrics:segmentMetrics,
 metadata:Object.fromEntries(segmentMetrics.map(([id])=>[id,definition(id)]))
}
