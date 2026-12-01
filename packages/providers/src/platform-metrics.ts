import type { MetricKind, Unit } from '../../plugin-sdk/src/types.ts'
import { hetznerHistoricalMetrics } from './hetzner-history.ts'

type Metric = readonly [id: string, unit: Unit, kind: MetricKind]
type Field = readonly [field: string, ...metric: Metric]
const declared = (fields: readonly Field[]): Metric[] => fields.map(([,key,unit,kind]) => [key,unit,kind])

export const neonConsumptionFields = [
  ['public_network_transfer_bytes','public_network_transfer','bytes','period_total'],
  ['private_network_transfer_bytes','private_network_transfer','bytes','period_total'],
  ['functions_egress_bytes','functions_egress','bytes','period_total'],
  ['compute_unit_seconds','compute_unit_seconds','compute_unit_seconds','period_total'],
  ['root_branch_bytes_month','root_branch_bytes_month','byte_months','period_total'],
  ['child_branch_bytes_month','child_branch_bytes_month','byte_months','period_total'],
  ['instant_restore_bytes_month','instant_restore_bytes_month','byte_months','period_total'],
  ['snapshot_storage_bytes_month','snapshot_storage_bytes_month','byte_months','period_total'],
  ['extra_branches_month','extra_branches_month','branch_hours','period_total'],
  ['functions_active_capacity_microseconds','functions_active_capacity_microseconds','capacity_microseconds','period_total'],
  ['functions_waiting_capacity_microseconds','functions_waiting_capacity_microseconds','capacity_microseconds','period_total'],
  ['functions_invocations','functions_invocations','requests','period_total'],
  ['ai_gateway_input_tokens','ai_gateway_input_tokens','tokens','period_total'],
  ['ai_gateway_output_tokens','ai_gateway_output_tokens','tokens','period_total'],
  ['ai_gateway_total_tokens','ai_gateway_total_tokens','tokens','period_total'],
  ['ai_gateway_cached_input_tokens','ai_gateway_cached_input_tokens','tokens','period_total'],
  ['ai_gateway_cache_creation_tokens','ai_gateway_cache_creation_tokens','tokens','period_total'],
  ['ai_gateway_reasoning_tokens','ai_gateway_reasoning_tokens','tokens','period_total'],
  ['object_storage_bytes_month','object_storage_bytes_month','byte_months','period_total'],
  ['object_storage_network_transfer_bytes','object_storage_network_transfer_bytes','bytes','period_total']
] as const satisfies readonly Field[]

export const neonProjectUsageFields = [
  ['data_storage_bytes_hour','billing_period_storage_byte_hours','byte_hours','period_total'],
  ['data_transfer_bytes','billing_period_data_transfer_bytes','bytes','period_total'],
  ['written_data_bytes','billing_period_written_bytes','bytes','period_total'],
  ['compute_time_seconds','billing_period_compute_unit_seconds','compute_unit_seconds','period_total'],
  ['active_time_seconds','billing_period_active_seconds','seconds','period_total'],
  ['cpu_used_sec','billing_period_cpu_seconds','seconds','period_total']
] as const satisfies readonly Field[]
export const neonProjectGaugeFields = [
  ['synthetic_storage_size','current_synthetic_storage_bytes','bytes','gauge'],
  ['branch_logical_size_limit_bytes','branch_storage_limit_bytes','bytes','limit'],
  ['history_retention_seconds','history_retention_seconds','seconds','gauge']
] as const satisfies readonly Field[]
export const neonProjectQuotaFields = [
  ['active_time_seconds','configured_active_seconds_limit','seconds','limit'],
  ['compute_time_seconds','configured_compute_unit_seconds_limit','compute_unit_seconds','limit'],
  ['written_data_bytes','configured_written_bytes_limit','bytes','limit'],
  ['data_transfer_bytes','configured_data_transfer_limit_bytes','bytes','limit'],
  ['logical_size_bytes','configured_branch_storage_limit_bytes','bytes','limit']
] as const satisfies readonly Field[]

