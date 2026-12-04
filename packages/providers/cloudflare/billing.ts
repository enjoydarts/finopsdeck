import {
  combineDecimals, currency, decimal, instant, object, previousUtcDay, ProviderError,
  type CostEvidence, type Endpoint, type ProviderObservation
} from '../../plugin-sdk/src/index.ts'
import {observations, type RawMetric, type ReadContext} from '../src/collectors.ts'
import {
  cloudflareBillingMeter, cloudflareBillingMeterKeys, cloudflareBillingMeterTotals, cloudflareWorkersBillingAllowance,
  type DatedBillingReading
} from './billing-meters.ts'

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
const zoneChargeRowLimit = 512
const zoneCountLimit = 256
const zoneEvidenceByteLimit = 16_384
export const cloudflareBillingMetricKeys = [
  totalMetric, costMetric('other'), ...[...new Set(families.values())].map(costMetric), ...cloudflareBillingMeterKeys
]

interface Charge {
  family: Family | undefined
  currency: string
  identifiedBilledUsage: boolean
  adjustment: boolean
  allowanceEligible: boolean
  billed?: string
  contracted?: string
  effective?: string
  list?: string
  periodStart?: string
  chargeStart?: string
  chargeEnd?: string
  reading?: ReturnType<typeof cloudflareBillingMeter>
  zone?: {id:string; name?:string}
}

function namedFamily(value: unknown) {
  return typeof value === 'string' ? families.get(value.trim().toLowerCase()) : undefined
}

function billableFamily(row:Record<string,unknown>,reading:Charge['reading']) {
  return reading?.meter.product ?? namedFamily(row.ServiceName) ?? namedFamily(row.ServiceFamilyName)
}

function identifiesMeteredAccount(row:Record<string,unknown>,accountId:string) {
  return row.ChargeCategory === 'Usage' && typeof row.BillingAccountId === 'string' &&
    row.BillingAccountId.toLowerCase() === accountId.toLowerCase()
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
  const identified = identifiesMeteredAccount(row,accountId) && !/[1-9]/.test(submillisecondDigits(row.BillingPeriodStart))
  return {
    family:billableFamily(row,reading),
    currency:currency(row.BillingCurrency), identifiedBilledUsage:identified && billed !== undefined,
    adjustment:row.ChargeClass != null || billed?.startsWith('-') === true,
    allowanceEligible:identified && row.ChargeClass == null && row.ZoneId == null && row.ZoneName == null &&
      ![billed,contracted,effective,list].some(amount => amount?.startsWith('-')),
    billed, contracted, effective, list, periodStart, reading,
    // Keep cycle charges whose original bounds cannot be stored losslessly out of the daily chart.
    chargeStart:/[1-9]/.test(submillisecondDigits(row.ChargePeriodStart)) ? undefined : chargeStart,
    chargeEnd:/[1-9]/.test(submillisecondDigits(row.ChargePeriodEnd)) ? undefined : chargeEnd
  }
}

function billableRows(value: unknown) {
  const payload = object(value)
  if (payload.success !== true || !Array.isArray(payload.errors) || payload.errors.length || !Array.isArray(payload.result)) {
    throw new ProviderError('invalid_response')
  }
  return payload.result.map(object)
}

function submillisecondDigits(value: unknown) {
  return typeof value === 'string' ? (/\.(\d+)(?:Z|[+-])/.exec(value)?.[1] ?? '').slice(3) : ''
}

