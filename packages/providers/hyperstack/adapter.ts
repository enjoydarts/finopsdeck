import {currency, decimal, JsonNumber, object, ProviderError} from '../../plugin-sdk/src/index.ts'
import type {Adapter, RawMetric} from '../src/collectors.ts'

const usd = {currency:'USD'} as const
const previousDayFields = [
  ['total_cost','previous_day_cost'],['instances_cost','previous_day_vm_cost'],
  ['volumes_cost','previous_day_volume_cost'],['clusters_cost','previous_day_cluster_cost']
] as const

function numeric(value:unknown, integer = false) {
  if (!(value instanceof JsonNumber)) throw new ProviderError('invalid_response')
  return decimal(value,integer)
}
// The documented USD convention cannot be applied to a conflicting reported currency.
function checkCurrency(row:Record<string,unknown>) {
  if (row.currency != null && currency(row.currency) !== usd.currency) throw new ProviderError('invalid_response')
}
function result(payload:Record<string,unknown>) {
  checkCurrency(payload)
  if (payload.status !== true) throw new ProviderError('invalid_response')
  return payload.data
}
export const hyperstackLastDay:Adapter = {
  auth:'hyperstack',path:'/v1/billing/billing/last-day-cost',source:'hyperstack-previous-day-cost',
  refreshMetrics:previousDayFields.map(([,key]) => key),
  decode(payload) {
    const cost = object(result(payload))
    checkCurrency(cost)
    const rows = previousDayFields.flatMap(([field,key]):RawMetric[] =>
      cost[field] == null ? [] : [[key,numeric(cost[field]),usd]])
    if (!rows.length) throw new ProviderError('invalid_response')
    return rows
  }
}

function usageReport(active:boolean):Adapter {
  const cohort = active ? 'active' : 'inactive'
  return {
    auth:'hyperstack',path:'/v1/billing/billing/usage' + (active ? '' : '?deleted=true'),
    source:'hyperstack-' + cohort + '-billing-usage',optionalPermission:true,allowEmpty:true,
    refreshMetrics:[cohort + '_resource_uptime',cohort + '_resource_total_cost',...(active ? ['active_resource_rate'] : [])],
    decode(payload) {
      const data = result(payload)
      if (!Array.isArray(data)) throw new ProviderError('invalid_response')
      const seen = new Set<string>()
      let organization:string | undefined
      const points:RawMetric[] = []
      for (const entry of data) {
        const row = object(entry)
        checkCurrency(row)
        const type = row.resource_type
        const id = numeric(row.resource_id,true)
        const org = numeric(row.organization_id,true)
        if (typeof type !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_. -]{0,63}$/.test(type) ||
            type.trimEnd() !== type || id === '0' || org === '0' || (organization && organization !== org) ||
            row.active !== active || typeof row.exclude_billing !== 'boolean') throw new ProviderError('invalid_response')
        organization = org
        const resourceId = 'resource/' + encodeURIComponent(type) + '/' + id
        if (seen.has(resourceId)) throw new ProviderError('invalid_response')
        seen.add(resourceId)
        if (row.total_up_time != null) points.push([cohort + '_resource_uptime',numeric(row.total_up_time),{resourceId}])
        if (!row.exclude_billing) {
          if (row.total_bill != null) points.push([cohort + '_resource_total_cost',numeric(row.total_bill),{resourceId,...usd}])
          if (active && row.bill_per_minute != null) {
            points.push(['active_resource_rate',numeric(row.bill_per_minute),{resourceId,...usd}])
          }
        }
      }
      return points
    }
  }
}

export const hyperstackActiveUsage = usageReport(true)
export const hyperstackInactiveUsage = usageReport(false)
export const hyperstackCredit:Adapter = {
  auth:'hyperstack',path:'/v1/billing/user-credit/credit',source:'hyperstack-credit',optionalPermission:true,
  refreshMetrics:['credit_balance','credit_threshold'],
  decode(payload) {
    const data = object(result(payload))
    checkCurrency(data)
    const rows:RawMetric[] = [['credit_balance',numeric(data.credit),usd]]
    if (data.threshold != null) rows.push(['credit_threshold',numeric(data.threshold),usd])
    return rows
  }
}
