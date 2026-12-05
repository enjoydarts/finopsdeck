import {
  combineDecimals, currency, decimal, instant, object, previousUtcDay, ProviderError,
  type CollectionPage, type CostEvidence, type Endpoint, type ProviderObservation
} from '../../plugin-sdk/src/index.ts'
import {observations, type RawMetric, type ReadContext} from '../src/collectors.ts'
import {
  cloudflareBillingMeter, cloudflareBillingMeterKeys, cloudflareBillingMeterTotals, cloudflareDailyDbMeters,
  cloudflareWorkersBillingAllowance, isCloudflareDbMeter,
  type DatedBillingReading
} from './billing-meters.ts'
import {preciseInstant, submillisecondDigits, type HistoricalSubscriptionScope} from './usage-subscriptions.ts'

export const cloudflareBillingEndpoint: Endpoint = {
  auth:'bearer',
  path:'/client/v4/accounts/{accountId}/billable-usage'
}

export function cloudflareBillingDateRange(from: string, to: string): Endpoint {
  const params = new URLSearchParams({from,to})
  return {...cloudflareBillingEndpoint,path:cloudflareBillingEndpoint.path + '?' + params}
}

export function cloudflareHistoricalBillingEndpoint(asOf: string): Endpoint {
  const {periodStart,periodEnd} = previousUtcDay(asOf)
  // V1 returns data only if the query includes the renewal anchor. This covers the preceding
  // monthly anchor even in a 31-day month; the decoder still requires exact charge-day bounds.
  const from = new Date(Date.parse(periodStart) - 31 * 86_400_000).toISOString().slice(0,10)
  return cloudflareBillingDateRange(from,periodEnd.slice(0,10))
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
  lineKey: string
  family: Family | undefined
  currency: string
  accountIdentified: boolean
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
  preciseChargeStart?: string
  preciseChargeEnd?: string
  reading?: ReturnType<typeof cloudflareBillingMeter>
  zone?: {id:string; name?:string}
}

function namedFamily(value: unknown) {
  return typeof value === 'string' ? families.get(value.trim().toLowerCase()) : undefined
}

function billableFamily(row:Record<string,unknown>,reading:Charge['reading']) {
  return (reading?.compatibleUnit ? reading.meter.product : undefined) ?? namedFamily(row.ServiceName) ?? namedFamily(row.ServiceFamilyName)
}

function identifiesMeteredAccount(row:Record<string,unknown>,accountId:string) {
  return row.ChargeCategory === 'Usage' && typeof row.BillingAccountId === 'string' &&
    row.BillingAccountId.toLowerCase() === accountId.toLowerCase()
}

function matchesBillingScope(row: Record<string,unknown>, accountId: string) {
  return (row.ChargeCategory == null || row.ChargeCategory === 'Usage') &&
    (row.BillingAccountId == null || typeof row.BillingAccountId === 'string' &&
      row.BillingAccountId.toLowerCase() === accountId.toLowerCase())
}

const chargeDimensions = ['ServiceProviderName','HostProviderName','InvoiceIssuerName','SubscriptionId','ServiceFamilyName',
  'ServiceName','ZoneId','ZoneName','ChargeCategory','ChargeClass','ChargeDescription','ConsumedUnit','PricingUnit'] as const

function numericKey(value: unknown) {
  if (value == null) return null
  try {
    return decimal(value)
  } catch (cause) {
    if (!(cause instanceof ProviderError)) throw cause
    return value
  }
}

function repeatedChargeKeys(charges: readonly Charge[]) {
  const seen = new Set<string>()
  const repeated = new Set<string>()
  for (const {lineKey} of charges) {
    if (seen.has(lineKey)) repeated.add(lineKey)
    else seen.add(lineKey)
  }
  return repeated
}

