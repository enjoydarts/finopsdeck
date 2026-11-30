import {
  combineDecimals, currency, decimal, instant, object, previousUtcDay, ProviderError, type Endpoint, type ProviderObservation
} from '../../plugin-sdk/src/index.ts'
import {observations, type RawMetric, type ReadContext} from '../src/collectors.ts'
import {cloudflareBillingMeter, cloudflareBillingMeterKeys, cloudflareBillingMeterTotals} from './billing-meters.ts'

export const cloudflareBillingEndpoint: Endpoint = {
  auth:'bearer',
  path:'/client/v4/accounts/{accountId}/billable-usage'
}

export function cloudflareHistoricalBillingEndpoint(asOf: string): Endpoint {
  const {periodStart,periodEnd} = previousUtcDay(asOf)
  // V1 returns data only if the query includes the renewal anchor. This covers the preceding
  // monthly anchor even in a 31-day month; the decoder still requires exact charge-day bounds.
  const from = new Date(Date.parse(periodStart) - 31 * 86_400_000).toISOString().slice(0,10)
  const params = new URLSearchParams({from,to:periodEnd.slice(0,10)})
  return {...cloudflareBillingEndpoint,path:cloudflareBillingEndpoint.path + '?' + params}
}

type Family = 'workers' | 'd1' | 'r2' | 'kv' | 'workers_ai' | 'vectorize' | 'stream' | 'images'
const families = new Map<string,Family>([
  ['workers','workers'], ['workers standard','workers'], ['d1','d1'], ['r2','r2'], ['r2 storage','r2'],
  ['kv','kv'], ['workers kv','kv'], ['workers ai','workers_ai'], ['vectorize','vectorize'],
  ['stream','stream'], ['images','images'], ['cloudflare images','images']
])
const totalMetric = 'current_period_billed_usage_cost'
const costMetric = (family: Family | 'other') => family + '_billed_usage_cost'
export const cloudflareBillingMetricKeys = [
  totalMetric, costMetric('other'), ...[...new Set(families.values())].map(costMetric), ...cloudflareBillingMeterKeys
]

interface Charge {
  family: Family | undefined
  currency: string
  billed?: string
  contracted?: string
  effective?: string
  list?: string
  periodStart?: string
  chargeStart?: string
  chargeEnd?: string
  reading?: ReturnType<typeof cloudflareBillingMeter>
}

function namedFamily(value: unknown) {
  return typeof value === 'string' ? families.get(value.trim().toLowerCase()) : undefined
}

function charge(row: Record<string,unknown>, accountId: string, asOf: string): Charge | undefined {
  // The launch response did not include these two fields. A present identity/category must match.
  if ((row.ChargeCategory != null && row.ChargeCategory !== 'Usage') ||
    (row.BillingAccountId != null && (
      typeof row.BillingAccountId !== 'string' || row.BillingAccountId.toLowerCase() !== accountId.toLowerCase()
    ))) throw new ProviderError('invalid_response')

  const periodStart = row.BillingPeriodStart == null ? undefined : instant(row.BillingPeriodStart)
  const chargeStart = row.ChargePeriodStart == null ? undefined : instant(row.ChargePeriodStart)
  const chargeEnd = row.ChargePeriodEnd == null ? undefined : instant(row.ChargePeriodEnd)
  if ((chargeStart && chargeEnd && chargeStart >= chargeEnd) || (periodStart && periodStart > asOf)) {
    throw new ProviderError('invalid_response')
  }
  if (chargeStart && chargeStart > asOf) return undefined

  // For PayGo the provider documents equality. Sum per-charge amounts, never cumulative columns.
  const billed = row.BilledCost == null ? undefined : decimal(row.BilledCost)
  const contracted = row.ContractedCost == null ? undefined : decimal(row.ContractedCost)
  const effective = row.EffectiveCost == null ? undefined : decimal(row.EffectiveCost)
  const list = row.ListCost == null ? undefined : decimal(row.ListCost)
  if (billed === undefined && contracted === undefined) throw new ProviderError('invalid_response')
  const reading = cloudflareBillingMeter(row)
  return {
    family:reading?.meter.product ?? namedFamily(row.ServiceName) ?? namedFamily(row.ServiceFamilyName),
    currency:currency(row.BillingCurrency), billed, contracted, effective, list, periodStart, chargeStart, chargeEnd, reading
  }
}

function billableCharges(value: unknown, accountId: string, asOf: string, window?: ReturnType<typeof previousUtcDay>): Charge[] {
  const payload = object(value)
  if (payload.success !== true || !Array.isArray(payload.errors) || payload.errors.length || !Array.isArray(payload.result)) {
    throw new ProviderError('invalid_response')
  }
  return payload.result.flatMap(entry => {
    const row = object(entry)
    if (window && (!matchingInstant(row.ChargePeriodStart,window.periodStart) ||
      !matchingInstant(row.ChargePeriodEnd,window.periodEnd))) return []
    const parsed = charge(row,accountId,asOf)
    return parsed ? [parsed] : []
  })
}

