export const entityCostMetrics = {
  datawarehouse:'daily_warehouse_usage_cost',
  service:'daily_service_usage_cost',
  clickpipe:'daily_clickpipe_usage_cost'
} as const

export const entityMeterMetrics = {
  storageCHC:'daily_storage_cost',
  backupCHC:'daily_backup_cost',
  computeCHC:'daily_compute_cost',
  dataTransferCHC:'daily_clickpipe_transfer_cost',
  initialLoadCHC:'daily_clickpipe_initial_load_cost',
  publicDataTransferCHC:'daily_public_transfer_cost',
  interRegionTier1DataTransferCHC:'daily_inter_region_tier1_cost',
  interRegionTier2DataTransferCHC:'daily_inter_region_tier2_cost',
  interRegionTier3DataTransferCHC:'daily_inter_region_tier3_cost',
  interRegionTier4DataTransferCHC:'daily_inter_region_tier4_cost'
} as const

export const usageCostMetrics = ['daily_usage_cost',...Object.values(entityCostMetrics),...Object.values(entityMeterMetrics)] as const
const inferenceCreditMetrics = ['daily_inference_usage_cost','daily_model_usage_cost','daily_inference_meter_cost'] as const
export const inferenceUsageCostMetrics = [...inferenceCreditMetrics,'daily_inference_tokens','inference_price_per_million_tokens'] as const
export const creditBalanceMetrics = ['current_remaining_credits','credit_balance_remaining','credit_balance_granted','credit_balance_spent'] as const

export const clickHouseCloudMetrics = [
  ...[...usageCostMetrics,...inferenceCreditMetrics].map(id => [id,'credits','period_total'] as const),
  ['daily_inference_tokens','units','period_total'],
  ['inference_price_per_million_tokens','credits','gauge'],
  ...creditBalanceMetrics.map(id => [id,'credits','balance'] as const)
] as const