function charge(row: Record<string,unknown>, accountId: string, asOf: string): Charge | undefined {
  // The launch response did not include these two fields. A present identity/category must match.
  if (!matchesBillingScope(row,accountId)) throw new ProviderError('invalid_response')

  const reading = cloudflareBillingMeter(row)
  const r2Meter = reading?.meter.product === 'r2'
  const isolatedMeterTime = reading !== undefined && (isCloudflareDbMeter(reading.meter) || r2Meter)
  const precisePeriodStart = isolatedMeterTime ? preciseInstant(row.BillingPeriodStart) : undefined
  const preciseChargeStart = isolatedMeterTime ? preciseInstant(row.ChargePeriodStart) : undefined
  const preciseChargeEnd = isolatedMeterTime ? preciseInstant(row.ChargePeriodEnd) : undefined
  // An invalid D1, KV or R2 meter timestamp leaves independent financial and sibling evidence available.
  const periodStart = isolatedMeterTime ? millisecondInstant(precisePeriodStart) : optionalInstant(row.BillingPeriodStart)
  const chargeStart = isolatedMeterTime ? millisecondInstant(preciseChargeStart) : optionalInstant(row.ChargePeriodStart)
  const chargeEnd = isolatedMeterTime ? millisecondInstant(preciseChargeEnd) : optionalInstant(row.ChargePeriodEnd)
  const first = isolatedMeterTime ? preciseChargeStart : chargeStart
  const last = isolatedMeterTime ? preciseChargeEnd : chargeEnd
  const inverted = first !== undefined && last !== undefined && first >= last
  if (r2Meter) {
    const preciseAsOf = asOf.slice(0,-1) + '000000Z'
    if ((precisePeriodStart && precisePeriodStart > preciseAsOf) || (!inverted && first && first > preciseAsOf)) return undefined
  }
  if ((!isolatedMeterTime && inverted) || (periodStart && periodStart > asOf)) {
    throw new ProviderError('invalid_response')
  }
  if (!inverted && chargeStart && chargeStart > asOf) return undefined

  // For PayGo the provider documents equality. Sum per-charge amounts, never cumulative columns.
  const billed = row.BilledCost == null ? undefined : decimal(row.BilledCost)
  const contracted = row.ContractedCost == null ? undefined : decimal(row.ContractedCost)
  const effective = row.EffectiveCost == null ? undefined : decimal(row.EffectiveCost)
  const list = row.ListCost == null ? undefined : decimal(row.ListCost)
  if (billed === undefined && contracted === undefined) throw new ProviderError('invalid_response')
  const accountIdentified = identifiesMeteredAccount(row,accountId)
  const identified = accountIdentified && !/[1-9]/.test(submillisecondDigits(row.BillingPeriodStart))
  const billingCurrency = currency(row.BillingCurrency)
  // V1 supplies no stable charge-line ID. Cumulative fields and display-only account metadata cannot identify a line.
  const zoneId = typeof row.ZoneId === 'string' && /^[a-f0-9]{32}$/i.test(row.ZoneId) ? row.ZoneId.toLowerCase() : undefined
  const lineKey = JSON.stringify([billingCurrency,
    precisePeriodStart ?? preciseInstant(row.BillingPeriodStart) ?? row.BillingPeriodStart,
    preciseChargeStart ?? preciseInstant(row.ChargePeriodStart) ?? row.ChargePeriodStart,
    preciseChargeEnd ?? preciseInstant(row.ChargePeriodEnd) ?? row.ChargePeriodEnd,
    ...chargeDimensions.map(key => zoneId && key === 'ZoneName' ? null : key === 'ZoneId' && zoneId ? zoneId : row[key]),
    numericKey(row.ConsumedQuantity),numericKey(row.PricingQuantity),billed,contracted,effective,list])
  return {
    lineKey,
    family:billableFamily(row,reading),
    currency:billingCurrency, accountIdentified, identifiedBilledUsage:identified && billed !== undefined,
    adjustment:row.ChargeClass != null || billed?.startsWith('-') === true,
    allowanceEligible:identified && row.ChargeClass == null && row.ZoneId == null && row.ZoneName == null &&
      (reading?.meter.product !== 'r2' || row.ServiceFamilyName === undefined || namedFamily(row.ServiceFamilyName) === 'r2') &&
      ![billed,contracted,effective,list].some(amount => amount?.startsWith('-')),
    billed, contracted, effective, list, periodStart, reading,
    // Keep cycle charges whose original bounds cannot be stored losslessly out of the daily chart.
    chargeStart:inverted || /[1-9]/.test(submillisecondDigits(row.ChargePeriodStart)) ? undefined : chargeStart,
    chargeEnd:inverted || /[1-9]/.test(submillisecondDigits(row.ChargePeriodEnd)) ? undefined : chargeEnd,
    preciseChargeStart:inverted ? undefined : preciseChargeStart,
    preciseChargeEnd:inverted ? undefined : preciseChargeEnd
  }
}

