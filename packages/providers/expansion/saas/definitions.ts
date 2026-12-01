import type {CredentialField} from '../../../plugin-sdk/src/types.ts'
import type {ProviderDefinition} from '../../src/provider-registration.ts'
import {sumologicMetrics,sumologicContract} from '../../sumologic/definition.ts'
import {browserStackDefinition} from '../../browserstack/definition.ts'
import {sauceLabsDefinition} from '../../saucelabs/definition.ts'
import {pagerdutyDefinition} from '../../pagerduty/definition.ts'
import {segmentDefinition} from '../../segment/definition.ts'
import {sumologicOrigins} from '../../../plugin-sdk/src/saas-report-reads.ts'

const apiKey:CredentialField = {id:'apiKey',labelKey:'apiKey',kind:'secret',required:true}
function textField(id:string): CredentialField {
  return {id,labelKey:id,kind:'text',required:true}
}
const site=textField('site')
const keyId=textField('keyId')
const token={category:'developer_tools',auth:'api_token',risk:'broad'} as const
const basic={category:'developer_tools',auth:'basic',risk:'broad'} as const
const resource={grain:'instant',scope:'resource',aggregation:'last'} as const
const bitlyDocs='https://dev.bitly.com/api-reference/#getPlanLimits'
export const saasDefinitions:readonly ProviderDefinition[]=[
  browserStackDefinition,
  sauceLabsDefinition,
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
  {...basic,id:'sumologic',name:'Sumo Logic',docsUrl:'https://api.sumologic.com/docs/#tag/accountManagement',
    origin:sumologicOrigins,fields:[site,keyId,apiKey],scopes:['View Account Overview and read access to selected resources'],
    capabilities:['usage','quota'],maxRequests:15,resources:true,metrics:sumologicMetrics,metadata:sumologicContract},
  pagerdutyDefinition,
  segmentDefinition,
  {...token,id:'bitly',name:'Bitly',origin:'https://api-ssl.bitly.com',docsUrl:bitlyDocs,fields:[apiKey,textField('organizationId')],
    capabilities:['quota','usage'],history:'day',maxRequests:2,metrics:[['plan_count','count','gauge'],['plan_limit','count','limit'],['daily_links','count','period_total']],
    metadata:{plan_count:{...resource,grain:'monthly'},plan_limit:{...resource,grain:'monthly'},
      daily_links:{grain:'daily',scope:'account',aggregation:'sum',history:true,sourceDocsUrl:'https://dev.bitly.com/api-reference/#getOrganizationShortenCounts'}}}
]
