import {decimal, instant, object, ProviderError, type CollectionResource, type Unit} from '../../plugin-sdk/src/index.ts'
import type {RawMetric} from '../src/collectors.ts'

// The catalog's raw unit describes the reported integer. Display units and divisors
// are for presentation, e.g. Logs ingestion in MB versus retention in MB-days.
const nativeUnits = new Map<string,Unit>([
  ['event','count'],['trigger event','count'],['recording','count'],['mobile recording','count'],
  ['survey response','count'],['exception','count'],['dispatch','count'],['request','requests'],
  ['row','rows'],['ingested MB','megabytes'],['MB','megabytes'],['email','emails'],['credit','credits']
])

function invalid(): never { throw new ProviderError('invalid_response') }

function identifier(value: unknown) {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(value)) invalid()
  return value
}

function nullableCount(value: unknown) {
  return value === null ? null : decimal(value,true)
}

function rows(value: unknown) {
  if (!Array.isArray(value)) invalid()
  return value.map(object)
}

function reportWindow(usage: Record<string,unknown>, now: string) {
  const collectedAt = instant(now,true)
  const date = usage.usage_reported_through
  if (date !== null && (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date))) invalid()
  const reportDay = date === null ? null : instant(date + 'T00:00:00Z')
  if (reportDay && reportDay > collectedAt) invalid()
  if (usage.billing_period === null) return null
  const period = object(usage.billing_period)
  const periodStart = period.current_period_start === null ? null : instant(period.current_period_start)
  const periodEnd = period.current_period_end === null ? null : instant(period.current_period_end)
  if (period.interval !== 'month' && period.interval !== 'year') invalid()
  if (periodStart && (periodStart > collectedAt || (date && date < periodStart.slice(0,10)))) invalid()
  if (periodEnd && (collectedAt >= periodEnd || (reportDay && reportDay >= periodEnd))) invalid()
  return periodStart && periodEnd && date ? {periodStart,periodEnd,reportedDate:date} : null
}

// Each response nests add-ons under their parent. An organization meter can be
// shared by several distinct catalog entries, e.g. Group analytics and Identified events.
function indexByMeter<T>(products: unknown, read: (row: Record<string,unknown>) => T) {
  const owners = new Map<string,{resourceId:string;data:T} | null>()
  const identities = new Set<string>()
  function add(row: Record<string,unknown>, parent?: string) {
    const kind = parent === undefined ? 'product' : 'addon'
    if (row.kind !== kind) invalid()
    const resourceId = (parent === undefined ? '' : parent + '/') + kind + '/' + identifier(row.key)
    if (identities.has(resourceId)) invalid()
    identities.add(resourceId)
    const data = read(row)
    if (row.usage_key !== null) {
      const meter = identifier(row.usage_key)
      owners.set(meter,owners.has(meter) ? null : {resourceId,data})
    }
    return resourceId
  }
  for (const product of rows(products)) {
    const parent = add(product)
    for (const addon of rows(product.addons)) add(addon,parent)
  }
  return owners
}

function catalogDetails(row: Record<string,unknown>) {
  const {name,unit} = row
  if (typeof name !== 'string' || !name.trim() || name.length > 512 || /[\x00-\x1f\x7f]/.test(name)) invalid()
  if (unit !== null && typeof unit !== 'string') invalid()
  return {name:name + ' (' + unit + ')',unit:unit === null ? undefined : nativeUnits.get(unit)}
}

export function readPosthogNativeUsage(usage: Record<string,unknown>, catalog: Record<string,unknown>, now: string) {
  const window = reportWindow(usage,now)
  const products = indexByMeter(usage.products,row => nullableCount(row.usage_limit))
  const units = indexByMeter(catalog.results,catalogDetails)
  const metrics: RawMetric[] = []
  const resources: CollectionResource[] = []
  const summaries = new Set<string>()
  for (const row of rows(usage.usage_summary)) {
    const meter = identifier(row.usage_key)
    if (summaries.has(meter)) invalid()
    summaries.add(meter)
    // Product current_usage includes today's increment. Only usage_summary.usage
    // represents the count as of the organization's usage_reported_through date.
    const value = nullableCount(row.usage)
    const limit = nullableCount(row.limit)
    const product = products.get(meter)
    const catalogItem = units.get(meter)
    if (!window || !product || !catalogItem?.data.unit || catalogItem.resourceId !== product.resourceId) continue
    const details = {...window,resourceId:product.resourceId,unit:catalogItem.data.unit}
    const finiteLimit = limit !== null && limit === product.data
    if (value === null && !finiteLimit) continue
    if (value !== null) metrics.push(['native_product_usage',value,details])
    if (finiteLimit) {
      const suspendedUntil = row.quota_limiting_suspended_until
      const enforcing = suspendedUntil === null || (suspendedUntil !== undefined && instant(suspendedUntil) <= now)
      metrics.push(['native_product_usage_limit',limit,enforcing ? {...details,quotaLimitKind:'finite'} : details])
    }
    resources.push({id:product.resourceId,name:catalogItem.data.name})
  }
  return {metrics,resources}
}