function billableRows(value: unknown) {
  const payload = object(value)
  if (payload.success !== true || payload.result_info != null ||
      !Array.isArray(payload.errors) || payload.errors.length || !Array.isArray(payload.result)) {
    throw new ProviderError('invalid_response')
  }
  return payload.result.map(object)
}

export function cloudflareFragmentBilledAmounts(value: unknown, accountId: string,
  window: {periodStart:string;chargeStart:string;chargeEnd:string}, subscriptionIds: readonly string[]
): {currency:string;amount:string;adjustment?:true}[] {
  const billingAnchor = preciseInstant(window.periodStart)!
  const first = preciseInstant(window.chargeStart)!
  const last = preciseInstant(window.chargeEnd)!
  const ids = new Set(subscriptionIds)
  const impliedId = subscriptionIds.length === 1 ? subscriptionIds[0] : undefined
  const represented = new Set<string>()
  const blockedCurrencies = new Set<string>()
  const charges: Charge[] = []
  for (const row of billableRows(value)) {
    const start = preciseInstant(row.ChargePeriodStart)
    const end = preciseInstant(row.ChargePeriodEnd)
    const inverted = start !== undefined && end !== undefined && start >= end
    if (!inverted && ((start && start >= last) || (end && end <= first))) continue
    const anchor = preciseInstant(row.BillingPeriodStart)
    if (!start && !end && anchor && anchor >= last) continue
    const id = row.SubscriptionId === undefined ? impliedId : row.SubscriptionId
    if (typeof id !== 'string' || !ids.has(id)) return []
    let code: string
    try {
      code = currency(row.BillingCurrency)
    } catch (cause) {
      if (cause instanceof ProviderError) return []
      throw cause
    }
    if (start === first && end === last && anchor === billingAnchor && row.ChargeClass == null && identifiesMeteredAccount(row,accountId)) {
      try {
        // An implicit and explicit spelling of the same charge cannot create two charges.
        const parsed = charge({...row,SubscriptionId:id},accountId,window.chargeEnd)
        if (parsed?.identifiedBilledUsage) {
          represented.add(id)
          charges.push(parsed)
          continue
        }
      } catch (cause) {
        if (!(cause instanceof ProviderError)) throw cause
      }
    }
    blockedCurrencies.add(code)
  }
  if (represented.size !== ids.size) return []
  const repeated = repeatedChargeKeys(charges)
  return [...Map.groupBy(charges,row=>row.currency)].sort(([a],[b])=>a.localeCompare(b)).flatMap(([currency,rows]) =>
    blockedCurrencies.has(currency) || rows.some(row=>repeated.has(row.lineKey)) ? [] :
      [{currency,amount:rows.reduce((total,row)=>combineDecimals(total,row.billed!,'add'),'0'),
        ...(rows.some(row=>row.adjustment) && {adjustment:true as const})}])
}

function optionalInstant(value: unknown) {
  return value == null ? undefined : instant(value)
}

