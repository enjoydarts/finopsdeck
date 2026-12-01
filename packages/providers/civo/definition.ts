import type {ProviderDefinition,ProviderMetric} from '../src/provider-registration.ts'

export const civoQuotaFields=[
  ['instance_count','instances','count'],['cpu_core','cpu_cores','cores'],
  ['ram_mb','memory_mb','megabytes'],['disk_gb','disk_gb','gigabytes'],
  ['disk_volume_count','volumes','count'],['disk_snapshot_count','snapshots','count'],
  ['public_ip_address','public_ip_addresses','count'],['subnet_count','subnets','count'],
  ['network_count','networks','count'],['security_group','security_groups','count'],
  ['security_group_rule','security_group_rules','count'],['port_count','ports','count'],
  ['loadbalancer_count','load_balancers','count'],['objectstore_gb','object_storage_gb','gigabytes'],
  ['database_count','databases','count'],['database_snapshot_count','database_snapshots','count'],
  ['database_cpu_core','database_cores','cores'],['database_ram_mb','database_memory_mb','megabytes'],
  ['database_disk_gb','database_disk_gb','gigabytes']
] as const
export const civoQuotaCounters=[
  ['clusters_lifetime_count','count','counter'],['clusters_current_count','count','gauge'],['instances_lifetime_count','count','counter']
] as const
const quotaMetrics=[...civoQuotaFields.flatMap(([,key,unit]):ProviderMetric[]=>[
  [key+'_used',unit,'gauge'],[key+'_limit',unit,'limit']
]),...civoQuotaCounters]
export const civoUsageFamilies=['daily','month_to_date'] as const
export const civoUsageMetrics=['reported_usage_hours','peak_volume_size_gb','metered_resource_count'] as const
const usageMetrics=civoUsageFamilies.flatMap((scope):ProviderMetric[]=>[
  [scope+'_reported_usage_hours','hours','period_total'],[scope+'_peak_volume_size_gb','gigabytes','gauge'],
  [scope+'_metered_resource_count','count','period_total']
])
const regions:ProviderMetric[]=[['visible_region_count','count','gauge'],['region_is_default','count','gauge'],
  ['region_out_of_capacity','count','gauge']]
const sizes:ProviderMetric[]=[['size_cores','cores','gauge'],['size_memory_mb','megabytes','gauge'],
  ['size_disk_gb','gigabytes','gauge'],['size_selectable','count','gauge']]
export const civoDefinition:ProviderDefinition={
  id:'civo',name:'Civo',category:'cloud',origin:'https://api.civo.com',docsUrl:'https://www.civo.com/api/quota',
  auth:'api_key',risk:'broad',capabilities:['usage','quota'],resources:true,history:'day',maxRequests:5,
  metrics:[...quotaMetrics,...usageMetrics,...regions,...sizes],
  metadata:Object.fromEntries([...quotaMetrics,...usageMetrics,...regions,...sizes].map(([key])=>[key,{
    scope:quotaMetrics.some(([id])=>id===key)||key==='visible_region_count'||key.endsWith('_metered_resource_count')?'account':'resource',
    grain:key.startsWith('daily_')?'daily':key.startsWith('month_to_date_')?'monthly':'instant',
    aggregation:usageMetrics.some(([id])=>id===key)?'none':'last',history:key.startsWith('daily_'),
    sourceDocsUrl:'https://www.civo.com/api/'+(key.startsWith('size_')?'sizes':key.includes('region_')?'regions':
      usageMetrics.some(([id])=>id===key)?'charges':'quota')
  }]))
}