export const algoliaUsageFields = [
  ['total_search_requests','daily_search_requests','requests','period_total'],
  ['data_size','daily_index_data_size','bytes','gauge'],
  ['records','daily_records','count','gauge'],
  ['file_size','daily_index_file_size','bytes','gauge'],
  ['total_search_operations','daily_search_operations','requests','period_total'],
  ['total_recommend_requests','daily_recommend_requests','requests','period_total'],
  ['querysuggestions_total_search_requests','daily_query_suggestions_search_requests','requests','period_total'],
  ['querysuggestions_total_search_operations','daily_query_suggestions_search_operations','requests','period_total'],
  ['total_acl_operations','daily_acl_operations','requests','period_total'],
  ['total_indexing_operations','daily_indexing_operations','requests','period_total'],
  ['total_records_operations','daily_record_operations','requests','period_total'],
  ['total_synonym_operations','daily_synonym_operations','requests','period_total'],
  ['total_rules_operations','daily_rule_operations','requests','period_total'],
  ['total_write_operations','daily_write_operations','requests','period_total'],
  ['total_read_operations','daily_read_operations','requests','period_total'],
  ['total_operations','daily_operations','requests','period_total']
] as const satisfies readonly Field[]

export const qdrantUsageFields = [
  ['disk','cluster_disk_bytes','bytes','gauge'],
  ['ram','cluster_ram_bytes','bytes','gauge'],
  ['cpu','cluster_cpu_cores','cores','gauge'],
  ['ramCache','cluster_ram_cache_bytes','bytes','gauge'],
  ['ramRss','cluster_ram_rss_bytes','bytes','gauge'],
  ['ramQdrantRss','cluster_qdrant_ram_rss_bytes','bytes','gauge'],
  ['rps','cluster_requests_per_second','requests_per_second','gauge'],
  ['latency','cluster_latency_ms','ms','gauge'],
  ['gpu','cluster_gpu_utilization','percent','gauge'],
  ['gpuRam','cluster_gpu_ram_bytes','bytes','gauge']
] as const satisfies readonly Field[]

export const cloudinaryUsageFields = [
  ['storage','storage_bytes','storage_limit_bytes','bytes'],
  ['bandwidth','bandwidth_bytes','bandwidth_limit_bytes','bytes'],
  ['credits','credits_used','credit_limit','credits'],
  ['transformations','transformations_used','transformation_limit','count'],
  ['objects','objects_used','object_limit','count'],
  ['imagga_crop','imagga_crops_used','imagga_crop_limit','count'],
  ['remove_the_background','background_removals_used','background_removal_limit','count'],
  ['google_tagging','google_tags_used','google_tag_limit','count'],
  ['cloudinary_ai','cloudinary_ai_used','cloudinary_ai_limit','count']
] as const
export const cloudinaryCountFields = [
  ['requests','requests','requests','gauge'], ['resources','resources','count','gauge'],
  ['derived_resources','derived_resources','count','gauge']
] as const satisfies readonly Field[]
export const cloudinaryMediaFields = [
  ['image_max_size_bytes','image_max_size_bytes','bytes','limit'],
  ['video_max_size_bytes','video_max_size_bytes','bytes','limit'],
  ['raw_max_size_bytes','raw_max_size_bytes','bytes','limit'],
  ['image_max_px','image_max_pixels','count','limit'],
  ['asset_max_total_px','asset_max_total_pixels','count','limit']
] as const satisfies readonly Field[]

