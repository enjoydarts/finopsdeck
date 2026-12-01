import type {ProviderMetric,ProviderMetricMetadata} from '../src/provider-registration.ts'

export const sumoSources={status:'sumo-account-status',forecast:'sumo-credit-forecast',children:'sumo-children',
  monitors:'sumo-monitors',slos:'sumo-slos',scan:'sumo-scan-budgets',ingest:'sumo-ingest-budgets'} as const
export const quotaSources=[
  ['scheduledViews','scheduled-views','sumo-scheduled-views'],['partitions','partitions','sumo-partitions'],
  ['fields','fields','sumo-fields'],['eventExtractionRules','field-extraction-rules','sumo-field-extraction-rules']
] as const
export const sourceMetrics={
  status:[['allocated_credits','credits','limit'],['plan_type','count','gauge'],['pricing_model','count','gauge'],
    ['application_use','count','gauge'],['plan_expiration_days','days','gauge'],['account_activated','count','gauge'],
    ['log_model','count','gauge'],['subscription_v2','count','gauge']],
  forecast:[['used_percent','percent','gauge'],['average_daily_credits','credits','gauge'],['forecast_credits','credits','gauge'],
    ['forecast_percent','percent','gauge'],['forecast_remaining_seconds','seconds','gauge']],
  children:[['child_status','count','gauge'],['child_allocated_credits','credits','limit'],['child_used_credits','credits','gauge'],
    ['child_used_percent','percent','gauge'],['child_forecast_percent','percent','gauge'],
    ['child_usage_wow_change_percent','percent','gauge'],['child_usage_change_percent','percent','gauge']],
  quota:[['resource_quota','count','limit'],['resource_quota_remaining','count','gauge']],
  monitors:[['active_monitors','count','gauge'],['monitor_limit','count','limit'],['created_monitors','count','gauge']],
  slos:[['active_slos','count','gauge'],['slo_limit','count','limit']],
  scan:[['scan_budget_used_bytes','bytes','gauge'],['scan_budget_used_percent','percent','gauge']],
  ingest:[['ingest_budget_capacity_bytes','bytes','gauge'],['ingest_budget_daily_capacity_bytes','bytes','limit'],
    ['ingest_budget_minute_capacity_bytes','bytes','limit'],['ingest_budget_used_bytes','bytes','gauge']]
} as const satisfies Record<string,readonly ProviderMetric[]>
export const sumologicMetrics:readonly ProviderMetric[]=Object.values(sourceMetrics).flat()
const urls={status:'accountManagement',forecast:'accountManagement',children:'orgsManagement',quota:'fieldManagementV1',
  monitors:'monitorsLibraryManagement',slos:'slosLibraryManagement',scan:'budgetManagement',ingest:'ingestBudgetManagementV2'} as const
export const sumologicContract:Record<string,ProviderMetricMetadata>=Object.fromEntries(Object.entries(sourceMetrics).flatMap(([family,metrics])=>
  metrics.map(([key])=>[key,{grain:'instant',aggregation:'last',scope:family==='forecast'||family==='status'?'account':'resource',
    sourceDocsUrl:'https://api.sumologic.com/docs/#tag/'+urls[family as keyof typeof urls]}])))
