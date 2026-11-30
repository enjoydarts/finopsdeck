import {combineDecimals, decimal, ProviderError} from '../../plugin-sdk/src/index.ts'
import type {RawMetric} from '../src/collectors.ts'

interface Meter {
  readonly product: 'workers' | 'r2'
  readonly name: string
  readonly serviceNames: readonly string[]
  readonly units: readonly string[]
  readonly allowance: string
  readonly exponent?: number
  readonly count?: true
}

// Self-serve inclusions: https://developers.cloudflare.com/workers/platform/pricing/
// and https://developers.cloudflare.com/r2/pricing/#free-tier.
const meters: readonly Meter[] = [
  {
    product:'workers', name:'requests', serviceNames:['workers standard','workers standard requests'],
    units:['request','requests'], allowance:'10000000', count:true
  },
  {
    product:'workers', name:'cpu_ms', serviceNames:['workers standard','workers standard cpu time'],
    units:['ms','cpu milliseconds','milliseconds'], allowance:'30000000'
  },
  {
    product:'r2', name:'class_a', serviceNames:['r2 standard class a operations','r2 class a operations standard'],
    units:['operation','operations','request','requests'], allowance:'1000000', count:true
  },
  {
    product:'r2', name:'class_b', serviceNames:['r2 standard class b operations','r2 class b operations standard'],
    units:['operation','operations','request','requests'], allowance:'10000000', count:true
  },
  {
    product:'r2', name:'storage', serviceNames:['r2 standard storage','r2 storage standard'],
    units:['gb-month','gb-months','gigabyte-month','gigabyte-months'], allowance:'10000000000', exponent:9
  }
]

function meteredId(meter: Meter) {
  return meter.product + '_standard_metered_' + meter.name
}
function includedId(meter: Meter) {
  return meter.product + '_standard_included_' + meter.name
}

export const cloudflareBillingMeterKeys = meters.flatMap(meter => [meteredId(meter),includedId(meter)])

interface Reading {
  meter: Meter
  raw: unknown
  subscription: string | undefined
}

export function cloudflareBillingMeter(row: Record<string,unknown>): Reading | undefined {
  if (typeof row.ServiceName !== 'string' || typeof row.ConsumedUnit !== 'string') return
  const service = row.ServiceName.trim().toLowerCase()
  const unit = row.ConsumedUnit.trim().toLowerCase()
  const meter = meters.find(m => m.serviceNames.includes(service) && m.units.includes(unit))
  if (!meter) return
  return {
    meter,raw:row.ConsumedQuantity,
    subscription:typeof row.SubscriptionId === 'string' && row.SubscriptionId ? row.SubscriptionId : undefined
  }
}

export function cloudflareBillingMeterTotals(readings: readonly (Reading & {periodStart:string})[]): RawMetric[] {
  const groups = Map.groupBy(readings, row => JSON.stringify([meteredId(row.meter),row.periodStart]))
  return [...groups.values()].flatMap(group => {
    const {meter,periodStart,subscription} = group[0]!
    let quantity = '0'
    try {
      for (const row of group) {
        const value = decimal(row.raw,meter.count)
        if (value.startsWith('-')) return []
        quantity = combineDecimals(quantity,meter.exponent === undefined ? value : decimal(value + 'e' + meter.exponent),'add')
      }
    } catch (cause) {
      if (cause instanceof ProviderError) return []
      throw cause
    }
    const details = {periodStart,resourceId:'account/billing-period/' + periodStart}
    const metrics: RawMetric[] = [[meteredId(meter),quantity,details]]
    // The published allowance requires a known self-serve SKU and a single identified subscription.
    // The report's start is known, but its renewal time and remaining allowance are not inferred.
    if (subscription && group.every(row => row.subscription === subscription)) {
      metrics.push([includedId(meter),meter.allowance,details])
    }
    return metrics
  })
}
