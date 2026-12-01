import type {CredentialField} from '../../../plugin-sdk/src/types.ts'
import type {ProviderDefinition} from '../../src/provider-registration.ts'

const apiKey:CredentialField = {id:'apiKey',labelKey:'apiKey',kind:'secret',required:true}
function textField(id:string): CredentialField {
  return {id,labelKey:id,kind:'text',required:true}
}
const site=textField('site')
const keyId=textField('keyId')
const token={category:'developer_tools',auth:'api_token',risk:'broad'} as const
const basic={category:'developer_tools',auth:'basic',risk:'broad'} as const
const segmentMetric={grain:'daily',scope:'account',semantic:'cumulative',aggregation:'last',history:true} as const
const resource={grain:'instant',scope:'resource',aggregation:'last'} as const
const bitlyDocs='https://dev.bitly.com/api-reference/#getPlanLimits'
export const saasDefinitions:readonly ProviderDefinition[]=[
  {...basic,id:'browserstack',name:'BrowserStack',origin:'https://api.browserstack.com',
    docsUrl:'https://www.browserstack.com/docs/automate/api-reference/selenium/plan',fields:[keyId,apiKey],
    capabilities:['usage','quota'],metrics:[['running_sessions','count','gauge'],['session_limit','count','limit'],
      ['queued_sessions','count','gauge'],['queue_limit','count','limit']]},
  {...basic,id:'saucelabs',name:'Sauce Labs',origin:['us-west-1','us-east-4','eu-central-1','asia-south-2'].map(region=>'https://api.'+region+'.saucelabs.com'),
    docsUrl:'https://docs.saucelabs.com/dev/api/accounts/#get-user-concurrency',fields:[site,keyId,apiKey],capabilities:['usage','quota'],
    metrics:[['mac_vms_in_use','count','gauge'],['vms_in_use','count','gauge'],['mac_vm_limit','count','limit'],
      ['vm_limit','count','limit'],['real_device_limit','count','limit']]},
  {...token,id:'circleci',name:'CircleCI',origin:'https://circleci.com',docsUrl:'https://circleci.com/docs/api/v2/#operation/getOrgSummaryData',
    fields:[apiKey,textField('vcs'),textField('organization')],capabilities:['usage'],maxRequests:2,
    scopes:['Personal API token with visibility into the organization and its projects'],
    metrics:[['recent_credits','credits','gauge'],['recent_runs','count','gauge'],['recent_duration','seconds','gauge'],
      ['recent_success_rate','percent','gauge'],['recent_throughput','runs_per_day','gauge'],['insights_project_count','count','gauge'],
      ['recent_project_credits','credits','gauge'],['recent_project_runs','count','gauge'],['recent_project_duration','seconds','gauge'],
      ['recent_project_success_rate','percent','gauge'],['recent_trend_percent_of_previous','percent','gauge'],
      ['recent_project_trend_percent_of_previous','percent','gauge']],
    metadata:{recent_project_credits:resource,recent_project_runs:resource,recent_project_duration:resource,
      recent_project_success_rate:resource,recent_project_trend_percent_of_previous:resource}},
  {...basic,risk:'read_only',id:'sumologic',name:'Sumo Logic',docsUrl:'https://api.sumologic.com/docs/#tag/accountManagement',
    origin:['https://api.sumologic.com',...['au','ca','ch','de','esc','eu','fed','jp','kr','us2'].map(region=>'https://api.'+region+'.sumologic.com')],
    fields:[site,keyId,apiKey],scopes:['View Account Overview'],capabilities:['usage','quota'],maxRequests:2,
    metrics:[['allocated_credits','credits','limit'],['used_percent','percent','gauge'],['average_daily_credits','credits','gauge'],['forecast_credits','credits','gauge']]},
  {...token,id:'pagerduty',name:'PagerDuty',risk:'read_only',auth:'api_key',origin:['https://api.pagerduty.com','https://api.eu.pagerduty.com'],
    docsUrl:'https://github.com/PagerDuty/api-schema/blob/main/reference/REST/openapiv3.json',fields:[site,apiKey],scopes:['Read-only REST API key'],
    capabilities:['usage'],metrics:[['allocated_seats','count','gauge'],['available_seats','count','gauge']],
    metadata:{allocated_seats:resource,available_seats:resource}},
  {...token,id:'segment',name:'Twilio Segment',origin:['https://api.segmentapis.com','https://eu1.api.segmentapis.com'],
    docsUrl:'https://docs.segmentapis.com/tag/API-Calls/',fields:[site,apiKey],capabilities:['usage'],history:'day',maxRequests:2,
    metrics:[['month_api_calls','requests','gauge'],['identified_users','count','gauge'],['never_identified_users','count','gauge']],
    metadata:{month_api_calls:segmentMetric,identified_users:{...segmentMetric,sourceDocsUrl:'https://docs.segmentapis.com/tag/Monthly-Tracked-Users/'},
      never_identified_users:{...segmentMetric,sourceDocsUrl:'https://docs.segmentapis.com/tag/Monthly-Tracked-Users/'}}},
  {...token,id:'bitly',name:'Bitly',origin:'https://api-ssl.bitly.com',docsUrl:bitlyDocs,fields:[apiKey,textField('organizationId')],
    capabilities:['quota','usage'],history:'day',maxRequests:2,metrics:[['plan_count','count','gauge'],['plan_limit','count','limit'],['daily_links','count','period_total']],
    metadata:{plan_count:{...resource,grain:'monthly'},plan_limit:{...resource,grain:'monthly'},
      daily_links:{grain:'daily',scope:'account',aggregation:'sum',history:true,sourceDocsUrl:'https://dev.bitly.com/api-reference/#getOrganizationShortenCounts'}}}
]
