import {combineDecimals, decimal, previousUtcDay, ProviderError,
  type CloudflareWorkersAllowanceForecastEvidence, type ProviderObservation} from '../../plugin-sdk/src/index.ts'
import {observations, type RawMetric, type ReadContext} from '../src/collectors.ts'
import type {CloudflareWorkersSubscription} from './workers-subscription.ts'

interface Meter {
  readonly product: 'workers' | 'r2'
  readonly name: string
  readonly serviceNames: readonly string[]
  readonly units: readonly string[]
  readonly allowance?: string
  readonly exponent?: number
  readonly count?: true
}

// Workers Paid inclusions: https://developers.cloudflare.com/workers/platform/pricing/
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
    units:['operation','operations','request','requests'], count:true
  },
  {
    product:'r2', name:'class_b', serviceNames:['r2 standard class b operations','r2 class b operations standard'],
    units:['operation','operations','request','requests'], count:true
  },
  {
    product:'r2', name:'storage', serviceNames:['r2 standard storage','r2 storage standard'],
    units:['gb-month','gb-months','gigabyte-month','gigabyte-months'], exponent:9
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

export interface DatedBillingReading extends Reading {
  periodStart?: string
  chargeStart?: string
  chargeEnd?: string
  allowanceEligible: boolean
  currency: string
}

export function cloudflareBillingMeter(row: Record<string,unknown>): Reading | undefined {
  if (typeof row.ServiceName !== 'string' || typeof row.ConsumedUnit !== 'string') return
  const service = row.ServiceName.trim().toLowerCase()
  const unit = row.ConsumedUnit.trim().toLowerCase()
  const meter = meters.find(m => m.serviceNames.includes(service) && m.units.includes(unit))
  if (!meter) return
  return {
    meter,raw:row.ConsumedQuantity,
    subscription:typeof row.SubscriptionId === 'string' && row.SubscriptionId && row.SubscriptionId.trim() === row.SubscriptionId
      ? row.SubscriptionId : undefined
  }
}

export function cloudflareBillingMeterTotals(readings: readonly (Reading & {periodStart:string})[]): RawMetric[] {
  const groups = Map.groupBy(readings, row => JSON.stringify([meteredId(row.meter),row.periodStart]))
  return [...groups.values()].flatMap(group => {
    const {meter,periodStart} = group[0]!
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
    return [[meteredId(meter),quantity,details]] satisfies RawMetric[]
  })
}

interface ClosedBillingReading extends DatedBillingReading {
  chargeStart: string
  chargeEnd: string
}

function closedWithin(row: DatedBillingReading, start: string, end: string): row is ClosedBillingReading {
  return row.chargeStart !== undefined && row.chargeStart >= start && row.chargeEnd !== undefined && row.chargeEnd <= end
}

function coversElapsedPeriod(rows: readonly ClosedBillingReading[], start: string, end: string) {
  if (start >= end) return false
  let next = start
  for (const row of rows) {
    if (row.chargeStart !== next || row.chargeEnd > end) return false
    next = row.chargeEnd
  }
  return next === end
}

function workersAllowanceHistory(rows: readonly ClosedBillingReading[], anchor: string, elapsedEnd: string, used: string) {
  const history: [through: string, used: string][] = []
  let quantity = '0'
  // The gap-free series starts with zero consumption at the verified renewal instant.
  if (anchor.endsWith('T00:00:00.000Z')) history.push([anchor,quantity])
  try {
    for (const row of rows) {
      quantity = combineDecimals(quantity,decimal(row.raw,row.meter.count),'add')
      const through = row.chargeEnd
      // Only the source interval's endpoint establishes a cumulative amount. A row may span several UTC days.
      if (through.endsWith('T00:00:00.000Z')) history.push([through,decimal(quantity)])
    }
  } catch (cause) {
    if (cause instanceof ProviderError) return
    throw cause
  }
  const head = history.at(-1)
  if (head?.[0] === elapsedEnd && head[1] === used) return history.slice(-8).reverse()
}

interface ConfirmedWorkersAllowance {
  observations: ProviderObservation[]
  forecast?: CloudflareWorkersAllowanceForecastEvidence[]
}

export function cloudflareWorkersBillingAllowance(readings: readonly DatedBillingReading[], accountId: string,
  ctx: ReadContext, snapshot: ProviderObservation[]) {
  const quotaAccountId = accountId.toLowerCase()
  if (!/^[a-f0-9]{32}$/.test(quotaAccountId)) return
  const workers = readings.filter(row => row.meter.allowance !== undefined)
  const anchor = workers.reduce((latest,row) => row.periodStart && row.periodStart > latest ? row.periodStart : latest,'')
  const candidates = workers.filter(row => row.allowanceEligible && row.periodStart === anchor)
  const ids = new Set(candidates.map(row => row.subscription))
  const subscriptionId = candidates[0]?.subscription
  if (!subscriptionId || ids.size !== 1 || !candidates.some(row => closedWithin(row,anchor,ctx.asOf))) return

  return {
    subscriptionId,
    confirm({id,periodStart,periodEnd}: CloudflareWorkersSubscription, receipt = ctx.asOf): ConfirmedWorkersAllowance {
      if (id !== subscriptionId || periodStart !== anchor || ctx.asOf < periodStart || ctx.asOf >= periodEnd) {
        return {observations:snapshot}
      }
      // A row from a different anchor matters if its charge could overlap this subscription period.
      const active = workers.filter(row => row.periodStart === anchor ||
        (!row.chargeStart || row.chargeStart < periodEnd) && (!row.chargeEnd || row.chargeEnd > periodStart))
      if (active.some(row => row.allowanceEligible && row.subscription !== subscriptionId)) return {observations:snapshot}

      const details = {periodStart,periodEnd,resetAt:periodEnd,resourceId:'account/billing-period/' + periodStart,
        quotaAccountId,coverage:'account' as const,completeness:'complete' as const}
      const elapsedEnd = previousUtcDay(ctx.asOf).periodEnd
      const limits: RawMetric[] = []
      const usable = new Map<string,ClosedBillingReading[]>()
      for (const [meter,rows] of Map.groupBy(active,row => row.meter)) {
        const verified = rows.filter((row): row is ClosedBillingReading =>
          row.allowanceEligible && row.periodStart === anchor && closedWithin(row,anchor,ctx.asOf))
        if (!verified.length) continue
        limits.push([includedId(meter),meter.allowance!,{...details,quotaLimitKind:'finite'}])
        // Utilization requires uninterrupted charges from the anchor through the last complete UTC day.
        if (verified.length !== rows.length) continue
        const ordered = verified.sort((a,b) => a.chargeStart.localeCompare(b.chargeStart))
        if (coversElapsedPeriod(ordered,anchor,elapsedEnd)) usable.set(ctx.manifest.id + '.' + meteredId(meter),ordered)
      }
      if (!limits.length) return {observations:snapshot}
      // The ordinary meter total already requires a usable ConsumedQuantity on every row.
      const forecast: CloudflareWorkersAllowanceForecastEvidence[] = []
      const confirmed = snapshot.map(point => {
        const rows = point.periodStart === anchor ? usable.get(point.metricId) : undefined
        if (!rows) return point
        const {metricId} = point
        if (metricId === 'cloudflare.workers_standard_metered_requests' || metricId === 'cloudflare.workers_standard_metered_cpu_ms') {
          const history = workersAllowanceHistory(rows,anchor,elapsedEnd,point.value)
          if (history) forecast.push({metricId,history,usdPrices:rows.every(row => row.currency === 'USD')})
        }
        return {...point,...details,observedAt:receipt}
      })
      return {observations:[...confirmed,...observations({...ctx,asOf:receipt},limits)],...(forecast.length && {forecast})}
    }
  }
}
