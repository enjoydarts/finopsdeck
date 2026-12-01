import type {ProviderDefinition,ProviderMetric} from '../src/provider-registration.ts'

export const liveKeys=['mac_vms_in_use','vms_in_use','mac_vm_limit','vm_limit','real_device_limit'] as const
export const limitKeys=['analytics_total_limit','analytics_resource_limit','analytics_original_total_limit','analytics_original_resource_limit'] as const
export const dailyKeys=['daily_peak_concurrency','daily_min_concurrency','daily_team_peak_share','daily_team_mean_concurrency'] as const
export const activityKeys=['daily_activity_jobs','daily_activity_minutes','daily_activity_peak','daily_activity_mean'] as const
const accounts='https://docs.saucelabs.com/dev/api/accounts/#get-user-concurrency',usage='https://docs.saucelabs.com/dev/api/usage/',insights='https://docs.saucelabs.com/dev/api/insights/#get-activity-for-org'
const metrics:ProviderMetric[]=[...['','team_'].flatMap(prefix=>liveKeys.map((key):ProviderMetric=>[prefix+key,'count',key.endsWith('limit')?'limit':'gauge'])),
 ...limitKeys.map((key):ProviderMetric=>[key,'count','limit']),[dailyKeys[0],'count','gauge'],[dailyKeys[1],'count','gauge'],
 [dailyKeys[2],'percent','gauge'],[dailyKeys[3],'units','gauge'],[activityKeys[0],'count','period_total'],[activityKeys[1],'minutes','period_total'],
 [activityKeys[2],'count','gauge'],[activityKeys[3],'units','gauge']]
export const sauceLabsDefinition:ProviderDefinition={id:'saucelabs',name:'Sauce Labs',category:'developer_tools',auth:'basic',risk:'broad',
 origin:['us-west-1','us-east-4','eu-central-1','asia-south-2'].map(r=>'https://api.'+r+'.saucelabs.com'),docsUrl:usage,
 fields:[{id:'site',labelKey:'site',kind:'text',required:true},{id:'keyId',labelKey:'keyId',kind:'text',required:true},{id:'apiKey',labelKey:'apiKey',kind:'secret',required:true}],
 scopes:['Access to regional organization concurrency and Insights activity for the authenticated user or service account'],
 capabilities:['usage','quota'],resources:true,history:'day',maxRequests:5,metrics,
 metadata:Object.fromEntries(metrics.map(([key,,kind])=>[key,{scope:liveKeys.some(k=>k===key)?'account':'resource',grain:key.startsWith('daily_')?'daily':'instant',
  aggregation:kind==='period_total'?'sum':key==='daily_peak_concurrency'||key==='daily_activity_peak'?'max':'last',semantic:kind==='period_total'?'delta':'gauge',
  history:key.startsWith('daily_'),sourceDocsUrl:key.startsWith('daily_activity_')?insights:key.startsWith('daily_')||key.startsWith('analytics_')?usage:accounts}]))}
