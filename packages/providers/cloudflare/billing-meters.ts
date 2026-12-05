import {cloudflareWorkersAllowanceForecastMetricIds, combineDecimals, decimal, JsonNumber, previousUtcDay, ProviderError,
  type CloudflareWorkersAllowanceForecastEvidence, type ProviderObservation} from '../../plugin-sdk/src/index.ts'
import {observations, type RawMetric, type ReadContext} from '../src/collectors.ts'
import {isCloudflareSubscriptionId, type CloudflareWorkersSubscription} from './workers-subscription.ts'
import {cloudflareDbStorageMeters, cloudflareWorkersPaidMeters} from './workers-paid-meters.ts'

interface Meter {
  readonly product: 'workers' | 'r2' | 'd1' | 'kv'
  readonly name: string
  readonly serviceNames: readonly string[]
  readonly units: readonly string[]
  readonly meteredKey: string
  readonly includedKey?: string
  readonly allowance?: string
  readonly exponent?: number
  readonly count?: true
}

export const cloudflareR2StandardMeters = [
  {
    product:'r2', name:'class_a', serviceNames:['r2 standard class a operations','r2 class a operations standard'],
    units:['operation','operations','request','requests'], meteredKey:'r2_standard_metered_class_a', count:true
  },
  {
    product:'r2', name:'class_b', serviceNames:['r2 standard class b operations','r2 class b operations standard'],
    units:['operation','operations','request','requests'], meteredKey:'r2_standard_metered_class_b', count:true
  },
  {
    product:'r2', name:'storage', serviceNames:['r2 standard storage','r2 storage standard'],
    units:['gb-month','gb-months','gigabyte-month','gigabyte-months'], meteredKey:'r2_standard_metered_storage', exponent:9
  }
] as const satisfies readonly Meter[]

const meters: readonly Meter[] = [
  ...cloudflareWorkersPaidMeters,
  ...cloudflareDbStorageMeters,
  ...cloudflareR2StandardMeters
]

export function isCloudflareDbMeter(meter: Meter) {
  return meter.product === 'd1' || meter.product === 'kv'
}

export const cloudflareBillingMeterKeys = meters.flatMap(meter => meter.includedKey
  ? [meter.meteredKey,meter.includedKey] : [meter.meteredKey])

interface Reading {
  meter: Meter
  raw: unknown
  compatibleUnit: boolean
  subscription: string | undefined
}

export interface DatedBillingReading extends Reading {
  periodStart?: string
  chargeStart?: string
  chargeEnd?: string
  preciseChargeStart?: string
  preciseChargeEnd?: string
  accountIdentified: boolean
  allowanceEligible: boolean
  currency: string
}

export function cloudflareBillingMeter(row: Record<string,unknown>): Reading | undefined {
  if (typeof row.ServiceName !== 'string') return
  const service = row.ServiceName.trim().toLowerCase()
  const unit = typeof row.ConsumedUnit === 'string' ? row.ConsumedUnit.trim().toLowerCase() : ''
  // Keep named D1, KV and R2 charges with incompatible units as evidence of an incomplete meter.
  const meter = meters.find(m => m.serviceNames.includes(service) &&
    (isCloudflareDbMeter(m) || m.product === 'r2' || m.units.includes(unit)))
  if (!meter) return
  return {
    meter,raw:row.ConsumedQuantity,compatibleUnit:meter.units.includes(unit),
    subscription:typeof row.SubscriptionId === 'string' && row.SubscriptionId && row.SubscriptionId.trim() === row.SubscriptionId
      ? row.SubscriptionId : undefined
  }
}

function meteredTotal(rows: readonly Reading[]) {
  let quantity = '0'
  try {
    for (const {meter,raw,compatibleUnit} of rows) {
      if (!compatibleUnit) return
      const value = decimal(raw,meter.count)
      if (value.startsWith('-')) return
      quantity = combineDecimals(quantity,meter.exponent === undefined ? value : decimal(value + 'e' + meter.exponent),'add')
    }
    return quantity
  } catch (cause) {
    if (cause instanceof ProviderError) return
    throw cause
  }
}

interface ClosedBillingReading extends DatedBillingReading {
  chargeStart: string
  chargeEnd: string
}

function closedWithin(row: DatedBillingReading, start: string, end: string): row is ClosedBillingReading {
  return row.chargeStart !== undefined && row.chargeStart >= start && row.chargeEnd !== undefined &&
    row.chargeEnd <= end && row.chargeStart < row.chargeEnd
}

function couldOverlap(row: DatedBillingReading, start: string, end: string) {
  const {chargeStart,chargeEnd,preciseChargeStart,preciseChargeEnd} = row
  if (!chargeStart && !chargeEnd && !preciseChargeStart && !preciseChargeEnd &&
    row.periodStart && row.periodStart >= end) return false
  const startsBeforeEnd = preciseChargeStart ? preciseChargeStart < end.slice(0,-1) + '000000Z' : !chargeStart || chargeStart < end
  const endsAfterStart = preciseChargeEnd ? preciseChargeEnd > start.slice(0,-1) + '000000Z' : !chargeEnd || chargeEnd > start
  return startsBeforeEnd && endsAfterStart
}