// The SDK's stored timestamps have millisecond resolution. Compare the original
// nanoseconds so a fractionally open interval cannot become a full UTC day.
function preciseInstant(value: unknown): string | undefined {
  if (value == null) return
  try {
    return instant(value).slice(0,-1) + submillisecondDigits(value).padEnd(6,'0') + 'Z'
  } catch (cause) {
    if (cause instanceof ProviderError) return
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

function billingZone(row: Record<string,unknown>): Charge['zone'] {
  const {ZoneId:id, ZoneName:name} = row
  if (typeof id !== 'string' || !/^[a-f0-9]{32}$/i.test(id)) return
  const validName = typeof name === 'string' && /^[^\p{Cc}\p{Cs}\p{Zl}\p{Zp}\p{Bidi_Control}]{1,253}$/u.test(name) &&
    name.trim() === name
  return {id:id.toLowerCase(),name:validName ? name : undefined}
}

function zoneBilledCost(group: readonly Charge[]): CostEvidence['cloudflareZoneBilledCost'] {
  if (group.length > zoneChargeRowLimit) return
  const byZone = new Map<string,{name?:string; amount:string}>()
  let unattributed = '0'
  for (const {zone,billed} of group) {
    if (billed === undefined) return
    if (zone === undefined) {
      unattributed = combineDecimals(unattributed,billed,'add')
      continue
    }
    const {id,name} = zone
    const sum = byZone.get(id) ?? {amount:'0'}
    // Keep the label stable if a zone is renamed or rows arrive in a different order.
    if (name && (!sum.name || name < sum.name)) sum.name = name
    sum.amount = combineDecimals(sum.amount,billed,'add')
    byZone.set(id,sum)
  }
  if (byZone.size > zoneCountLimit) return
  const zones = [...byZone.keys()].sort().map(id => {
    const {name,amount} = byZone.get(id)!
    return {id,name:name ?? id,amount}
  })
  // Measure the compact receipt representation used for one billed currency.
  const encoded = JSON.stringify([group[0]!.currency,unattributed,zones.map(({id,name,amount}) => [id,name,amount])])
  if (new TextEncoder().encode(encoded).byteLength <= zoneEvidenceByteLimit) return {zones,unattributed}
}

export function cloudflareHistoricalBillableUsage(value: unknown, accountId: string, ctx: ReadContext): ProviderObservation[] {
  const window = previousUtcDay(ctx.asOf)
  const dayStart = window.periodStart.slice(0,-1) + '000000Z'
  const dayEnd = window.periodEnd.slice(0,-1) + '000000Z'
  const charges: Charge[] = []
  // An unidentifiable currency means every represented currency may be incomplete.
  const uncertainCurrencies = new Map<string | undefined,Set<Family | undefined>>()
  let malformed = false
  for (const row of billableRows(value)) {
    const start = preciseInstant(row.ChargePeriodStart)
    const end = preciseInstant(row.ChargePeriodEnd)
    if (start === dayStart && end === dayEnd) {
      const parsed = charge(row,accountId,ctx.asOf)
      if (parsed) charges.push({...parsed,zone:billingZone(row)})
      continue
    }
    const inverted = start !== undefined && end !== undefined && start >= end
    if (!inverted && ((start !== undefined && start >= dayEnd) || (end !== undefined && end <= dayStart))) continue
    const anchor = preciseInstant(row.BillingPeriodStart)
    if (!start && !end && anchor !== undefined && anchor >= dayEnd) continue
    malformed ||= inverted || (row.ChargePeriodStart != null && !start) || (row.ChargePeriodEnd != null && !end)
    try {
      const code = currency(row.BillingCurrency)
      const family = identifiesMeteredAccount(row,accountId) ? billableFamily(row,cloudflareBillingMeter(row)) : undefined
      const products = uncertainCurrencies.get(code) ?? new Set<Family | undefined>()
      products.add(family)
      uncertainCurrencies.set(code,products)
    } catch (cause) {
      if (!(cause instanceof ProviderError)) throw cause
      uncertainCurrencies.set(undefined,new Set([undefined]))
      malformed = true
    }
  }
  if (malformed && !charges.length) throw new ProviderError('invalid_response')
  return dailyBillingPoints(charges,accountId,ctx,window,uncertainCurrencies)
}

function dailyBillingPoints(charges: Charge[], accountId: string, ctx: ReadContext,
  window: ReturnType<typeof previousUtcDay>, uncertainCurrencies?: ReadonlyMap<string | undefined,ReadonlySet<Family | undefined>>) {
  if (!charges.length) return []
  const exactWindow = (code:string,family?:Family) => {
    if (!uncertainCurrencies || uncertainCurrencies.has(undefined)) return false
    const uncertain = uncertainCurrencies.get(code)
    return !uncertain || family !== undefined && !uncertain.has(undefined) && !uncertain.has(family)
  }
  const sharedAnchor = (rows:Charge[]) => {
    const anchor = rows[0]!.periodStart
    return anchor !== undefined && anchor <= window.periodStart &&
      rows.every(row=>row.identifiedBilledUsage && row.periodStart === anchor)
  }
  const complete = new Set<string>()
  if (uncertainCurrencies) {
    for (const [currency,rows] of Map.groupBy(charges,row => row.currency)) {
      if (exactWindow(currency) && sharedAnchor(rows)) complete.add(currency)
    }
  }
  const partition = charges.some(entry => entry.family !== undefined)
  const rated = charges.map(charge => ({
    ...charge, metric:partition ? 'daily_' + costMetric(charge.family ?? 'other') : 'daily_billed_usage_cost'
  }))
  const groups = Map.groupBy(rated,row => JSON.stringify([row.metric,row.currency]))
  return [...groups.values()].flatMap(group => {
    const {metric,currency:curr,family} = group[0]!
    const evidence = costEvidence(group,accountId)
    // A product with no shared amount axis has no sum. Its currency is already partial.
    if (evidence.billedCost === undefined && evidence.contractedCost === undefined) return []
    const completeness: ProviderObservation['completeness'] = uncertainCurrencies === undefined ? 'unknown'
      : complete.has(curr) ? 'complete' : 'partial'
    const independentProduct = family !== undefined && exactWindow(curr,family) && sharedAnchor(group)
    const adjustment = completeness === 'complete' || independentProduct ? {adjustment:group.some(row=>row.adjustment)} : {}
    const productBilledCostComplete = completeness === 'partial' && independentProduct
      ? {productBilledCostComplete:true as const} : {}
    const zoneDetail = completeness === 'complete' ? zoneBilledCost(group) : undefined
    return observations(ctx,[[metric,chargeAmount(evidence),{currency:curr,...window}]]).map(point => ({
      ...point,completeness,costEvidence:{...evidence,...adjustment,...productBilledCostComplete,
        ...(zoneDetail && {cloudflareZoneBilledCost:zoneDetail})}
    }))
  })
}

export function cloudflareBillableUsage(value: unknown, accountId: string, ctx: ReadContext) {
  const charges = billableRows(value).flatMap(row => charge(row,accountId,ctx.asOf) ?? [])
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
  const readings: DatedBillingReading[] = charges.flatMap(({reading,periodStart,chargeStart,chargeEnd,allowanceEligible,currency}) =>
    reading ? [{...reading,periodStart,chargeStart,chargeEnd,allowanceEligible,currency}] : [])
  const meters = cloudflareBillingMeterTotals(readings.flatMap(row => row.periodStart ? [{...row,periodStart:row.periodStart}] : []))
  const meterPoints = meters.length ? observations(ctx,meters) : []
  const byDay = Map.groupBy(charges.filter(({chargeStart,chargeEnd}) => chargeStart?.endsWith('T00:00:00.000Z') &&
    chargeEnd && chargeEnd <= ctx.asOf && Date.parse(chargeEnd) - Date.parse(chargeStart) === 86_400_000),
  row => row.chargeStart!)
  const daily = [...byDay.keys()].sort().flatMap(periodStart => {
    const rows = byDay.get(periodStart)!
    return dailyBillingPoints(rows,accountId,ctx,{periodStart,periodEnd:rows[0]!.chargeEnd!})
  })
  const snapshot = [...costPoints,...meterPoints].map(point => ({...point,coverage:'account' as const,completeness:'unknown' as const}))
  const workersAllowance = cloudflareWorkersBillingAllowance(readings,accountId,ctx,snapshot)
  return {observations:snapshot,daily,...(workersAllowance && {workersAllowance})}
}
