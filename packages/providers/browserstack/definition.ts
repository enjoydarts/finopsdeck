import type {ProviderDefinition,ProviderMetric,ProviderMetricMetadata} from '../src/provider-registration.ts'

export const browserStackDocs={
 automate:'https://www.browserstack.com/docs/automate/api-reference/selenium/plan',
 app:'https://www.browserstack.com/docs/app-automate/api-reference/appium/plan',
 pool:'https://www.browserstack.com/docs/app-automate/appium/debug-failed-tests/manage-parallels',
 js:'https://github.com/browserstack/api/blob/v5/README.md#getting-api-status',
 teams:'https://www.browserstack.com/docs/iaam/user-and-team-management/role-based-access-control/manage-users-api'
}
export const paths={automate:'/automate/plan.json',app:'/app-automate/plan.json',pool:'/app-automate/current_parallel_queue_usage',js:'/5/status',teams:'/user/v2/team-detail'} as const
export const sourceIds={automate:'browserstack-automate-plan',app:'browserstack-app-plan',pool:'browserstack-app-pool',js:'browserstack-js-status',teams:'browserstack-team-allocation'} as const
export const planKeys=['running_sessions','session_limit','queued_sessions','queue_limit','team_session_limit']
export const appKeys=planKeys.map(k=>'app_'+k)
export const poolKeys=['pool_running_sessions','pool_session_limit','pool_queued_sessions','pool_queue_limit','team_running_sessions','team_queued_sessions','team_allocated_parallels']
export const jsKeys=['js_used_seconds','js_time_limit_seconds','js_time_unlimited','js_running_sessions','js_session_limit']
export const teamKeys=['visible_teams','team_members','allocated_licenses','allocated_parallels','allocated_screenshots','allocation_unlimited']
export const families={automate:planKeys,app:[...appKeys,'app_private_device_access'],pool:poolKeys,js:jsKeys,teams:teamKeys}
const metrics:ProviderMetric[]=[],metadata:Record<string,ProviderMetricMetadata>={}
for(const [family,keys] of Object.entries(families)){
 for(const key of keys){
  const resource=family==='pool'||family==='teams'&&key!=='visible_teams'
  metrics.push([key,key.endsWith('_seconds')?'seconds':'count',key.includes('_limit')||key.startsWith('allocated_')||key==='team_allocated_parallels'?'limit':'gauge'])
  metadata[key]={scope:resource?'resource':'account',grain:'instant',aggregation:'last',sourceDocsUrl:browserStackDocs[family as keyof typeof families]}
 }
}
export const browserStackDefinition:ProviderDefinition={id:'browserstack',name:'BrowserStack',category:'developer_tools',origin:['https://api.browserstack.com','https://api-cloud.browserstack.com'],
 docsUrl:browserStackDocs.automate,auth:'basic',risk:'broad',scopes:['Product access for plan and queue reads; Enterprise RBAC access for team allocations'],
 fields:[{id:'keyId',labelKey:'keyId',kind:'text',required:true},{id:'apiKey',labelKey:'apiKey',kind:'secret',required:true}],
 capabilities:['usage','quota'],resources:true,maxRequests:8,metrics,metadata}
