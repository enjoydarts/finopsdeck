import type {Unit} from '../../plugin-sdk/src/types.ts'
import type {ProviderMetric} from '../src/provider-registration.ts'

interface HistoryMeter {
  readonly key:string
  readonly unit:Unit
  readonly productResourceId?:string
  readonly usdCents?:true
}

// UsageType, billing's usage-types.md and the public products-v2 catalog distinguish the
// time-series key from both the product key and the short usage_summary key.
const meters: readonly (readonly [usageType:string,unit:Unit,productResourceId?:string])[] = [
  ['event_count_in_period','count','product/product_analytics'],
  ['enhanced_persons_event_count_in_period','count','product/product_analytics/addon/enhanced_persons'],
  ['group_analytics','count','product/product_analytics/addon/group_analytics'],
  ['recording_count_in_period','count','product/session_replay'],
  ['mobile_billable_recording_count_in_period','count','product/session_replay/addon/mobile_replay'],
  ['mobile_recording_count_in_period','count'],
  ['billable_feature_flag_requests_count_in_period','requests','product/feature_flags'],
  ['exceptions_captured_in_period','count','product/error_tracking'],
  ['survey_responses_count_in_period','count','product/surveys'],
  ['ai_event_count_in_period','count','product/llm_analytics'],
  ['ai_credits_used_in_period','credits','product/posthog_ai'],
  ['rows_synced_in_period','rows','product/data_warehouse'],
  ['free_historical_rows_synced_in_period','rows','product/data_warehouse/addon/data_warehouse_historical'],
  ['rows_exported_in_period','rows','product/realtime_destinations/addon/batch_exports'],
  ['cdp_billable_invocations_in_period','count','product/realtime_destinations'],
  ['workflow_emails_sent_in_period','emails','product/workflows_emails'],
  ['workflow_billable_invocations_in_period','count','product/workflows_emails/addon/workflows_destinations'],
  ['logs_and_traces_mb_in_period','megabytes','product/logs'],
  ['logs_mb_in_period','megabytes'],
  ['apm_tracing_mb_in_period','megabytes'],
  ['logs_retention_30d_mb_in_period','megabytes','product/logs/addon/logs_retention_30d'],
  // The routing reference describes an add-on but products-v2 lists a top-level product.
  ['logs_retention_mb_days_in_period','megabyte_days'],
  ['signals_credits_used_in_period','credits','product/inbox'],
  ['signals_spend_credits_used_in_period','credits','product/inbox_usage'],
  ['replay_vision_credits_used_in_period','credits','product/replay_vision'],
  ['posthog_code_credits_used_in_period','credits','product/posthog_code_usage'],
  // Desktop's two report-only constituents arrive as USD cents. The parent reports credits.
  ['posthog_code_token_credits_used_in_period','money'],
  ['sandbox_compute_credits_used_in_period','money'],
  ['sandbox_compute_cpu_millicore_seconds_in_period','cpu_millicore_seconds'],
  ['sandbox_compute_memory_mib_seconds_in_period','mib_seconds'],
  ['data_pipelines','count','product/product_analytics/addon/data_pipelines']
]

export const posthogHistoryMeters: ReadonlyMap<string,HistoryMeter> = new Map(meters.map(([type,unit,productResourceId]) =>
  [type,{key:'daily_usage_' + type,unit,...(productResourceId && {productResourceId}),...(unit === 'money' && {usdCents:true})}]))

export const posthogHistoryMetrics: readonly ProviderMetric[] = [...posthogHistoryMeters.values()].map(({key,unit,usdCents}) =>
  [key,unit,usdCents ? 'gauge' : 'period_total'])
