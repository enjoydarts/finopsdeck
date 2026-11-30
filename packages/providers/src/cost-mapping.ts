import {currency, decimal, instant, ProviderError, type CostRecord, type ProviderObservation} from '../../plugin-sdk/src/index.ts'

const sourceRefs: Readonly<Record<string,string>> = {
  cloudflare:'https://developers.cloudflare.com/api/resources/billing/subresources/usage/methods/get_account_usage_v1/',
  oci:'https://docs.oracle.com/en-us/iaas/Content/Billing/Concepts/costanalysisoverview.htm',
  openrouter:'https://openrouter.ai/docs/api/api-reference/analytics/get-user-activity',
  upstash:'https://upstash.com/docs/devops/developer-api/redis/get_database_stats',
  vercel:'https://vercel.com/docs/rest-api/billing/list-focus-billing-charges'
}

function grainOf(providerId: string, key: string): CostRecord['grain'] | undefined {
  if (providerId === 'cloudflare' && key.endsWith('_billed_usage_cost')) {
    return key.startsWith('daily_') ? 'daily' : 'billing_cycle'
  }
  if ((providerId === 'openrouter' && key === 'daily_inference_cost') ||
    (providerId === 'upstash' && key === 'previous_day_cost') ||
    (providerId === 'vercel' && key === 'daily_billed_cost') || (providerId === 'oci' && key === 'daily_cost')) return 'daily'
  if (providerId === 'upstash' && key === 'monthly_cost') return 'month_to_date'
}

async function accountKey(providerId: string, accountId: string) {
  const input = new TextEncoder().encode(providerId + ':' + accountId)
  const hash = await crypto.subtle.digest('SHA-256',input)
  return Array.from(new Uint8Array(hash), part => part.toString(16).padStart(2,'0')).join('')
}

export async function mapCostRecords(providerId: string, connectionId: string, points: readonly ProviderObservation[]) {
  const out: CostRecord[] = []
  const sourceRef = sourceRefs[providerId]
  if (!sourceRef) return out
  const accounts = new Map<string,Promise<string>>()
  for (const point of points) {
    if (point.source !== 'api' || point.kind !== 'cost' || point.unit !== 'money' || !point.currency ||
        !point.metricId.startsWith(providerId + '.')) continue
    const key = point.metricId.slice(providerId.length + 1)
    const grain = grainOf(providerId,key)
    if (!grain) continue
    try {
      const evidence = point.costEvidence
      const billingCurrency = currency(point.currency)
      const start = point.periodStart ? instant(point.periodStart) : null
      const end = point.periodEnd ? instant(point.periodEnd) : null
      const billingPeriodStart = evidence?.billingPeriodStart ? instant(evidence.billingPeriodStart) :
        grain !== 'daily' ? start : null
      const billingPeriodEnd = evidence?.billingPeriodEnd ? instant(evidence.billingPeriodEnd) :
        grain === 'month_to_date' ? end : null
      const observedAt = instant(point.observedAt)
      if ((grain !== 'billing_cycle' && (!start || !end)) || (start && end && start >= end) ||
          (billingPeriodStart && billingPeriodEnd && billingPeriodStart >= billingPeriodEnd)) continue
      const reported = decimal(point.value)
      const actual = point.quality === 'actual'
      const amount = (value: string | undefined) => actual && value !== undefined ? decimal(value) : null
      const legacyBilledAmount = providerId === 'openrouter' || providerId === 'upstash' ? point.value : undefined
      const billedCost = amount(evidence?.billedCost ?? legacyBilledAmount)
      const account = evidence?.billingAccountId
      if (account && !accounts.has(account)) accounts.set(account,accountKey(providerId,account))
      const resourceId = point.coverage === 'resource' ? point.resourceId : null
      out.push({
        connectionId,sourceRecordKey:JSON.stringify([point.metricId,point.resourceId,billingCurrency,start,end]),
        sourceRevision:point.providerUpdatedAt ? instant(point.providerUpdatedAt) : null,
        mappingVersion:providerId + '/1',focusInputVersion:evidence?.focusInputVersion ?? null,
        sourceType:actual ? evidence?.focusInputVersion ? 'native_focus' : 'provider_api' :
          point.quality === 'estimated' ? 'estimate' : 'manual',
        sourceRef,billingAccountKey:account ? await accounts.get(account)! : null,billingCurrency,
        billingPeriodStart,billingPeriodEnd,chargePeriodStart:grain === 'daily' ? start : null,
        chargePeriodEnd:grain === 'daily' ? end : null,
        billedCost,effectiveCost:amount(evidence?.effectiveCost),
        listCost:amount(evidence?.listCost),contractedCost:amount(evidence?.contractedCost),
        reportedCost:actual && billedCost === null ? reported : null,
        estimatedCost:point.quality === 'estimated' ? reported : null,
        manualCost:point.quality === 'manual' ? reported : null,
        serviceName:evidence?.serviceName ?? (providerId === 'upstash' ? 'Redis' : providerId === 'openrouter' ? 'Inference' : null),
        resourceId,metricId:point.metricId,grain,scope:point.coverage,completeness:point.completeness,observedAt
      })
    } catch (cause) {
      if (!(cause instanceof ProviderError)) throw cause
    }
  }
  return out
}
