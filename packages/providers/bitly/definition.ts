import type {ProviderDefinition,ProviderMetric} from '../src/provider-registration.ts'

export const bitlyDocs='https://dev.bitly.com/api-reference/#'
export const bitlySources={orgs:'bitly-organizations',platform:'bitly-platform',groups:'bitly-groups',plan:'bitly-plan',orgDay:'bitly-org-shortens',
  current:'bitly-group-features',history:'bitly-group-history',links:'bitly-group-shortens',engagements:'bitly-group-engagements',clicks:'bitly-group-clicks',scans:'bitly-group-scans'}
export const dayReports=[
 ['shorten_counts','daily_group_links',bitlySources.links,'getGroupShortenCounts'],
 ['engagements/over_time','daily_group_engagements',bitlySources.engagements,'getGroupMetricsOverTime'],
 ['links/clicks/over_time','daily_group_link_clicks',bitlySources.clicks,'getGroupLinkClicksOverTime'],
 ['codes/scans/over_time','daily_group_qr_scans',bitlySources.scans,'getGroupCodeScansOverTime']
] as const
const fields=[
 ['visible_organizations','getOrganizations'],['organization_active','getOrganizations'],['organization_tier','getOrganizations'],
 ['visible_groups','getGroups'],['group_active','getGroups'],['platform_count','getPlatformLimits'],['platform_limit','getPlatformLimits'],
 ['plan_count','getPlanLimits'],['plan_limit','getPlanLimits'],['daily_links','getOrganizationShortenCounts'],
 ['group_feature_count','getGroupFeatureUsage'],['daily_group_feature_usage','getGroupHistoricalUsage'],
 ...dayReports.map(([,id,,doc])=>[id,doc] as const)
] as const
const metrics:ProviderMetric[]=fields.map(([key])=>[key,'count',key.endsWith('_limit')?'limit':key.startsWith('daily_')?'period_total':'gauge'])
export const bitlyDefinition:ProviderDefinition={id:'bitly',name:'Bitly',category:'developer_tools',origin:'https://api-ssl.bitly.com',auth:'api_token',risk:'broad',
 docsUrl:bitlyDocs+'getOrganizations',fields:[{id:'apiKey',kind:'secret',labelKey:'apiKey',required:true},
  {id:'organizationId',kind:'text',labelKey:'organizationId',required:false}],capabilities:['usage','quota','subscription'],resources:true,history:'day',maxRequests:16,
 metrics,metadata:Object.fromEntries(fields.map(([key,doc])=>[key,{scope:['visible_organizations','visible_groups','daily_links','organization_active'].includes(key)?'account':'resource',
  grain:key.startsWith('daily_')?'daily':key.startsWith('plan_')||key==='group_feature_count'?'monthly':'instant',
  aggregation:key.startsWith('daily_')?'sum':'last',history:key.startsWith('daily_'),sourceDocsUrl:bitlyDocs+doc}]))}
