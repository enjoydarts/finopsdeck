import type {ProviderDefinition,ProviderMetric} from '../src/provider-registration.ts'

export const tavilyOperations=['search','extract','crawl','map','research'] as const
export const tavilyDocs={
 usage:'https://docs.tavily.com/documentation/api-reference/endpoint/usage',logs:'https://docs.tavily.com/documentation/api-reference/endpoint/logs',
 org:'https://docs.tavily.com/documentation/enterprise/org-usage'}
const account=['plan_used','plan_limit','paygo_used','paygo_limit',...tavilyOperations.map(op=>op+'_credits')]
const current=[...account,'key_used','key_limit','key_operation_credits','plan_tier']
const logs=['daily_log_requests','daily_log_credits','daily_log_segment_requests','daily_log_segment_credits','daily_log_response_seconds','daily_log_segment_response_seconds']
const org=['daily_org_credits','daily_org_requests','daily_org_paygo_cost','daily_org_segment_credits','daily_org_segment_requests','daily_org_segment_paygo_cost']
const metrics:ProviderMetric[]=[...current,...logs,...org].map(id=>[id,id.includes('cost')?'money':id.endsWith('requests')?'requests':id.endsWith('seconds')?'seconds':id==='plan_tier'?'count':'credits',
 id==='daily_org_paygo_cost'?'cost':id.endsWith('_limit')?'limit':id.startsWith('daily_')&&!id.includes('cost')?'period_total':'gauge'])
export const tavilyDefinition:ProviderDefinition={id:'tavily',name:'Tavily',category:'ai',origin:'https://api.tavily.com',auth:'api_key',risk:'broad',docsUrl:tavilyDocs.usage,
 fields:[{id:'apiKey',kind:'secret',labelKey:'apiKey',required:true},{id:'organizationName',kind:'text',labelKey:'organizationName',required:false}],
 capabilities:['cost','quota','usage','subscription'],metrics,resources:true,history:'day',maxRequests:3,
 metadata:Object.fromEntries(metrics.map(([id])=>[id,{scope:account.includes(id)||id.startsWith('daily_')&&!id.includes('_segment_')?'account':'resource',
  grain:id.startsWith('daily_')?'daily':id==='plan_tier'?'instant':'monthly',aggregation:id.startsWith('daily_')&&!id.endsWith('segment_paygo_cost')?'sum':'last',
  history:id.startsWith('daily_'),sourceDocsUrl:id.startsWith('daily_org')?tavilyDocs.org:id.startsWith('daily_log')?tavilyDocs.logs:tavilyDocs.usage}]))}
