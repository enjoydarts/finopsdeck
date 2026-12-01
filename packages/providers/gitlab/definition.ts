import type {ProviderDefinition,ProviderMetric} from '../src/provider-registration.ts'
export const gitlabDocs='https://docs.gitlab.com/api/namespaces/#retrieve-namespace-details'
export const gitlabQueries='https://docs.gitlab.com/api/graphql/reference/queries/'
export const gitlabObjects='https://docs.gitlab.com/api/graphql/reference/objects/'
export const restFields=[
  ['seats_in_use','used_seats','count'],['max_seats_used','peak_seats','count'],['billable_members_count','billable_members','count'],
  ['root_repository_size','repository_bytes','bytes'],['projects_count','project_count','count'],
  ['members_count_with_descendants','members_including_descendants','count'],
  ['shared_runners_minutes_limit','monthly_compute_allocation','minutes'],['extra_shared_runners_minutes_limit','additional_compute_allocation','minutes']
] as const
export const currentCompute=[['total_minutes_used','compute_minutes'],['monthly_minutes_used','monthly_compute_minutes'],['purchased_minutes_used','purchased_compute_minutes']] as const
const restMetrics:ProviderMetric[]=[...restFields.map(([,key,unit]):ProviderMetric=>[key,unit,'gauge']),...currentCompute.map(([,key]):ProviderMetric=>[key,'minutes','gauge']),
  ['subscription_plan','count','gauge'],['trial_active','count','gauge']]
const storage:ProviderMetric[]=[['storage_bytes','bytes','gauge'],['cost_factored_storage_bytes','bytes','gauge'],['storage_component_bytes','bytes','gauge'],
  ['included_namespace_storage_limit','bytes','limit'],['purchased_storage_bytes','bytes','gauge']]
const monthly:ProviderMetric[]=[['closed_month_compute_minutes','minutes','period_total'],['closed_month_runner_seconds','seconds','period_total'],
  ['closed_month_project_compute_minutes','minutes','period_total'],['closed_month_project_runner_seconds','seconds','period_total'],
  ['subscription_credits_used','credits','period_total'],['daily_subscription_credits_used','credits','period_total']]
export const gitlabDefinition:ProviderDefinition={id:'gitlab',name:'GitLab.com',category:'developer_tools',auth:'api_token',risk:'read_only',
  origin:'https://gitlab.com',docsUrl:gitlabDocs,scopes:['read_api'],capabilities:['usage','quota'],history:'month',maxRequests:10,
  fields:[{id:'apiKey',kind:'secret',labelKey:'apiKey',required:true},{id:'organizationId',kind:'text',labelKey:'organizationId',required:false}],
  metrics:[...restMetrics,...storage,...monthly],
  metadata:Object.fromEntries([...restMetrics,...storage,...monthly].map(metric=>[metric[0],{
    scope:'resource',aggregation:'last',grain:metric[0]==='daily_subscription_credits_used'?'daily':monthly.includes(metric)?'monthly':'instant',history:monthly.includes(metric),
    sourceDocsUrl:monthly.includes(metric)?gitlabQueries:storage.includes(metric)?gitlabObjects:gitlabDocs}]))}
