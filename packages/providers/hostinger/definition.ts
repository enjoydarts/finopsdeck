import type {ProviderDefinition,ProviderMetric} from '../src/provider-registration.ts'
export const hostingerDocs='https://developers.hostinger.com/openapi/openapi.json'
export const vpsCapacity=[['cpus','vps_cpus','cores'],['memory','vps_memory_mb','megabytes'],['disk','vps_disk_mb','megabytes'],['bandwidth','vps_monthly_traffic_mb','megabytes']] as const
export const gpuCapacity=[['pool','gpus','gpu_count','count'],['pool','vram','gpu_vram_bytes','bytes'],['pool_instance','cpu_cores','gpu_cpu_cores','cores'],
  ['pool_instance','ram','gpu_ram_bytes','bytes'],['pool_instance','storage','gpu_storage_bytes','bytes'],['pool_instance','price_per_hour','gpu_hourly_rate','credits_per_hour']] as const
export const vpsFields=[['cpu_usage','vps_cpu_percent','%','percent'],['ram_usage','vps_ram_used_bytes','bytes','bytes'],['disk_space','vps_disk_used_bytes','bytes','bytes'],
  ['outgoing_traffic','vps_outgoing_traffic_bytes','bytes','bytes'],['incoming_traffic','vps_incoming_traffic_bytes','bytes','bytes'],['uptime','vps_uptime_ms','milliseconds','ms']] as const
export const gpuFields=[['cpu_percentage','gpu_cpu_percent','percent'],['memory_used','gpu_memory_used_bytes','bytes'],
  ['gpu_percentage','gpu_utilization_percent','percent'],['gpu_memory_used','gpu_device_memory_used_bytes','bytes'],['gpu_tflops','gpu_throughput','tflops']] as const
export const reachMeters=[['emails','emails'],['recipients','count'],['ai_credits','credits']] as const
export const subscriptionMetrics:ProviderMetric[]=[['active_subscriptions','count','gauge'],['subscription_state','count','gauge'],['billing_cadence','count','gauge'],
  ['automatic_renewal','count','gauge'],['subscription_price','money','gauge'],['scheduled_renewal_quote','money','gauge'],['days_until_expiry','days','gauge'],['days_until_next_charge','days','gauge']]
const metrics:ProviderMetric[]=[...subscriptionMetrics,['catalog_period_price','money_per_unit','gauge'],['catalog_first_period_price','money_per_unit','gauge'],
  ['vps_state','count','gauge'],...vpsCapacity.map(([,key,unit]):ProviderMetric=>[key,unit,'gauge']),
  ...vpsFields.map(([,key,,unit]):ProviderMetric=>[key,unit,'gauge']),['gpu_state','count','gauge'],
  ...gpuCapacity.map(([,,key,unit]):ProviderMetric=>[key,unit,'gauge']),...gpuFields.map(([,key,unit]):ProviderMetric=>[key,unit,'gauge']),
  ...reachMeters.flatMap(([meter,unit])=>['used','limit','remaining'].map((suffix):ProviderMetric=>['reach_'+meter+'_'+suffix,unit,suffix==='limit'?'limit':'gauge']))]
export const hostingerDefinition:ProviderDefinition={id:'hostinger',name:'Hostinger',category:'cloud',auth:'api_token',risk:'broad',
  origin:'https://developers.hostinger.com',docsUrl:hostingerDocs,capabilities:['subscription','usage','quota'],resources:true,history:'day',maxRequests:11,
  metrics,metadata:Object.fromEntries(metrics.map(([key])=>[key,{scope:key==='active_subscriptions'?'account':'resource',aggregation:'last',grain:'instant',
    sourceDocsUrl:hostingerDocs,history:vpsFields.some(([,k])=>k===key)}]))}
