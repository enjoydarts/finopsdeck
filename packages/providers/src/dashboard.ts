import {
  createProviderDashboard, type ProviderDashboardDefinition, type ProviderDashboardLayout
} from '../../plugin-sdk/src/dashboard.ts'
import {findProvider} from './catalog.ts'
import {findProviderContract} from './provider-contract.ts'
import {clickHouseCloudMetrics} from '../clickhouse_cloud/metrics.ts'
import {posthogHistoryMetrics} from '../posthog/history-meters.ts'

const layouts = new Map<string, ProviderDashboardLayout>([
  ['sentry',{
    charts:{'sentry.api_stats_request_limit':'point','sentry.api_stats_requests_remaining':'point',
      'sentry.api_stats_concurrent_limit':'point','sentry.api_stats_concurrent_remaining':'point'}
  }],
  ['mailjet',{
    sections:[{id:'resources',label:'resources',metricIds:['mailjet.sent_campaigns_count',
      'mailjet.campaign_messages_processed','mailjet.campaign_messages_delivered',
      'mailjet.campaign_messages_opened','mailjet.campaign_messages_clicked']}]
  }],
  ['posthog',{
    sections:[{id:'usage',label:'usage',metricIds:posthogHistoryMetrics.map(([key]) => 'posthog.' + key)}]
  }],
  ['dataforseo',{
    sections:[{id:'billing',label:'billing',metricIds:[
      'dataforseo.daily_task_reported_cost','dataforseo.daily_spend','dataforseo.minute_spend'
    ]}]
  }],
  ['nanogpt',{
    sections:[{id:'billing',label:'billing',metricIds:[
      'nanogpt.daily_key_net_cost','nanogpt.daily_key_gross_usd','nanogpt.daily_key_refunded_usd',
      'nanogpt.daily_model_net_cost','nanogpt.daily_model_gross_usd','nanogpt.daily_model_refunded_usd'
    ]}]
  }],
  ['moonshot',{
    sections:[{id:'billing',label:'billing',metricIds:[
      'moonshot.daily_billed_fee','moonshot.daily_recharge_deduction','moonshot.daily_voucher_deduction',
      'moonshot.daily_product_fee','moonshot.daily_product_recharge_deduction','moonshot.daily_product_voucher_deduction',
      'moonshot.cumulative_consumption','moonshot.cumulative_recharges','moonshot.cumulative_vouchers'
    ]}]
  }],
  ['hanzo',{
    sections:[{id:'billing',label:'billing',metricIds:[
      'hanzo.daily_reported_spend','hanzo.daily_product_spend','hanzo.daily_llm_reported_cost','hanzo.amount_due','hanzo.routed_recorded_cost',
      'hanzo.invoice_amount_due','hanzo.invoice_amount_paid','hanzo.invoice_subtotal','hanzo.invoice_tax'
    ]}]
  }],
  ['clickhouse_cloud', {
    sections: [{id:'billing',label:'billing',metricIds:clickHouseCloudMetrics
      .filter(([,unit,kind]) => unit === 'credits' && kind === 'period_total').map(([id]) => 'clickhouse_cloud.' + id)}]
  }],
  ['elastic_cloud', {
    sections: [{id:'billing',label:'billing',metricIds:[
      'elastic_cloud.paid_invoice_total','elastic_cloud.daily_consumption',
      'elastic_cloud.daily_instance_consumption','elastic_cloud.daily_sku_consumption'
    ]}]
  }],
  ['datadog', {
    sections: [{id:'billing',label:'billing',metricIds:['datadog.estimated_cost','datadog.projected_cost','datadog.historical_cost']}]
  }],
  ['scaleway', {
    sections: [{id:'billing',label:'billing',metricIds:[
      'scaleway.current_month_consumption','scaleway.current_month_discount','scaleway.current_month_tax',
      'scaleway.invoice_taxed_total','scaleway.invoice_untaxed_total','scaleway.invoice_tax',
      'scaleway.invoice_discount','scaleway.invoice_before_discount'
    ]}]
  }],
  ['vercel', {
    sections: [{id:'billing',label:'billing',metricIds:['vercel.daily_billed_cost','vercel.daily_effective_cost']}]
  }],
  ['twilio', {
    sections: [{id:'billing',label:'billing',metricIds:['twilio.daily_account_usage_cost','twilio.daily_group_product_price',
      'twilio.daily_category_price','twilio.daily_reported_usage_cost']}]
  }],
  ['plivo',{
    sections:[{id:'billing',label:'billing',metricIds:[
      'plivo.daily_reported_spend','plivo.closed_month_reported_spend','plivo.month_to_date_reported_spend',
      'plivo.daily_subaccount_spend','plivo.daily_product_spend','plivo.daily_product_surcharge','plivo.reported_other_charge_amount'
    ]}]
  }],
  ['telnyx',{
    sections:[{id:'billing',label:'billing',metricIds:['telnyx.daily_product_cost','telnyx.invoice_paid']}],
    charts:{'telnyx.invoice_paid':'point','telnyx.managed_rollup_billing':'point','telnyx.managed_custom_pricing':'point'}
  }],
  ['turso', {
    sections: [{id:'billing',label:'billing',metricIds:['turso.issued_invoice_amount','turso.upcoming_invoice_amount']}]
  }],
  ['bunny', {
    sections: [{id:'billing',label:'billing',metricIds:['bunny.monthly_reported_charges','bunny.monthly_usage_record_amount',
      'bunny.monthly_pull_zone_charges','bunny.monthly_component_usage_charge','bunny.monthly_tax_charges']}]
  }],
  ['elevenlabs', {
    sections: [{id:'billing',label:'billing',metricIds:['elevenlabs.daily_workspace_base_usage_cost','elevenlabs.daily_product_base_usage_cost',
      'elevenlabs.open_invoice_amount','elevenlabs.next_invoice_amount','elevenlabs.current_overage_cost',
      'elevenlabs.open_invoice_subtotal','elevenlabs.open_invoice_tax','elevenlabs.next_invoice_subtotal','elevenlabs.next_invoice_tax']}]
  }],
  ['cloudflare', {
    sections: [
      {id:'billing', label:'billing', metricIds:[
        'cloudflare.current_period_billed_usage_cost', 'cloudflare.daily_billed_usage_cost',
        'cloudflare.other_billed_usage_cost', 'cloudflare.daily_other_billed_usage_cost'
      ]},
      {id:'workers', label:'workers', serviceKeys:['workers']},
      {id:'d1', label:'d1', serviceKeys:['d1'], metricIds:[
        'cloudflare.d1_analytics_rows_read', 'cloudflare.d1_analytics_rows_written', 'cloudflare.d1_storage'
      ]},
      {id:'r2', label:'r2', serviceKeys:['r2']},
      {id:'kv', label:'kv', serviceKeys:['kv']},
      {id:'workers-ai', label:'workersAi', serviceKeys:['workers_ai']},
      {id:'vectorize', label:'vectorize', serviceKeys:['vectorize']},
      {id:'images', label:'images', serviceKeys:['images']},
      {id:'stream', label:'stream', serviceKeys:['stream']}
    ],
    charts: {'cloudflare.workers_analytics_cpu_ms':'line'}
  }],
  ['upstash', {
    sections: [
      {id:'usage', label:'redis', metricIds:['upstash.daily_commands', 'upstash.previous_day_requests']},
      {id:'billing', label:'billing', metricIds:['upstash.previous_day_cost', 'upstash.monthly_cost']},
      {id:'resources', label:'resources', metricIds:['upstash.current_storage_bytes', 'upstash.monthly_storage_bytes']},
      {id:'limits', label:'limits'},
      {id:'vector', label:'upstashVector', serviceKeys:['vector'],
        metricIds:['upstash.vector_reported_cost','upstash.vector_resource_monthly_reported_cost']},
      {id:'search', label:'upstashSearch', serviceKeys:['search'],
        metricIds:['upstash.search_reported_cost','upstash.search_resource_monthly_reported_cost']},
      {id:'qstash', label:'qstash', serviceKeys:['qstash'],
        metricIds:['upstash.qstash_daily_cost','upstash.qstash_monthly_reported_cost']}
    ],
    charts: {'upstash.monthly_cost':'line'}
  }],
  ['openrouter', {
    sections: [
      {id:'usage', label:'activity', metricIds:['openrouter.daily_inference_cost', 'openrouter.daily_requests']},
      {id:'balance', label:'balance', metricIds:[
        'openrouter.remaining_credits', 'openrouter.credits_used', 'openrouter.credits_purchased'
      ]}
    ],
    charts: {'openrouter.credits_used':'point', 'openrouter.credits_purchased':'point'}
  }]
])

const dashboards = new Map<string, ProviderDashboardDefinition>()

export function findProviderDashboard(providerId: string): ProviderDashboardDefinition | undefined {
  const existing = dashboards.get(providerId)
  if (existing) return existing
  const provider = findProvider(providerId)
  const contract = findProviderContract(providerId)
  if (!provider || !contract) return undefined
  const dashboard = createProviderDashboard(contract.metrics, provider.metrics, layouts.get(providerId))
  dashboards.set(providerId, dashboard)
  return dashboard
}