export const bunnyDailyFields = [
  ['TotalOriginTraffic','daily_origin_traffic_bytes','bytes','period_total'],
  ['AverageOriginResponseTime','daily_median_origin_response_ms','ms','gauge'],
  ['CacheHitRate','daily_cache_hit_rate','percent','gauge']
] as const satisfies readonly Field[]
export const bunnyDailyChartFields = [
  ['BandwidthCachedChart','daily_cached_bandwidth_bytes','bytes','period_total'],
  ['PullRequestsPulledChart','daily_origin_requests','requests','period_total'],
  ['OriginShieldBandwidthUsedChart','daily_origin_shield_bandwidth_bytes','bytes','period_total'],
  ['OriginShieldInternalBandwidthUsedChart','daily_origin_shield_internal_bandwidth_bytes','bytes','period_total'],
  ['Error3xxChart','daily_3xx_responses','requests','period_total'],
  ['Error4xxChart','daily_4xx_responses','requests','period_total'],
  ['Error5xxChart','daily_5xx_responses','requests','period_total']
] as const satisfies readonly Field[]
export const bunnyBillingFields = [
  ['Balance','account_balance','money','balance'],
  ['AvailableBalance','available_balance','money','balance'],
  ['CouponBalance','coupon_balance','money','balance'],
  ['LastRechargeBalance','last_recharge_balance','money','gauge'],
  ['ThisMonthCharges','monthly_reported_charges','money','cost'],
  ['MonthlyCouponUsage','monthly_coupon_usage','money','period_total'],
  ['MonthlyChargesEUTraffic','monthly_eu_traffic_charges','money','cost'],
  ['MonthlyChargesUSTraffic','monthly_us_traffic_charges','money','cost'],
  ['MonthlyChargesASIATraffic','monthly_asia_traffic_charges','money','cost'],
  ['MonthlyChargesAFTraffic','monthly_africa_traffic_charges','money','cost'],
  ['MonthlyChargesSATraffic','monthly_south_america_traffic_charges','money','cost'],
  ['MonthlyChargesStorage','monthly_storage_charges','money','cost'],
  ['MonthlyChargesDNS','monthly_dns_charges','money','cost'],
  ['MonthlyChargesOptimizer','monthly_optimizer_charges','money','cost'],
  ['MonthlyChargesTranscribe','monthly_transcription_charges','money','cost'],
  ['MonthlyChargesPremiumEncoding','monthly_premium_encoding_charges','money','cost'],
  ['MonthlyChargesExtraPullZones','monthly_extra_pull_zone_charges','money','cost'],
  ['MonthlyChargesExtraStorageZones','monthly_extra_storage_zone_charges','money','cost'],
  ['MonthlyChargesExtraDnsZones','monthly_extra_dns_zone_charges','money','cost'],
  ['MonthlyChargesExtraVideoLibraries','monthly_extra_video_library_charges','money','cost'],
  ['MonthlyChargesScripting','monthly_scripting_charges','money','cost'],
  ['MonthlyChargesScriptingRequests','monthly_scripting_request_charges','money','cost'],
  ['MonthlyChargesScriptingCpu','monthly_scripting_cpu_charges','money','cost'],
  ['MonthlyChargesDrm','monthly_drm_charges','money','cost'],
  ['MonthlyChargesMagicContainers','monthly_magic_containers_charges','money','cost'],
  ['MonthlyChargesShield','monthly_shield_charges','money','cost'],
  ['MonthlyChargesTaxes','monthly_tax_charges','money','cost'],
  ['MonthlyChargesWebSockets','monthly_websocket_charges','money','cost'],
  ['MonthlyChargesDB','monthly_database_charges','money','cost'],
  ['MonthlyChargesLoadBalancer','monthly_load_balancer_charges','money','cost'],
  ['MonthlyChargesAiGateway','monthly_ai_gateway_charges','money','cost'],
  ['MonthlyBandwidthUsed','monthly_bandwidth_bytes','bytes','period_total'],
  ['MonthlyDnsSmartQueriesServed','monthly_dns_smart_queries','requests','period_total'],
  ['MonthlyDnsNormalQueriesServed','monthly_dns_normal_queries','requests','period_total'],
  ['MonthlyTranscriptionMinutes','monthly_transcription_minutes','minutes','period_total'],
  ['MonthlyPremiumEncodingBillableMinutes','monthly_premium_encoding_minutes','minutes','period_total'],
  ['MonthlyDRMLicensesIssued','monthly_drm_licenses','count','period_total'],
  ['MonthlyScriptingRequests','monthly_scripting_requests','requests','period_total'],
  ['MonthlyScriptingCpuTime','monthly_scripting_cpu_ms','ms','period_total'],
  ['MinimumMonthlyCommit','minimum_monthly_commit','money','gauge'],
  ['AutomaticRechargeTreshold','automatic_recharge_threshold','money','gauge'],
  ['AutomaticPaymentAmount','automatic_payment_amount','money','gauge']
] as const satisfies readonly Field[]
export const bunnyNestedBillingFields = [
  ['MonthlyDBReads','monthly_database_rows_read','rows','period_total'],
  ['MonthlyDBWrites','monthly_database_rows_written','rows','period_total'],
  ['MonthlyAiGatewayInputTokens','monthly_ai_gateway_input_tokens','tokens','period_total'],
  ['MonthlyAiGatewayOutputTokens','monthly_ai_gateway_output_tokens','tokens','period_total'],
  ['MonthlyAiGatewayCachedTokens','monthly_ai_gateway_cached_tokens','tokens','period_total'],
  ['MonthlyAiGatewayOtherCharges','monthly_ai_gateway_other_requests','requests','period_total']
] as const satisfies readonly Field[]