function compareChargeStarts(a: ClosedBillingReading, b: ClosedBillingReading) {
  return a.chargeStart.localeCompare(b.chargeStart)
}

function dbCycleRows(rows: readonly DatedBillingReading[], group: readonly DatedBillingReading[], anchor: string, asOf: string) {
  const ordered = group.filter((row):row is ClosedBillingReading => row.allowanceEligible && closedWithin(row,anchor,asOf))
    .sort(compareChargeStarts)
  if (ordered.length !== group.length) return false
  if (ordered.some((row,index) => index > 0 && ordered[index-1]!.chargeEnd > row.chargeStart)) return false
  return !rows.some(row => row.periodStart !== anchor && ordered.some(charge => couldOverlap(row,charge.chargeStart,charge.chargeEnd)))
}

function r2ClosedPrefix(rows: readonly DatedBillingReading[], group: readonly DatedBillingReading[], start: string, asOf: string) {
  const {subscription,currency} = group[0]!
  if (!isCloudflareSubscriptionId(subscription) || rows.some(row => row.periodStart !== undefined && row.periodStart !== start)) return
  const ordered = group.filter((row): row is ClosedBillingReading => row.allowanceEligible && row.compatibleUnit &&
    row.subscription === subscription && row.currency === currency && row.chargeStart !== undefined &&
    row.chargeEnd !== undefined && row.chargeStart < row.chargeEnd).sort(compareChargeStarts)
  if (ordered.length !== group.length) return
  let through = start
  const closed: ClosedBillingReading[] = []
  const preciseAsOf = asOf.slice(0,-1) + '000000Z'
  for (const row of ordered) {
    if (row.preciseChargeStart && row.preciseChargeStart > preciseAsOf) break
    if (row.chargeStart !== through) return
    if (row.chargeEnd > asOf) {
      if (row !== ordered.at(-1)) return
      break
    }
    closed.push(row)
    through = row.chargeEnd
  }
  if (!closed.length || closed.some(row => !(row.raw instanceof JsonNumber)) ||
      rows.some(row => row.periodStart !== start && couldOverlap(row,start,through))) return
  return {rows:closed,through}
}

export function cloudflareBillingMeterTotals(readings: readonly DatedBillingReading[], asOf: string): RawMetric[] {
  const byMeter = Map.groupBy(readings,row => row.meter)
  const groups = Map.groupBy(readings,row => JSON.stringify([row.meter.meteredKey,row.periodStart]))
  return [...groups.values()].flatMap(group => {
    const {meter,periodStart} = group[0]!
    if (!periodStart || (isCloudflareDbMeter(meter) && !dbCycleRows(byMeter.get(meter)!,group,periodStart,asOf))) return []
    const r2 = meter.product === 'r2' ? r2ClosedPrefix(byMeter.get(meter)!,group,periodStart,asOf) : undefined
    if (meter.product === 'r2' && !r2) return []
    const quantity = meteredTotal(r2?.rows ?? group)
    if (quantity === undefined) return []
    return [[meter.meteredKey,quantity,{periodStart,resourceId:'account/billing-period/' + periodStart,
      ...(r2 && {periodEnd:r2.through})}]] satisfies RawMetric[]
  })
}