function matchingInstant(value: unknown, expected: string): boolean {
  if (typeof value !== 'string') return false
  try {
    return instant(value) === expected
  } catch (cause) {
    if (cause instanceof ProviderError) return false
    throw cause
  }
}

function costEvidence(group: readonly Charge[], accountId: string) {
  function sum(field: 'billed' | 'contracted' | 'effective' | 'list') {
    return group.every(row => row[field] !== undefined)
      ? group.reduce((total,row) => combineDecimals(total,row[field]!,'add'),'0') : undefined
  }
  const start = group[0]!.periodStart
  return {
    billingAccountId:accountId.toLowerCase(),
    billingPeriodStart:group.every(row => row.periodStart === start) ? start : undefined,
    serviceName:group[0]!.family,
    billedCost:sum('billed'), contractedCost:sum('contracted'), effectiveCost:sum('effective'), listCost:sum('list')
  }
}

function chargeAmount(evidence: ReturnType<typeof costEvidence>) {
  const amount = evidence.billedCost ?? evidence.contractedCost
  if (amount === undefined) throw new ProviderError('invalid_response')
  return amount
}

export function cloudflareHistoricalBillableUsage(value: unknown, accountId: string, ctx: ReadContext): ProviderObservation[] {
  const window = previousUtcDay(ctx.asOf)
  return dailyBillingPoints(billableCharges(value,accountId,ctx.asOf,window),accountId,ctx,window)
}

function dailyBillingPoints(charges: Charge[], accountId: string, ctx: ReadContext,
  window: ReturnType<typeof previousUtcDay>, strict = true) {
  if (!charges.length) return []
  const partition = charges.some(entry => entry.family !== undefined)
  const rated = charges.map(charge => ({
    ...charge, metric:partition ? 'daily_' + costMetric(charge.family ?? 'other') : 'daily_billed_usage_cost'
  }))
  const groups = Map.groupBy(rated,row => JSON.stringify([row.metric,row.currency]))
  return [...groups.values()].flatMap(group => {
    const {metric,currency:curr} = group[0]!
    const evidence = costEvidence(group,accountId)
    // Snapshot cycle totals remain useful if unrelated cycles supply different amount axes.
    if (!strict && evidence.billedCost === undefined && evidence.contractedCost === undefined) return []
    return observations(ctx,[[metric,chargeAmount(evidence),{currency:curr,...window}]]).map(point => ({
      ...point,completeness:'unknown' as const,costEvidence:evidence
    }))
  })
}

export function cloudflareBillableUsage(value: unknown, accountId: string, ctx: ReadContext) {
  const charges = billableCharges(value,accountId,ctx.asOf)
  if (!charges.length) return {observations:[],daily:[]}

  // Publish a disjoint partition when product classification is available. The total is a fallback
  // for responses that don't carry any recognized product labels, never a second copy of spending.
  const partition = charges.some(entry => entry.family !== undefined)
  const needsPeriodResource = partition || new Set(charges.map(row => row.periodStart)).size > 1
  const rated = charges.map(charge => ({
    ...charge, metric:partition ? costMetric(charge.family ?? 'other') : totalMetric
  }))
  const groups = Map.groupBy(rated, row => JSON.stringify([row.metric,row.currency,row.periodStart]))
  const costPoints = [...groups.values()].flatMap(group => {
    const {metric,currency:curr,periodStart} = group[0]!
    const evidence = costEvidence(group,accountId)
    const amount = chargeAmount(evidence)
    const resourceId = needsPeriodResource && periodStart ? 'account/billing-period/' + periodStart : ctx.resourceId
    const metrics: RawMetric[] = [[metric,amount,{currency:curr,periodStart}]]
    return observations({...ctx,resourceId},metrics).map(point => ({...point,costEvidence:evidence}))
  })
  const meters = cloudflareBillingMeterTotals(charges.flatMap(({reading,periodStart}) =>
    reading && periodStart ? [{...reading,periodStart}] : []))
  const meterPoints = meters.length ? observations(ctx,meters) : []
  const byDay = Map.groupBy(charges.filter(({chargeStart,chargeEnd}) => chargeStart?.endsWith('T00:00:00.000Z') &&
    chargeEnd && chargeEnd <= ctx.asOf && Date.parse(chargeEnd) - Date.parse(chargeStart) === 86_400_000),
  row => row.chargeStart!)
  const daily = [...byDay.keys()].sort().flatMap(periodStart => {
    const rows = byDay.get(periodStart)!
    return dailyBillingPoints(rows,accountId,ctx,{periodStart,periodEnd:rows[0]!.chargeEnd!},false)
  })
  return {observations:[...costPoints,...meterPoints].map(point => ({...point,coverage:'account' as const,completeness:'unknown' as const})),daily}
}