export const upstashDailyFields = [
  ['daily_net_commands','daily_commands','commands','period_total'],
  ['daily_read_requests','daily_reads','requests','period_total'],
  ['daily_write_requests','daily_writes','requests','period_total'],
  ['dailybandwidth','daily_bandwidth_bytes','bytes','period_total']
] as const satisfies readonly Field[]
export const upstashMonthlyFields = [
  ['total_monthly_bandwidth','monthly_bandwidth_bytes','bytes','period_total'],
  ['total_monthly_requests','monthly_requests','requests','period_total'],
  ['total_monthly_read_requests','monthly_reads','requests','period_total'],
  ['total_monthly_write_requests','monthly_writes','requests','period_total'],
  ['total_monthly_storage','monthly_storage_bytes','bytes','gauge'],
  ['total_monthly_billing','monthly_cost','money','cost']
] as const satisfies readonly Field[]
export const upstashLiveFields = [
  ['current_storage','current_storage_bytes','bytes','gauge']
] as const satisfies readonly Field[]
export const upstashLimitFields = [
  ['db_daily_bandwidth_limit','daily_bandwidth_limit_bytes','bytes','limit'],
  ['db_max_clients','client_limit','count','limit'],
  ['db_max_request_size','request_size_limit_bytes','bytes','limit'],
  ['db_disk_threshold','disk_limit_bytes','bytes','limit'],
  ['db_max_entry_size','entry_size_limit_bytes','bytes','limit'],
  ['db_memory_threshold','configured_memory_limit_bytes','bytes','limit'],
  ['db_max_commands_per_second','commands_per_second_limit','commands_per_second','limit'],
  ['db_request_limit','request_limit','commands','limit'],
  ['budget','monthly_budget','money','limit']
] as const satisfies readonly Field[]

export const elevenLabsSubscriptionFields = [
  ['voice_slots_used','voice_slots_used','count','gauge'],
  ['voice_limit','voice_slot_limit','count','limit'],
  ['professional_voice_slots_used','professional_voice_slots_used','count','gauge'],
  ['professional_voice_slots_used_in_workspace','workspace_professional_voice_slots_used','count','gauge'],
  ['professional_voice_limit','professional_voice_slot_limit','count','limit'],
  ['voice_add_edit_counter','voice_add_edits_used','count','gauge'],
  ['max_voice_add_edits','voice_add_edit_limit','count','limit']
] as const satisfies readonly Field[]

export const tursoOrganizationUsageFields = [
  ['rows_read','organization_rows_read','rows','period_total'],
  ['rows_written','organization_rows_written','rows','period_total'],
  ['storage_bytes','organization_storage_bytes','bytes','gauge'],
  ['bytes_synced','organization_bytes_synced','bytes','period_total'],
  ['databases','organization_databases','count','gauge'],
  ['locations','organization_locations','count','gauge'],
  ['groups','organization_groups','count','gauge']
] as const satisfies readonly Field[]
export const tursoPlanFields = [
  ['rowsRead','plan_rows_read_limit','rows','limit'],
  ['rowsWritten','plan_rows_written_limit','rows','limit'],
  ['storage','plan_storage_limit_bytes','bytes','limit'],
  ['bytesSynced','plan_bytes_synced_limit','bytes','limit'],
  ['databases','plan_database_limit','count','limit'],
  ['locations','plan_location_limit','count','limit'],
  ['groups','plan_group_limit','count','limit']
] as const satisfies readonly Field[]

export const sentryOutcomes = ['accepted','filtered','rate_limited','invalid','abuse','client_discard','cardinality_limited'] as const
export const sentryEventCategories = ['error','transaction','replay','profile','profile_chunk','profile_chunk_ui','monitor'] as const

export const supabaseServiceFields = [
  ['total_auth_requests','auth_requests','requests','period_total'],
  ['total_realtime_requests','realtime_requests','requests','period_total'],
  ['total_rest_requests','rest_requests','requests','period_total'],
  ['total_storage_requests','storage_requests','requests','period_total']
] as const satisfies readonly Field[]

