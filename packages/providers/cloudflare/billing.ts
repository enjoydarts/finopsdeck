import {
  combineDecimals, currency, decimal, instant, object, ProviderError, type Endpoint, type ProviderObservation
} from '../../plugin-sdk/src/index.ts'
import {observations, type RawMetric, type ReadContext} from '../src/collectors.ts'

export const cloudflareBillingEndpoint: Endpoint = {
  auth:'bearer',
  path:'/client/v4/accounts/{accountId}/billable-usage'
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
  totalMetric, costMetric('other'), ...[...new Set(families.values())].map(costMetric)
]

interface Charge {
  family: Family | undefined
  currency: string
  amount: string
  periodStart?: string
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
  const amount = decimal(row.BilledCost ?? row.ContractedCost)
  return {
    family:namedFamily(row.ServiceName) ?? namedFamily(row.ServiceFamilyName),
    currency:currency(row.BillingCurrency), amount, periodStart
  }
}

export function cloudflareBillableUsage(value: unknown, accountId: string, ctx: ReadContext): ProviderObservation[] {
  const payload = object(value)
  if (payload.success !== true || !Array.isArray(payload.errors) || payload.errors.length || !Array.isArray(payload.result)) {
    throw new ProviderError('invalid_response')
  }
  const charges = payload.result.flatMap(entry => {
    const parsed = charge(object(entry),accountId,ctx.asOf)
    return parsed ? [parsed] : []
  })
  if (!charges.length) return []

  // Publish a disjoint partition when product classification is available. The total is a fallback
  // for responses that don't carry any recognized product labels, never a second copy of spending.
  const partition = charges.some(entry => entry.family !== undefined)
  const needsPeriodResource = partition || new Set(charges.map(row => row.periodStart)).size > 1
  const rated = charges.map(charge => ({
    ...charge, metric:partition ? costMetric(charge.family ?? 'other') : totalMetric
  }))
  const groups = Map.groupBy(rated, row => JSON.stringify([row.metric,row.currency,row.periodStart]))
  return [...groups.values()].flatMap(group => {
    const {metric,currency:curr,periodStart} = group[0]!
    const amount = group.reduce((total,row) => combineDecimals(total,row.amount,'add'),'0')
    const resourceId = needsPeriodResource && periodStart ? 'account/billing-period/' + periodStart : ctx.resourceId
    const metrics: RawMetric[] = [[metric,amount,{currency:curr,periodStart}]]
    return observations({...ctx,resourceId},metrics).map(point => ({...point,coverage:'account',completeness:'unknown'}))
  })
}
