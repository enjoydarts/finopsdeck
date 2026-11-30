import type { MetricKind, Unit } from '../../plugin-sdk/src/types.ts'

type Metric = readonly [string, Unit, MetricKind]
type UsageField = readonly [field: string, metric: string, unit: Unit]
const completionTokens = [
  'input_tokens','output_tokens','input_cached_tokens','input_uncached_tokens','input_cache_write_tokens',
  'input_cache_write_30m_tokens','input_cache_write_12h_tokens','input_text_tokens','output_text_tokens',
  'input_cached_text_tokens','input_audio_tokens','output_audio_tokens','input_cached_audio_tokens',
  'input_image_tokens','output_image_tokens','input_cached_image_tokens'
]
export const openaiUsageFields: Readonly<Record<string,readonly UsageField[]>> = {
  completions: [
    ...completionTokens.map((field): UsageField => [field,'daily_completion_' + field,'tokens']),
    ['num_model_requests','daily_completion_requests','requests']
  ],
  decisions: [...completionTokens.map((field): UsageField => [field,'daily_decision_' + field,'tokens']),['num_model_requests','daily_decision_requests','requests']],
  embeddings: [['input_tokens','daily_embedding_input_tokens','tokens'],['num_model_requests','daily_embedding_requests','requests']],
  moderations: [['input_tokens','daily_moderation_input_tokens','tokens'],['num_model_requests','daily_moderation_requests','requests']],
  images: [['images','daily_images','count'],['num_model_requests','daily_image_requests','requests']],
  audio_speeches: [['characters','daily_speech_characters','characters'],['num_model_requests','daily_speech_requests','requests']],
  audio_transcriptions: [['seconds','daily_transcription_ms','ms'],['num_model_requests','daily_transcription_requests','requests']],
  vector_stores: [['usage_bytes','daily_vector_store_bytes','bytes']],
  code_interpreter_sessions: [['num_sessions','daily_code_interpreter_sessions','count']],
  file_searches: [['num_requests','daily_file_search_requests','requests']],
  web_searches: [['num_requests','daily_web_search_requests','requests'],['num_model_requests','daily_web_search_model_requests','requests']]
}
export const anthropicUsageFields = [
  'uncached_input_tokens','cache_read_input_tokens','output_tokens','total_tokens','ephemeral_1h_input_tokens','ephemeral_5m_input_tokens'
] as const
export const priorityMetrics: Readonly<Record<string,readonly Metric[]>> = {
  aws:[['plan_seconds_remaining','seconds','gauge'],['free_tier_used','units','period_total'],['free_tier_forecast','units','period_total'],['free_tier_limit','units','limit'],['free_tier_remaining','units','gauge']],
  openai:[['monthly_spend_alert','money','limit'],['monthly_spend_limit','money','limit'],...Object.values(openaiUsageFields).flat().map(([,id,unit]): Metric => [id,unit,id === 'daily_vector_store_bytes' ? 'gauge' : 'period_total'])],
  anthropic:[...anthropicUsageFields.map((key): Metric => ['daily_' + key,'tokens','period_total']),['daily_web_search_requests','requests','period_total'],['daily_usage_requests','requests','period_total']],
  betterstack:[['previous_day_product_cost','money','cost'],['included_quantity','units','limit'],['included_spend','money','limit'],['plan_price','money','gauge'],['price_quantity','units','gauge']],
  digitalocean:[['prepaid_balance','money','balance'],['prepaid_spend_limit','money','limit'],['top_up_threshold','money','limit'],['top_up_amount','money','gauge'],['daily_ledger_amount','money','gauge'],['month_to_date_balance','money','balance'],['invoice_total','money','cost']],
  github:[['hard_budget','money','limit'],['soft_budget','money','limit'],['daily_ai_gross_amount','money','gauge'],['daily_ai_discount_amount','money','gauge'],
    ...['gross','discount','net'].map((s): Metric => ['daily_ai_' + s + '_credits','credits','period_total']),
    ['daily_metered_cost','money','cost'],['daily_net_cost','money','cost'],['daily_gross_amount','money','gauge'],['daily_discount_amount','money','gauge'],
    ...['gross','discount','net'].map((s): Metric => ['daily_' + s + '_quantity','units','period_total'])],
  railway:[['compute_soft_limit','money','limit'],['agent_hard_limit','money','limit'],['agent_soft_limit','money','limit'],['agent_spend','money','cost'],['agent_remaining_percent','percent','gauge'],
    ...['daily_memory_gb_minutes','daily_vcpu_minutes','daily_egress_gb','daily_disk_gb_minutes','daily_backup_gb_minutes'].map((id): Metric => [id,'units','period_total'])],
  grafana:[['previous_month_product_charge','money','cost'],['previous_month_included','units','limit'],['previous_month_used','units','period_total'],['previous_month_overage','units','period_total']],
  vercel:[['daily_effective_cost','money','gauge'],['daily_consumed_quantity','units','period_total'],['daily_pricing_quantity','units','period_total']],
  scaleway:[['current_month_billed_quantity','units','period_total'],['current_month_discount','money','gauge'],
    ['invoice_taxed_total','money','cost'],['invoice_untaxed_total','money','gauge'],['invoice_tax','money','gauge'],['invoice_discount','money','gauge'],['invoice_before_discount','money','gauge'],['current_month_tax','money','gauge']],
  mistral:[['daily_api_requests','requests','period_total'],['daily_billing_quantity','units','period_total'],['daily_billing_requests','requests','period_total'],['requests_per_second_limit','requests_per_second','limit'],['tokens_per_minute_limit','tokens','limit'],['tokens_per_month_limit','tokens','limit'],['api_spend_against_limit','money','gauge'],['vibe_spend_against_limit','money','gauge'],['spend_limit_remaining','money','gauge']]
}