export const platformMetrics: Record<string, readonly Metric[]> = {
  neon:[...declared(neonConsumptionFields.slice(3)),...declared(neonProjectUsageFields),
    ...declared(neonProjectGaugeFields),...declared(neonProjectQuotaFields)],
  algolia:[...declared(algoliaUsageFields.slice(2)),['daily_billed_search_requests','requests','period_total']],
  qdrant:[
    ...declared(qdrantUsageFields.slice(2)),['monthly_metered_cost','money','cost'],
    ['monthly_gross_usage_cost','money','cost'],['monthly_usage_discount','money','cost'],
    ['monthly_net_usage_cost','money','cost'],['monthly_prepaid_credits_used','money','period_total'],
    ['cluster_cpu_capacity','cores','limit'],['cluster_ram_capacity_bytes','bytes','limit'],
    ['cluster_disk_capacity_bytes','bytes','limit'],['cluster_gpu_ram_capacity_bytes','bytes','limit']
  ],
  bunny:[...declared(bunnyDailyFields),...declared(bunnyDailyChartFields),
    ...bunnyBillingFields.map(([field,id,unit,kind]):Metric => [id,unit,kind === 'cost' && field !== 'ThisMonthCharges' ? 'gauge' : kind]),
    ...declared(bunnyNestedBillingFields),
    ['monthly_pull_zone_bandwidth_bytes','bytes','period_total'],['monthly_pull_zone_bandwidth_limit_bytes','bytes','limit'],
    ['monthly_pull_zone_charges','money','gauge'],['pull_zone_price_per_byte','money_per_unit','gauge'],
    ['monthly_pull_zone_bandwidth_unlimited','count','gauge'],['pull_zone_optimizer_monthly_price','money_per_unit','gauge'],
    ['automatic_recharge_enabled','count','gauge'],
    ['monthly_pull_zone_credit_usage','credits','gauge'],['monthly_pull_zone_summary_bandwidth_bytes','bytes','period_total'],
    ['monthly_usage_record_amount','money','gauge'],['payment_record_amount','money','gauge'],['refund_record_amount','money','gauge'],
    ['coupon_record_amount','money','gauge'],['affiliate_record_amount','money','gauge'],['usage_invoice_available','count','gauge'],
    ['pending_payment_request_amount','money','gauge'],['pending_payment_request_taxed_amount','money','gauge'],
    ['optimizer_monthly_price_per_zone','money_per_unit','gauge'],['drm_monthly_price_per_library','money_per_unit','gauge'],
    ['drm_price_per_license','money_per_unit','gauge'],['monthly_component_usage_charge','money','gauge'],
    ['monthly_component_quantity','units','gauge']],
  hetzner:[['inbound_traffic_bytes','bytes','gauge'],...declared(hetznerHistoricalMetrics)],
  cloudinary:[
    ...cloudinaryUsageFields.slice(2).flatMap(([,usage,limit,unit]): Metric[] => [[usage,unit,'gauge'],[limit,unit,'limit']]),
    ...declared(cloudinaryCountFields),...declared(cloudinaryMediaFields),
    ['storage_usage_percent','percent','gauge'],['bandwidth_usage_percent','percent','gauge'],
    ['credit_usage_percent','percent','gauge'],['transformation_usage_percent','percent','gauge'],
    ['transformation_breakdown_usage','units','gauge'],
    ['credit_cycle_breakdown','credits','gauge'],['monthly_cycle_credits_used','credits','gauge'],
    ['monthly_cycle_credit_breakdown','credits','gauge'],
    ['admin_hourly_request_limit','requests','limit'],['admin_hourly_requests_remaining','requests','gauge']
  ],
  upstash:[...declared(upstashDailyFields.slice(3)),...declared(upstashMonthlyFields),...declared(upstashLiveFields),...declared(upstashLimitFields),
    ['connections','count','gauge'],['rest_connections','count','gauge'],['keys','count','gauge'],
    ['previous_day_cost','money','cost'],['previous_day_requests','requests','period_total']],
  elevenlabs:[
    ...declared(elevenLabsSubscriptionFields),['characters_remaining','characters','gauge'],['maximum_credit_overage','credits','limit'],
    ['current_overage_cost','money','gauge'],['next_invoice_amount','money','gauge'],
    ['next_invoice_subtotal','money','gauge'],['next_invoice_tax','money','gauge'],
    ['open_invoice_amount','money','gauge'],['open_invoice_subtotal','money','gauge'],['open_invoice_tax','money','gauge'],
    ['daily_workspace_base_usage_cost','money','cost'],['daily_product_base_usage_cost','money','gauge'],
    ['daily_product_billed_quantity','units','period_total'],['daily_workspace_product_credits','credits','period_total'],
    ['overage_unlimited','count','gauge'],['usage_based_billing_entitled','count','gauge'],
    ['subscription_tier','count','gauge'],['subscription_status','count','gauge'],
    ['subscription_billing_period','count','gauge'],['character_refresh_period','count','gauge']
  ],
  turso:[
    ['daily_storage_bytes','bytes','gauge'],
    ...declared(tursoOrganizationUsageFields),...declared(tursoPlanFields),
    ...tursoPlanFields.map(([,id,unit]): Metric => ['active_'+id,unit,'limit']),
    ['upcoming_invoice_amount','money','gauge'],['issued_invoice_amount','money','cost'],
    ['subscription_active_plan','count','gauge'],['subscription_overages_enabled','count','gauge'],
    ['daily_instance_rows_read','rows','period_total'],['daily_instance_rows_written','rows','period_total'],
    ['daily_instance_bytes_synced','bytes','period_total'],['daily_instance_storage_bytes','bytes','gauge'],
    ...['database','instance'].flatMap((scope): Metric[] => [
      ['cycle_'+scope+'_rows_read','rows','period_total'],['cycle_'+scope+'_rows_written','rows','period_total'],
      ['cycle_'+scope+'_bytes_synced','bytes','period_total'],['cycle_'+scope+'_storage_bytes','bytes','gauge']
    ])
  ],
  sentry:[
    ...sentryOutcomes.filter(outcome => outcome !== 'accepted' && outcome !== 'rate_limited').map((outcome): Metric => [outcome + '_attachment_bytes','bytes','period_total']),
    ...sentryOutcomes.map((outcome): Metric => [outcome + '_attachments','count','period_total']),
    ...sentryEventCategories.flatMap(category => sentryOutcomes.map((outcome): Metric => [outcome + '_' + category + '_events','count','period_total'])),
    ...['profile_duration','profile_duration_ui'].flatMap(category => sentryOutcomes.map((outcome): Metric => [outcome + '_' + category + '_ms','ms','period_total']))
  ],
  supabase:[...declared(supabaseServiceFields),['api_requests','requests','gauge'],
    ...['auth','realtime','rest','storage'].map((service):Metric => ['last_hour_'+service+'_requests','requests','gauge']),
    ['disk_provisioned_gb','gigabytes','gauge'],['disk_provisioned_iops','operations_per_second','gauge'],
    ['disk_throughput_bytes_per_second','bytes_per_second','gauge'],['disk_autoscale_growth_percent','percent','gauge'],
    ['disk_autoscale_min_gb','gigabytes','gauge'],['disk_autoscale_max_gb','gigabytes','gauge'],['selected_addons','count','gauge'],
    ['log_retention_days','days','limit'],['backup_retention_days','days','limit'],
    ['function_count_limit','count','limit'],['realtime_concurrent_user_limit','count','limit'],['organization_plan_active','count','gauge']],
  fal:[
    ['daily_billed_usage_cost','money','cost'],['daily_billed_usage_subtotal','money','cost'],
    ['daily_billed_usage_discount','money','cost'],['daily_billing_events','requests','period_total'],
    ['daily_estimated_usage_cost','money','cost'],['daily_estimated_usage_subtotal','money','cost'],
    ['daily_estimated_usage_discount','money','cost'],
    ['focus_invoice_billed_cost','money','cost'],['focus_invoice_unidentified_cost','money','gauge'],
    ['focus_estimated_cost','money','gauge'],
    ['model_usage_quantity','units','gauge'],['model_unit_price','money_per_unit','gauge'],['model_estimated_cost','money','gauge'],
    ['serverless_machine_seconds','seconds','gauge'],['serverless_unit_price','money_per_unit','gauge'],['serverless_estimated_cost','money','gauge'],
    ['model_requests','requests','gauge'],['model_successful_requests','requests','gauge'],['model_failed_requests','requests','gauge'],
    ['serverless_requests','requests','gauge'],['serverless_successful_requests','requests','gauge'],['serverless_failed_requests','requests','gauge'],
    ['model_billable_seconds','seconds','gauge'],['serverless_billable_seconds','seconds','gauge'],
    ['organization_usage_quantity','units','gauge'],['organization_estimated_cost','money','gauge']
  ]
}