function millisecondInstant(precise: string | undefined) {
  return precise ? precise.slice(0,-7) + 'Z' : undefined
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

function billingReadings(charges: readonly Charge[]): DatedBillingReading[] {
  return charges.flatMap(({reading,periodStart,chargeStart,chargeEnd,preciseChargeStart,preciseChargeEnd,accountIdentified,allowanceEligible,currency}) =>
    reading ? [{...reading,periodStart,chargeStart,chargeEnd,preciseChargeStart,preciseChargeEnd,accountIdentified,allowanceEligible,currency}] : [])
}

function dailyMeterBlock(periodStart: string, metricIds: readonly string[]): CollectionPage['cloudflareDailyMeterBlock'] {
  if (metricIds.length) return {reportedDate:periodStart.slice(0,10),metricIds}
}

export function cloudflareHistoricalBillableUsage(value: unknown, accountId: string, ctx: ReadContext,
  scope: HistoricalSubscriptionScope): CollectionPage {
  const window = previousUtcDay(ctx.asOf)
  const dayStart = window.periodStart.slice(0,-1) + '000000Z'
  const dayEnd = window.periodEnd.slice(0,-1) + '000000Z'
  const charges: Charge[] = []
  const representedSubscriptions = new Set<string>()
  const impliedSubscription = scope.wholeDay && scope.ids.size === 1 ? scope.ids.values().next().value : undefined
  const expected = (id:unknown): id is string => typeof id === 'string' && scope.ids.has(id)
  let subscriptionConflict = !scope.wholeDay
  const dbBlockers = new Map<string,boolean>()
  // An unidentifiable currency means every represented currency may be incomplete.
  const uncertainCurrencies = new Map<string | undefined,Set<Family | undefined>>()
  let malformed = false
  for (const row of billableRows(value)) {
    const start = preciseInstant(row.ChargePeriodStart)
    const end = preciseInstant(row.ChargePeriodEnd)
    if (start === dayStart && end === dayEnd) {
      const subscriptionId = row.SubscriptionId === undefined ? impliedSubscription : row.SubscriptionId
      if (!expected(subscriptionId)) subscriptionConflict = true
      // The implicit and explicit forms of the same subscription must share a charge identity.
      const parsed = charge(impliedSubscription && row.SubscriptionId === undefined ? {...row,SubscriptionId:impliedSubscription} : row,accountId,ctx.asOf)
      if (parsed) {
        // An unusable charge cannot establish coverage for its subscription in another currency or product.
        if (expected(subscriptionId) && parsed.identifiedBilledUsage && parsed.periodStart && parsed.periodStart <= window.periodStart) {
          representedSubscriptions.add(subscriptionId)
        }
        charges.push({...parsed,zone:billingZone(row)})
      }
      continue
    }
    const inverted = start !== undefined && end !== undefined && start >= end
    if (!inverted && ((start !== undefined && start >= dayEnd) || (end !== undefined && end <= dayStart))) continue
    const anchor = preciseInstant(row.BillingPeriodStart)
    if (!start && !end && anchor !== undefined && anchor >= dayEnd) continue
    if (row.SubscriptionId !== undefined && !expected(row.SubscriptionId)) subscriptionConflict = true
    const reading = cloudflareBillingMeter(row)
    // A same-meter charge that could overlap this day blocks an independent daily usage proof.
    if (reading && isCloudflareDbMeter(reading.meter) && matchesBillingScope(row,accountId)) {
      const key = reading.meter.meteredKey
      dbBlockers.set(key,dbBlockers.get(key) === true || !!(start || end || anchor) && identifiesMeteredAccount(row,accountId))
    }
    malformed ||= inverted || (row.ChargePeriodStart != null && !start) || (row.ChargePeriodEnd != null && !end)
    try {
      const code = currency(row.BillingCurrency)
      const family = identifiesMeteredAccount(row,accountId) ? billableFamily(row,reading) : undefined
      const products = uncertainCurrencies.get(code) ?? new Set<Family | undefined>()
      products.add(family)
      uncertainCurrencies.set(code,products)
    } catch (cause) {
      if (!(cause instanceof ProviderError)) throw cause
      uncertainCurrencies.set(undefined,new Set([undefined]))
      malformed = true
    }
  }
  const scopeProved = !subscriptionConflict && scope.ids.size > 0 && representedSubscriptions.size === scope.ids.size
  const readings = billingReadings(charges)
  if (!scopeProved) {
    uncertainCurrencies.set(undefined,new Set([undefined]))
    for (const {meter,accountIdentified} of readings) {
      if (isCloudflareDbMeter(meter) && accountIdentified) dbBlockers.set(meter.meteredKey,true)
    }
  }
  const usage = cloudflareDailyDbMeters(readings,ctx,dbBlockers)
  const cloudflareDailyMeterBlock = dailyMeterBlock(window.periodStart,usage.blockedMetricIds)
  const error = malformed && !charges.length ? 'invalid_response' : undefined
  if (error && !cloudflareDailyMeterBlock) throw new ProviderError(error)
  const costs = dailyBillingPoints(charges,accountId,ctx,window,uncertainCurrencies)
  return {
    observations:[...costs.observations,...usage.observations],
    ...(scopeProved && {cloudflareBillingSubscriptionIds:[...scope.ids].sort()}),
    ...(costs.omissions.length && {cloudflareBillingOmissions:{billingAccountId:accountId.toLowerCase(),charges:costs.omissions}}),
    ...(cloudflareDailyMeterBlock && {cloudflareDailyMeterBlock}),...(error && {error})
  }
}

type BillingOmission = NonNullable<CollectionPage['cloudflareBillingOmissions']>['charges'][number]

function dailyBillingPoints(charges: Charge[], accountId: string, ctx: ReadContext,
  window: ReturnType<typeof previousUtcDay>, uncertainCurrencies?: ReadonlyMap<string | undefined,ReadonlySet<Family | undefined>>) {
  const repeated = repeatedChargeKeys(charges)
  const duplicateFamilies = Map.groupBy(charges.filter(row=>repeated.has(row.lineKey)),row=>row.currency)
  const exactWindow = (code:string,family?:Family) => {
    if (!uncertainCurrencies || uncertainCurrencies.has(undefined)) return false
    const uncertain = uncertainCurrencies.get(code)
    const duplicates = duplicateFamilies.get(code)
    return (!uncertain || family !== undefined && !uncertain.has(undefined) && !uncertain.has(family)) &&
      (!duplicates || family !== undefined && !duplicates.some(row=>row.family === undefined || row.family === family))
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
  const omissions: BillingOmission[] = []
  const observationsForDay = [...groups.values()].flatMap(group => {
    const {metric,currency:curr,family} = group[0]!
    const evidence = costEvidence(group,accountId)
    if (group.some(row=>repeated.has(row.lineKey))) {
      omissions.push({metricId:ctx.manifest.id + '.' + metric,currency:curr,
        billingPeriodStart:evidence.billingPeriodStart ?? null,chargePeriodStart:window.periodStart})
      return []
    }
    // A routine snapshot cannot certify a dated subtotal for a currency with ambiguous lines.
    if (!uncertainCurrencies && duplicateFamilies.has(curr)) return []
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
  return {observations:observationsForDay,omissions}
}

export function cloudflareBillableUsage(value: unknown, accountId: string, ctx: ReadContext) {
  const futureR2Readings: DatedBillingReading[] = []
  const charges = billableRows(value).flatMap(row => {
    const parsed = charge(row,accountId,ctx.asOf)
    if (parsed) return [parsed]
    const reading = cloudflareBillingMeter(row)
    const start = preciseInstant(row.BillingPeriodStart)
    // A future charge in a started cycle supplies meter scope only. Its cost stays outside the snapshot.
    if (reading?.meter.product === 'r2' && start && start <= ctx.asOf.slice(0,-1) + '000000Z' &&
        identifiesMeteredAccount(row,accountId)) {
      const preciseChargeStart = preciseInstant(row.ChargePeriodStart)
      const preciseChargeEnd = preciseInstant(row.ChargePeriodEnd)
      futureR2Readings.push({
        ...reading, periodStart:millisecondInstant(start), chargeStart:millisecondInstant(preciseChargeStart),
        chargeEnd:millisecondInstant(preciseChargeEnd), preciseChargeStart, preciseChargeEnd, accountIdentified:true,
        allowanceEligible:!/[1-9]/.test(submillisecondDigits(row.BillingPeriodStart)) &&
          row.ChargeClass == null && row.ZoneId == null && row.ZoneName == null &&
          (row.ServiceFamilyName === undefined || namedFamily(row.ServiceFamilyName) === 'r2'),
        currency:typeof row.BillingCurrency === 'string' ? row.BillingCurrency.toUpperCase() : ''
      })
    }
    return []
  })

  // Publish a disjoint partition when product classification is available. The total is a fallback
  // for responses that don't carry any recognized product labels, never a second copy of spending.
  const partition = charges.some(entry => entry.family !== undefined)
  const needsPeriodResource = partition || new Set(charges.map(row => row.periodStart)).size > 1
  const rated = charges.map(charge => ({
    ...charge, metric:partition ? costMetric(charge.family ?? 'other') : totalMetric
  }))
  const groups = Map.groupBy(rated, row => JSON.stringify([row.metric,row.currency,row.periodStart]))
  const repeated = repeatedChargeKeys(charges)
  const cycleKey = (row:Charge) => JSON.stringify([row.currency,row.periodStart])
  const ambiguousCycles = new Set(charges.filter(row=>repeated.has(row.lineKey)).map(cycleKey))
  const omissions: BillingOmission[] = []
  const costPoints = [...groups.values()].flatMap(group => {
    const {metric,currency:curr,periodStart} = group[0]!
    if (group.some(row=>repeated.has(row.lineKey))) {
      omissions.push({metricId:ctx.manifest.id + '.' + metric,currency:curr,billingPeriodStart:periodStart ?? null})
      return []
    }
    const evidence = costEvidence(group,accountId)
    const amount = chargeAmount(evidence)
    const resourceId = needsPeriodResource && periodStart ? 'account/billing-period/' + periodStart : ctx.resourceId
    const metrics: RawMetric[] = [[metric,amount,{currency:curr,periodStart}]]
    return observations({...ctx,resourceId},metrics).map(point => ({...point,costEvidence:evidence,
      completeness:ambiguousCycles.has(cycleKey(group[0]!)) ? 'partial' as const : 'unknown' as const}))
  })
  const readings = [...billingReadings(charges),...futureR2Readings]
  const meters = cloudflareBillingMeterTotals(readings,ctx.asOf)
  const meterPoints = meters.length ? observations(ctx,meters) : []
  const byDay = Map.groupBy(charges.filter(({chargeStart,chargeEnd}) => chargeStart?.endsWith('T00:00:00.000Z') &&
    chargeEnd && chargeEnd <= ctx.asOf && Date.parse(chargeEnd) - Date.parse(chargeStart) === 86_400_000),
  row => row.chargeStart!)
  const daily = [...byDay.keys()].sort().flatMap(periodStart => {
    const rows = byDay.get(periodStart)!
    const result = dailyBillingPoints(rows,accountId,ctx,{periodStart,periodEnd:rows[0]!.chargeEnd!})
    omissions.push(...result.omissions)
    return result.observations
  })
  const snapshot = [...costPoints,...meterPoints.map(point=>({...point,completeness:'unknown' as const}))]
    .map(point => ({...point,coverage:'account' as const}))
  const workersAllowance = cloudflareWorkersBillingAllowance(readings,accountId,ctx,snapshot)
  const usage = cloudflareDailyDbMeters(readings,ctx)
  const cloudflareDailyMeterBlock = dailyMeterBlock(previousUtcDay(ctx.asOf).periodStart,usage.blockedMetricIds)
  const refreshedCycleMeterIds = [...new Set(readings.filter(row =>
    row.accountIdentified && (isCloudflareDbMeter(row.meter) || row.meter.product === 'r2'))
    .map(row => ctx.manifest.id + '.' + row.meter.meteredKey))]
  return {observations:snapshot,daily,dailyUsage:usage.observations,refreshedCycleMeterIds,
    ...(omissions.length && {cloudflareBillingOmissions:{billingAccountId:accountId.toLowerCase(),charges:omissions}}),
    ...(workersAllowance && {workersAllowance}),...(cloudflareDailyMeterBlock && {cloudflareDailyMeterBlock})}
}
