import {previousUtcDay} from './time.ts'

export const brightDataCostViews = [
  ['products','daily_product_cost'],['types','daily_type_cost'],['zones','daily_zone_cost'],
  ['datasets','daily_dataset_cost'],['web_apis','daily_web_api_cost'],['collectors','daily_collector_cost'],
  ['ws_api_snaps','daily_web_snapshot_cost'],['snapshots','daily_dataset_snapshot_cost']
] as const
export function brightDataExport(dimension:typeof brightDataCostViews[number][0],asOf:string) {
  const {periodStart,periodEnd}=previousUtcDay(asOf)
  return {dimension,filters:{},from:periodStart.slice(0,10),to:periodEnd.slice(0,10)}
}
