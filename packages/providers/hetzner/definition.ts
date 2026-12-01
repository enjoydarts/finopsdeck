export const hetznerMetrics=[
  ['project_resource_count','count','gauge'],['provisioned_cores','cores','gauge'],['provisioned_memory_gb','gigabytes','gauge'],
  ['provisioned_disk_gb','gigabytes','gauge'],['volume_size_gb','gigabytes','gauge'],['image_stored_gb','gigabytes','gauge'],
  ['image_disk_gb','gigabytes','gauge'],['ip_assigned','count','gauge'],['backup_enabled','count','gauge'],
  ['max_connections','count','limit'],['max_services','count','limit'],['max_targets','count','limit'],['max_certificates','count','limit'],
  ['list_hourly_net','money_per_hour','gauge'],['list_hourly_gross','money_per_hour','gauge'],
  ['list_monthly_net','money_per_unit','gauge'],['list_monthly_gross','money_per_unit','gauge'],
  ['list_gb_month_net','money_per_unit','gauge'],['list_gb_month_gross','money_per_unit','gauge'],
  ['list_tb_traffic_net','money_per_unit','gauge'],['list_tb_traffic_gross','money_per_unit','gauge'],
  ['backup_price_percent','percent','gauge'],['vat_rate','percent','gauge'],
  ['daily_sampled_peak_open_connections','count','gauge'],['daily_sampled_peak_connections_per_second','connections_per_second','gauge'],
  ['daily_sampled_peak_requests_per_second','requests_per_second','gauge'],
  ['daily_sampled_peak_packets_in_per_second','packets_per_second','gauge'],['daily_sampled_peak_packets_out_per_second','packets_per_second','gauge']
] as const
