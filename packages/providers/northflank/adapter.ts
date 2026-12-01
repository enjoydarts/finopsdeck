import { currency, decimal, instant, object, previousUtcDay, ProviderError, type ProviderContext, type Unit } from '../../plugin-sdk/src/index.ts'
import type { Adapter, RawMetric, ReadContext } from '../src/collectors.ts'
import { dimensionId, nonnegative } from '../src/usage-quantities.ts'

export const northflankUsageDocs = 'https://northflank.com/docs/v1/api/org/billing/list-usage'
export const northflankInvoiceDocs = 'https://northflank.com/docs/v1/api/org/billing/list-invoices'
export const northflankCreditDocs = 'https://northflank.com/docs/v1/api/org/billing/get-credit-balance'
const invoicePageSize = 50
const invoicePages = 4
export const northflankRequestBudget = 2 + invoicePages

type NativeField = readonly [field:string,metric:string,unit:Unit]
const paasFields = [
  ['vcpuHours','paas_vcpu_hours','vcpu_hours'],['memoryGiBHours','paas_memory_gib_hours','gib_hours'],
  ['storageGiBHours','paas_storage_gib_hours','gib_hours'],['gpuSpotHours','paas_spot_gpu_hours','gpu_hours'],
  ['gpuOnDemandHours','paas_on_demand_gpu_hours','gpu_hours']
] as const satisfies readonly NativeField[]
const buildFields = [
  ['vcpuHours','paas_build_vcpu_hours','vcpu_hours'],['memoryGiBHours','paas_build_memory_gib_hours','gib_hours'],
  ['duration','paas_build_seconds','seconds']
] as const satisfies readonly NativeField[]
const runFields = [
  ['vcpuHours','paas_run_vcpu_hours','vcpu_hours'],['memoryGiBHours','paas_run_memory_gib_hours','gib_hours'],
  ['duration','paas_run_seconds','seconds']
] as const satisfies readonly NativeField[]
const byocFields = [
  ['vcpuHours','byoc_vcpu_hours','vcpu_hours'],['memoryGiBHours','byoc_memory_gib_hours','gib_hours'],
  ['gpuMemoryGiBHours','byoc_gpu_memory_gib_hours','gib_hours'],['clusterHours','byoc_cluster_hours','hours']
] as const satisfies readonly NativeField[]
const egressFields = [['hours','egress_ip_hours','hours']] as const satisfies readonly NativeField[]
const balancerFields = [['hours','load_balancer_hours','hours']] as const satisfies readonly NativeField[]
export const northflankQuantityFields = [...paasFields,...buildFields,...runFields,...byocFields,...egressFields,...balancerFields]

const categoryPrices = {
  paas:[['total','paas_cost'],['cpu','paas_cpu_cost'],['memory','paas_memory_cost'],
    ['storage','paas_storage_cost'],['gpu','paas_gpu_cost']],
  byoc:[['total','byoc_cost'],['vcpu','byoc_vcpu_cost'],['memory','byoc_memory_cost'],
    ['gpuMemory','byoc_gpu_memory_cost'],['cluster','byoc_cluster_cost']],
  egressIp:[['total','egress_ip_cost']],loadBalancer:[['total','load_balancer_cost']]
} as const
export const northflankCategoryCostKeys = Object.values(categoryPrices).flat().map(([,key])=>key)

function timestamp(value: unknown): string {
  const seconds = Number(decimal(value,true))
  if (!Number.isSafeInteger(seconds) || seconds > 253402300799) throw new ProviderError('invalid_response')
  return new Date(seconds * 1000).toISOString()
}

function teamId(value: unknown): string | undefined {
  if (value === undefined) return undefined
  const scope = object(value)
  if (scope.entityType !== 'team' || typeof scope.entityId !== 'string' || !scope.entityId.isWellFormed()) {
    throw new ProviderError('invalid_response')
  }
  return dimensionId('team',scope.entityId)
}

function optionalObject(value:unknown) {
  return value == null ? {} : object(value)
}

function dailyUsage(payload:Record<string,unknown>, ctx:ReadContext):RawMetric[] {
  const period = previousUtcDay(ctx.asOf)
  const data = object(payload.data)
  const pagination = object(payload.pagination)
  const resourceId = teamId(data.scope)
  if (data.granularity !== 'day' || !Array.isArray(data.usage) || data.usage.length > 1 ||
      pagination.hasNextPage !== false || decimal(pagination.count,true) !== String(data.usage.length) ||
      (pagination.unit !== undefined && pagination.unit !== 'days')) throw new ProviderError('invalid_response')
  function checkPeriod(value:unknown) {
    const reported = object(value)
    if (timestamp(reported.start) !== period.periodStart || timestamp(reported.end) !== period.periodEnd) {
      throw new ProviderError('invalid_response')
    }
  }
  if (data.window !== undefined || data.usage.length) checkPeriod(data.window)
  if (!data.usage.length) return []
  const row = object(data.usage[0])
  if (timestamp(row.timestamp) !== period.periodStart) throw new ProviderError('invalid_response')
  if (row.period !== undefined) checkPeriod(row.period)
  if (resourceId && [row.byoc,row.egressIp,row.loadBalancer].some(value=>value != null)) throw new ProviderError('invalid_response')
  const details = resourceId ? {...period,resourceId,coverage:'resource' as const} : {...period,coverage:'account' as const}
  const result:RawMetric[] = []
  function price(key:string,value:unknown) {
    if (value != null) result.push([key,decimal(value),{...details,currency:currency(row.currency)}])
  }
  price(resourceId ? 'team_daily_cost' : 'daily_cost',row.total)
  for (const [category,fields] of Object.entries(categoryPrices)) {
    const prices = optionalObject(optionalObject(row[category]).price)
    for (const [field,key] of fields) price(key,prices[field])
  }
  function quantities(values:Record<string,unknown>, fields:readonly NativeField[]) {
    for (const [field,key] of fields) {
      if (values[field] != null) result.push([key,nonnegative(values[field]),details])
    }
  }
  const paas = optionalObject(optionalObject(row.paas).usage)
  quantities(paas,paasFields)
  quantities(optionalObject(paas.build),buildFields)
  quantities(optionalObject(paas.run),runFields)
  quantities(optionalObject(optionalObject(row.byoc).usage),byocFields)
  quantities(optionalObject(optionalObject(row.egressIp).usage),egressFields)
  quantities(optionalObject(optionalObject(row.loadBalancer).usage),balancerFields)
  return result
}