export function cloudflareDailyDbMeters(readings: readonly DatedBillingReading[], ctx: ReadContext,
  possibleBlockers: ReadonlyMap<string,boolean> = new Map()) {
  const window = previousUtcDay(ctx.asOf)
  const details = {...window,reportedDate:window.periodStart.slice(0,10),coverage:'account',completeness:'complete'} as const
  const blocked = new Set([...possibleBlockers].filter(([,identified]) => identified).map(([key]) => key))
  const overlapping = readings.filter(row => isCloudflareDbMeter(row.meter) && couldOverlap(row,window.periodStart,window.periodEnd))
  const points = [...Map.groupBy(overlapping,row => row.meter)].flatMap(([meter,rows]) => {
    const row = rows[0]!
    const key = meter.meteredKey
    const exact = rows.length === 1 && !possibleBlockers.has(key) && row.allowanceEligible &&
      row.periodStart !== undefined && row.periodStart <= window.periodStart &&
      row.chargeStart === window.periodStart && row.chargeEnd === window.periodEnd
    const quantity = exact ? meteredTotal(rows) : undefined
    if (quantity !== undefined) return [['daily_' + key,quantity,details]] satisfies RawMetric[]
    if (rows.some(entry => entry.accountIdentified && (entry.periodStart || entry.preciseChargeStart || entry.preciseChargeEnd))) {
      blocked.add(key)
    }
    return []
  })
  return {observations:points.length ? observations(ctx,points) : [],
    blockedMetricIds:[...blocked].map(key => ctx.manifest.id + '.daily_' + key).sort()}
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

function verifiesAllowanceRow(row: DatedBillingReading, anchor: string, asOf: string): row is ClosedBillingReading {
  return row.allowanceEligible && row.periodStart === anchor && closedWithin(row,anchor,asOf) &&
    (!isCloudflareDbMeter(row.meter) || meteredTotal([row]) !== undefined)
}

function allowanceCandidate(rows: DatedBillingReading[], ctx: ReadContext) {
  const anchor = rows.reduce((latest,row) => row.periodStart && row.periodStart > latest ? row.periodStart : latest,'')
  const eligible = rows.filter(row => row.allowanceEligible && row.compatibleUnit &&
    (row.periodStart === anchor || couldOverlap(row,anchor,ctx.asOf)))
  const ids = new Set(eligible.map(row => row.subscription))
  const subscriptionId = eligible[0]?.subscription
  if (!isCloudflareSubscriptionId(subscriptionId) || ids.size !== 1) return
  const verified = rows.filter(row => verifiesAllowanceRow(row,anchor,ctx.asOf))
  if (!verified.length) return
  const metricIds = [...new Set(verified.map(row => ctx.manifest.id + '.' + row.meter.includedKey))]
  return {rows,anchor,subscriptionId,metricIds}
}

export function cloudflareWorkersBillingAllowance(readings: readonly DatedBillingReading[], accountId: string,
  ctx: ReadContext, snapshot: ProviderObservation[]) {
  const quotaAccountId = accountId.toLowerCase()
  if (!/^[a-f0-9]{32}$/.test(quotaAccountId)) return
  const products = Map.groupBy(readings.filter(row => row.meter.allowance !== undefined),row => row.meter.product)
  const candidates = [...products].flatMap(([product,rows]) => {
    const candidate = allowanceCandidate(rows,ctx)
    return candidate ? [{...candidate,product}] : []
  })
  const primary = candidates.find(candidate => candidate.product === 'workers') ??
    (new Set(candidates.map(candidate => candidate.subscriptionId)).size === 1 ? candidates[0] : undefined)
  if (!primary) return
  const subscriptionId = primary.subscriptionId
  const matching = candidates.filter(candidate => candidate.subscriptionId === subscriptionId)
  // Retain the existing paired Workers retirement when the account subscription is ineligible.
  const workerLimits = cloudflareWorkersPaidMeters.filter(meter => meter.product === 'workers')
    .map(meter => ctx.manifest.id + '.' + meter.includedKey)

  return {
    subscriptionId,
    ineligibleLimitIds:matching.filter(candidate => candidate.anchor === primary.anchor)
      .flatMap(candidate => candidate.product === 'workers' ? workerLimits : candidate.metricIds),
    confirm({id,periodStart,periodEnd}: CloudflareWorkersSubscription, receipt = ctx.asOf): ConfirmedWorkersAllowance {
      if (id !== subscriptionId || ctx.asOf < periodStart || ctx.asOf >= periodEnd) return {observations:snapshot}

      const details = {periodStart,periodEnd,resetAt:periodEnd,resourceId:'account/billing-period/' + periodStart,
        quotaAccountId,coverage:'account' as const,completeness:'complete' as const}
      const elapsedEnd = previousUtcDay(ctx.asOf).periodEnd
      const limits: RawMetric[] = []
      const usable = new Map<string,ClosedBillingReading[]>()
      for (const candidate of matching) {
        if (candidate.anchor !== periodStart) continue
        const active = candidate.rows.filter(row => row.periodStart === periodStart || couldOverlap(row,periodStart,periodEnd))
        if (active.some(row => row.allowanceEligible && row.compatibleUnit && row.subscription !== subscriptionId)) continue
        for (const [meter,rows] of Map.groupBy(active,row => row.meter)) {
          const verified = rows.filter(row => verifiesAllowanceRow(row,periodStart,ctx.asOf))
          if (!verified.length) continue
          limits.push([meter.includedKey!,meter.allowance!,{...details,quotaLimitKind:'finite'}])
          // Utilization requires uninterrupted charges from the anchor through the last complete UTC day.
          if (verified.length !== rows.length) continue
          const ordered = verified.sort(compareChargeStarts)
          if (coversElapsedPeriod(ordered,periodStart,elapsedEnd)) usable.set(ctx.manifest.id + '.' + meter.meteredKey,ordered)
        }
      }
      if (!limits.length) return {observations:snapshot}
      // The ordinary meter total already requires a usable ConsumedQuantity on every row.
      const forecast: CloudflareWorkersAllowanceForecastEvidence[] = []
      const confirmed = snapshot.map(point => {
        const rows = point.periodStart === periodStart ? usable.get(point.metricId) : undefined
        if (!rows) return point
        const metricId = cloudflareWorkersAllowanceForecastMetricIds.find(id => id === point.metricId)
        if (metricId) {
          const history = workersAllowanceHistory(rows,periodStart,elapsedEnd,point.value)
          if (history) forecast.push({metricId,history,usdPrices:rows.every(row => row.currency === 'USD')})
        }
        return {...point,...details,observedAt:receipt}
      })
      return {observations:[...confirmed,...observations({...ctx,asOf:receipt},limits)],...(forecast.length && {forecast})}
    }
  }
}
