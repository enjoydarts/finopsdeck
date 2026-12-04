type CloudflareWorkersProduct = 'workers' | 'd1' | 'kv'
type OperationUnit = 'requests' | 'rows' | 'count' | 'ms'

function paidMeter(product:CloudflareWorkersProduct, name:string, unit:OperationUnit, allowance:string,
  serviceNames:readonly string[], units:readonly string[]) {
  const stem = product === 'workers' ? 'workers_standard' : product
  const scope = product === 'workers' ? name : product + '.' + name
  return {
    product, name, unit, allowance, serviceNames, units,
    meteredKey:stem + '_metered_' + name, includedKey:stem + '_included_' + name,
    sourceRef:'cloudflare.workers-paid.' + scope,
    ...(unit !== 'ms' && {count:true as const})
  }
}

// The D1 and KV names and labels come from Cloudflare's public WORKERS_PAID rate catalog.
// Use the product pricing references for the amount included in a verified monthly subscription.
// https://developers.cloudflare.com/api/resources/billing/subresources/rate_plans/methods/get/
// https://developers.cloudflare.com/d1/platform/pricing/
// https://developers.cloudflare.com/kv/platform/pricing/
export const cloudflareWorkersPaidMeters = [
  paidMeter('workers','requests','requests','10000000',['workers standard','workers standard requests'],['request','requests']),
  paidMeter('workers','cpu_ms','ms','30000000',['workers standard','workers standard cpu time'],['ms','cpu milliseconds','milliseconds']),
  paidMeter('d1','rows_read','rows','25000000000',['d1_rows_read','d1 - rows read'],['count','row','rows']),
  paidMeter('d1','rows_written','rows','50000000',['d1_rows_written','d1 - rows written'],['count','row','rows']),
  paidMeter('kv','keys_read','count','10000000',['worker_kv_reads','kv reads (first 10 million are included)'],['count','key','keys']),
  paidMeter('kv','keys_written','count','1000000',['worker_kv_writes','kv writes'],['count','key','keys']),
  paidMeter('kv','keys_deleted','count','1000000',['worker_kv_deletes','kv deletes'],['count','key','keys']),
  paidMeter('kv','list_requests','requests','1000000',['worker_kv_lists','kv lists'],['count','request','requests'])
] as const

const storageUnits = ['gb-month','gb-months','gigabyte-month','gigabyte-months'] as const
export const cloudflareDbStorageMeters = [
  {product:'d1',name:'storage',unit:'byte_months',meteredKey:'d1_metered_storage',
    serviceNames:['d1_storage','d1 - storage'],units:storageUnits,exponent:9},
  {product:'kv',name:'storage',unit:'byte_months',meteredKey:'kv_metered_storage',
    serviceNames:['worker_kv_storage','kv storage'],units:storageUnits,exponent:9}
] as const
