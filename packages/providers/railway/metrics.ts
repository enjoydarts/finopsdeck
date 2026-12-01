import type {ProviderMetric} from '../src/provider-registration.ts'

export const resourceMeters = {
  MEMORY_USAGE_GB:['memory_gb_minutes','gb_minutes'],
  CPU_USAGE:['vcpu_minutes','vcpu_minutes'],
  NETWORK_TX_GB:['egress_gb','gigabytes'],
  DISK_USAGE_GB:['disk_gb_minutes','gb_minutes'],
  BACKUP_USAGE_GB:['backup_gb_minutes','gb_minutes']
} as const
export const agentMeters = {
  AGENT_SPEND_USD:'daily_agent_spend',
  AGENT_INPUT_TOKENS:'daily_agent_input_tokens',
  AGENT_OUTPUT_TOKENS:'daily_agent_output_tokens',
  AGENT_CACHE_READ_TOKENS:'daily_agent_cache_read_tokens',
  AGENT_CACHE_WRITE_TOKENS:'daily_agent_cache_write_tokens'
} as const
export const railwayMetrics: readonly ProviderMetric[] = [
  ['compute_soft_limit','money','limit'],['agent_hard_limit','money','limit'],['agent_soft_limit','money','limit'],
  ['agent_spend','money','cost'],['agent_remaining_percent','percent','gauge'],
  ['trial_days_remaining','days','gauge'],['spend_commitment_minimum','money','gauge'],
  ...Object.values(resourceMeters).flatMap(([suffix,unit]):ProviderMetric[]=>[
    ['daily_'+suffix,unit,'period_total'],['daily_service_'+suffix,unit,'period_total'],['estimated_'+suffix,unit,'gauge']
  ]),
  ['daily_agent_spend','money','gauge'],
  ...Object.values(agentMeters).filter(id=>id!=='daily_agent_spend').map((id):ProviderMetric=>[id,'tokens','period_total'])
]