export const northflankUsage: Adapter = {
  path:'/v1/billing/usage?granularity=day&removeLegacyFields=true',auth:'bearer',source:'northflank-daily-usage',
  refreshMetrics:['daily_cost','team_daily_cost',...northflankCategoryCostKeys,...northflankQuantityFields.map(([,key])=>key)],
  window:'previous_utc_day_start_end_time_unix_camel',history:'day',allowEmpty:true,decode:dailyUsage
}

export const northflankCredits: Adapter = {
  path:'/v1/billing/credit-balance',auth:'bearer',source:'northflank-credit-balance',optionalPermission:true,allowEmpty:true,
  refreshMetrics:['available_credit','pending_credit','available_grant_credit','pending_grant_credit','customer_balance_adjustment'],
  decode(payload,ctx) {
    const data = object(payload.data)
    if (data.scope !== undefined) throw new ProviderError('invalid_response')
    const total = optionalObject(data.total)
    const grants = optionalObject(data.grants)
    const adjustment = optionalObject(data.customerBalance).amount
    const providerUpdatedAt = data.lastSyncedAt == null ? undefined : instant(data.lastSyncedAt)
    if (providerUpdatedAt && providerUpdatedAt > ctx.asOf) throw new ProviderError('invalid_response')
    const details = {currency:currency(data.currency),...(providerUpdatedAt ? {providerUpdatedAt} : {})}
    const result:RawMetric[] = []
    for (const [key,value] of [['available_credit',total.available],['pending_credit',total.pending],
      ['available_grant_credit',grants.available],['pending_grant_credit',grants.pending]] as const) {
      if (value != null) result.push([key,nonnegative(value),details])
    }
    if (adjustment != null) result.push(['customer_balance_adjustment',decimal(adjustment),details])
    return result
  }
}

async function invoiceList(http:ProviderContext['http']) {
  const invoices:unknown[] = []
  const cursors = new Set<string>()
  let cursor:string | undefined
  for (let i = 0; i < invoicePages; i++) {
    const payload = object(await http.get(cursor))
    const rows = object(payload.data).invoices
    const pagination = object(payload.pagination)
    if (!Array.isArray(rows) || rows.length > invoicePageSize || decimal(pagination.count,true) !== String(rows.length) ||
        typeof pagination.hasNextPage !== 'boolean') throw new ProviderError('invalid_response')
    invoices.push(...rows)
    if (!pagination.hasNextPage) return {invoices}
    if (!rows.length || typeof pagination.cursor !== 'string' || !/^[!-~]{24}$/.test(pagination.cursor) ||
        cursors.has(pagination.cursor)) throw new ProviderError('invalid_response')
    cursor = pagination.cursor
    cursors.add(cursor)
  }
  throw new ProviderError('invalid_response')
}

export const northflankInvoices: Adapter = {
  path:'/v1/billing/invoices?perPage='+invoicePageSize+'&removeLegacyFields=true',auth:'bearer',source:'northflank-invoices',
  refreshMetrics:['invoice_total'],pageParameter:'cursor',pagination:{maxRequests:invoicePages,read:invoiceList},allowEmpty:true,
  decode(payload) {
    if (!Array.isArray(payload.invoices)) throw new ProviderError('invalid_response')
    const result:RawMetric[] = []
    const seen = new Set<string>()
    const scopes = new Set<string | undefined>()
    for (const entry of payload.invoices) {
      const row = object(entry)
      const team = teamId(row.scope)
      scopes.add(team)
      if (typeof row.id !== 'string' || !row.id.isWellFormed()) throw new ProviderError('invalid_response')
      const resourceId = dimensionId('invoice',row.id)
      if (seen.has(resourceId) || scopes.size > 1 || (team && row.total != null)) throw new ProviderError('invalid_response')
      seen.add(resourceId)
      if (row.status === 'draft' || row.status === 'void') continue
      if (!['open','paid','payment_failed','uncollectible'].includes(String(row.status))) throw new ProviderError('invalid_response')
      if (team) continue
      const period = object(row.period)
      const periodStart = timestamp(period.start)
      const periodEnd = timestamp(period.end)
      if (periodStart >= periodEnd) throw new ProviderError('invalid_response')
      result.push(['invoice_total',decimal(row.total),{currency:currency(row.currency),periodStart,periodEnd,resourceId,coverage:'resource'}])
    }
    return result
  }
}
