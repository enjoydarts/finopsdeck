import {currency, decimal, instant, ProviderError, utcCalendarMonth, type CostRecord, type ProviderObservation} from '../../plugin-sdk/src/index.ts'

const sourceRefs: Readonly<Record<string,string>> = {
  aiven:'https://api.aiven.io/doc/#operation/OrganizationBillingInvoiceList',
  aircloud:'https://docs.aircloud.dev/account/billing',
  anthropic:'https://platform.claude.com/docs/en/api/beta/organization/analytics/cost/list',
  apify:'https://docs.apify.com/api/v2/users-me-usage-monthly-get',
  atlas_cloud:'https://www.atlascloud.ai/docs/public-api/model-costs',
  brightdata:'https://docs.brightdata.com/api-reference/account-management-api/Export_cost_breakdown',
  cloudflare:'https://developers.cloudflare.com/api/resources/billing/subresources/usage/methods/get_account_usage_v1/',
  datadog:'https://docs.datadoghq.com/api/latest/usage-metering/get-historical-cost-across-your-account/',
  digitalocean:'https://docs.digitalocean.com/reference/api/reference/billing/#balance_get',
  dnsimple:'https://developer.dnsimple.com/v2/billing-charges/',
  elastic_cloud:'https://www.elastic.co/docs/api/cloud-billing/operation/operation-gethistoryv1',
  fastly:'https://www.fastly.com/documentation/reference/api/account/invoices/',
  grafana:'https://grafana.com/docs/grafana/latest/developer-resources/api-reference/cloud-api/#billed-usage',
  github:'https://docs.github.com/en/rest/billing/usage#get-billing-usage-summary-for-an-organization',
  heroku:'https://devcenter.heroku.com/articles/platform-api-reference#invoice',
  ionos_cloud:'https://api.ionos.com/docs/billing/v3/#operation/invoicesFindByPeriod',
  leaseweb:'https://developer.leaseweb.com/docs/#tag/invoices',
  linode:'https://techdocs.akamai.com/linode-api/reference/get-invoices',
  mongodb_atlas:'https://www.mongodb.com/docs/api/doc/atlas-admin-api-v2/operation/operation-listorginvoices',
  northflank:'https://northflank.com/docs/v1/api/billing-api',
  novita:'https://novita.ai/docs/api-reference/basic-query-monthly-bill',
  oci:'https://docs.oracle.com/en-us/iaas/Content/Billing/Concepts/costanalysisoverview.htm',
  openai:'https://developers.openai.com/api/reference/resources/admin/subresources/organization/subresources/usage/methods/costs',
  openrouter:'https://openrouter.ai/docs/api/api-reference/analytics/get-user-activity-grouped-by-endpoint',
  posthog:'https://posthog.com/docs/api/organizations',
  qdrant:'https://github.com/qdrant/qdrant-cloud-public-api/blob/main/proto/qdrant/cloud/metering/v1/metering.proto',
  runpod:'https://docs.runpod.io/api-reference-v2/billing/get-aggregated-billing-history',
  scaleway:'https://www.scaleway.com/en/developers/api/billing/consumption#get-monthly-consumption',
  upcloud:'https://developers.upcloud.com/api/1.3/account#get-monthly-billing-summary-with-resource-details',
  upstash:'https://upstash.com/docs/devops/developer-api/redis/get_database_stats',
  venice:'https://docs.venice.ai/api-reference/endpoint/billing/usage-analytics',
  vultr:'https://docs.vultr.com/platform/billing/view-payment-history',
  vercel:'https://vercel.com/docs/rest-api/billing/list-focus-billing-charges'
}

const anthropicReportRefs = {
  'anthropic-console-cost-report':'https://platform.claude.com/docs/en/api/beta/organization/cost_report/retrieve',
  'anthropic-enterprise-cost-report':'https://platform.claude.com/docs/en/api/beta/organization/analytics/cost_report/list'
} as const

const costMetricRefs: Readonly<Record<string,string>> = {
  'aiven.marketplace_cost':'https://api.aiven.io/doc/#operation/BillingGroupFeeBreakdownAggregate',
  'digitalocean.invoice_total':'https://docs.digitalocean.com/reference/api/reference/billing/#invoices_list',
  'datadog.estimated_cost':'https://docs.datadoghq.com/api/latest/usage-metering/get-estimated-cost-across-your-account/',
  'scaleway.invoice_taxed_total':'https://www.scaleway.com/en/developers/api/billing/invoices#list-invoices'
}

export const fastlyProductRegionCost = 'fastly.invoiced_product_region_amount'

/** Report-level details and funding documents can overlap the account's reported spend. */
export const nonAdditiveSpendMetrics = [
  'digitalocean.invoice_total','github.daily_ai_credit_cost','github.daily_net_cost','openrouter.daily_byok_inference_cost',
  fastlyProductRegionCost,
  'apify.monthly_usage_cost','apify.daily_service_cost','dnsimple.daily_issued_charges','dnsimple.daily_product_charges',
  'grafana.previous_month_logs_charge','grafana.previous_month_metrics_charge','grafana.previous_month_product_charge',
  'ionos_cloud.monthly_invoice_total','leaseweb.monthly_invoice_total','upcloud.monthly_resource_usage_cost',
  'qdrant.monthly_gross_usage_cost','qdrant.monthly_net_usage_cost','qdrant.monthly_usage_discount','qdrant.monthly_prepaid_credits_used',
  'scaleway.invoice_taxed_total'
] as const

const invoiceResourcePatterns = new Map<string,RegExp>([
  ['fastly.invoiced_amount',/^invoice\/\d{1,60}$/],['linode.invoice_total',/^invoice\/\d{1,60}$/],
  ['vultr.invoice_total',/^invoice\/\d{1,60}$/],['leaseweb.invoice_total',/^invoice\/[^/\s]+$/],
  ['ionos_cloud.invoice_total',/^invoice\/\d{1,60}\/[^/\s]+$/],['dnsimple.invoice_issued_amount',/^invoice\/\d{1,60}\/[^/\s]+$/]
])
export const invoiceDocumentMetrics: ReadonlySet<string> = new Set(invoiceResourcePatterns.keys())

const reportedOnlyProviders = new Set(['apify','digitalocean','dnsimple','github','grafana','ionos_cloud','northflank','openrouter','qdrant','runpod','scaleway','upcloud','venice'])
export const accountUsageDays: ReadonlySet<string> = new Set(['apify.daily_usage_cost','northflank.daily_cost','runpod.daily_cost','venice.daily_usd_cost'])
export const calendarMonthSnapshotMetrics: ReadonlySet<string> = new Set([
  'qdrant.monthly_metered_cost','scaleway.current_month_consumption'
])

const recordedGrains = new Map<string,CostRecord['grain']>([
  ['aircloud.daily_cost','daily'],['apify.daily_usage_cost','daily'],
  ['atlas_cloud.daily_model_cost','daily'],['brightdata.daily_cost','daily'],
  ['aiven.invoice_total','billing_cycle'], ['aiven.marketplace_cost','billing_cycle'],
  ['datadog.historical_cost','billing_cycle'], ['datadog.estimated_cost','month_to_date'],
  ['digitalocean.month_to_date_usage','month_to_date'], ['digitalocean.invoice_total','billing_cycle'],
  ['dnsimple.invoice_issued_amount','billing_cycle'],
  ['elastic_cloud.paid_invoice_total','billing_cycle'],
  ['fastly.invoiced_amount','billing_cycle'],['heroku.invoice_total','billing_cycle'],
  ['grafana.previous_month_logs_charge','billing_cycle'], ['grafana.previous_month_metrics_charge','billing_cycle'],
  ['grafana.previous_month_product_charge','billing_cycle'],
  ['github.daily_metered_cost','daily'],
  ['ionos_cloud.invoice_total','billing_cycle'],
  ['leaseweb.invoice_total','billing_cycle'],['linode.invoice_total','billing_cycle'],
  ['mongodb_atlas.issued_charges','billing_cycle'], ['mongodb_atlas.pending_charges','billing_cycle'],
  ['northflank.daily_cost','daily'],['runpod.daily_cost','daily'],
  ['novita.invoice_payable','billing_cycle'],['upcloud.monthly_usage_cost','billing_cycle'],
  ['upcloud.current_month_usage_cost','month_to_date'],
  ['venice.daily_usd_cost','daily'],['vultr.invoice_total','billing_cycle'],
  ['anthropic.daily_cost','daily'], ['oci.daily_cost','daily'], ['openai.daily_cost','daily'], ['openrouter.daily_inference_cost','daily'],
  ['posthog.invoice_total','billing_cycle'], ['posthog.current_period_spend','billing_cycle'], ['posthog.daily_spend','daily'],
  ['qdrant.monthly_metered_cost','month_to_date'],
  ['scaleway.current_month_consumption','month_to_date'], ['scaleway.invoice_taxed_total','billing_cycle'],
  ['upstash.previous_day_cost','daily'], ['upstash.monthly_cost','month_to_date'], ['vercel.daily_billed_cost','daily']
])

function grainOf(providerId: string, key: string): CostRecord['grain'] | undefined {
  if (providerId === 'cloudflare' && key.endsWith('_billed_usage_cost')) {
    return key.startsWith('daily_') ? 'daily' : 'billing_cycle'
  }
  return recordedGrains.get(providerId + '.' + key)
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
    const configuredGrain = grainOf(providerId,key)
    if (!configuredGrain) continue
    try {
      const invoicePattern = invoiceResourcePatterns.get(point.metricId)
      const invoiceDocument = invoicePattern !== undefined
      if (invoicePattern && !invoicePattern.test(point.resourceId)) continue
      const evidence = point.costEvidence
      if (providerId === 'dnsimple' && (point.resourceId.split('/')[1] !== evidence?.billingAccountId ||
          !point.reportedDate || instant(point.reportedDate + 'T00:00:00Z',true).slice(0,10) !== point.reportedDate)) continue
      const billingCurrency = currency(point.currency)
      const start = point.periodStart ? instant(point.periodStart) : null
      const end = point.periodEnd ? instant(point.periodEnd) : null
      const observedAt = instant(point.observedAt)
      const isCalendarMonthSnapshot = calendarMonthSnapshotMetrics.has(point.metricId)
      const isAccountUsageDay = accountUsageDays.has(point.metricId)
      if (isAccountUsageDay && (point.coverage !== 'account' || point.resourceId !== 'account' || point.quality !== 'actual' ||
          !start || !end || !start.endsWith('T00:00:00.000Z') || Date.parse(end) - Date.parse(start) !== 86_400_000 ||
          end > observedAt || (providerId !== 'northflank' && billingCurrency !== 'USD'))) continue
      const upcloudUsage = providerId === 'upcloud'
      const upcloudEstimate = point.metricId === 'upcloud.current_month_usage_cost'
      if (isCalendarMonthSnapshot || upcloudUsage) {
        if (!start || !end || observedAt < start || point.coverage !== 'account' ||
            (isCalendarMonthSnapshot && !evidence?.billingAccountId)) continue
        const period = utcCalendarMonth(start)
        if (start !== period.periodStart || end !== period.periodEnd) continue
        if (upcloudUsage && (upcloudEstimate ? end <= observedAt || point.quality !== 'estimated' :
          end > observedAt || point.quality !== 'actual')) continue
      }
      const grain = isCalendarMonthSnapshot && end && end <= observedAt ? 'billing_cycle' : configuredGrain
      const hasBillingPeriod = !upcloudUsage && !isAccountUsageDay && (!invoiceDocument || providerId === 'fastly')
      const billingPeriodStart = !hasBillingPeriod ? null : evidence?.billingPeriodStart ? instant(evidence.billingPeriodStart) :
        grain !== 'daily' ? start : null
      const billingPeriodEnd = !hasBillingPeriod ? null : evidence?.billingPeriodEnd ? instant(evidence.billingPeriodEnd) :
        grain === 'daily' || point.metricId === 'mongodb_atlas.pending_charges' ? null : end
      const sourceRevision = !['dnsimple','leaseweb'].includes(providerId) && !isAccountUsageDay && point.providerUpdatedAt ? instant(point.providerUpdatedAt) : null
      if ((grain !== 'billing_cycle' && (!start || !end)) || (start && end && start >= end) ||
          (billingPeriodStart && billingPeriodEnd && billingPeriodStart >= billingPeriodEnd)) continue
      if (point.metricId === 'digitalocean.month_to_date_usage') {
        if (!sourceRevision || point.coverage !== 'account') continue
        const period = utcCalendarMonth(sourceRevision)
        if (billingPeriodStart !== period.periodStart || billingPeriodEnd !== period.periodEnd) continue
      }
      const reported = decimal(point.value)
      const actual = point.quality === 'actual'
      const elasticPayment = point.metricId === 'elastic_cloud.paid_invoice_total'
      const reportedOnly = reportedOnlyProviders.has(providerId) || elasticPayment
      const amount = (value: string | undefined) => actual && !reportedOnly && value !== undefined ? decimal(value) : null
      const billedCost = amount(evidence?.billedCost)
      const focusInputVersion = reportedOnly || invoiceDocument ? null : evidence?.focusInputVersion ?? null
      const account = isAccountUsageDay ? undefined : evidence?.billingAccountId
      if (account && !accounts.has(account)) accounts.set(account,accountKey(providerId,account))
      const resourceId = point.coverage === 'resource' || invoiceDocument ? point.resourceId : null
      const atlasIssued = point.metricId === 'mongodb_atlas.issued_charges'
      const atlasPending = point.metricId === 'mongodb_atlas.pending_charges'
      const stableInvoiceKey = invoiceDocument && ['dnsimple','fastly','ionos_cloud','leaseweb'].includes(providerId)
      // A corrected invoice keeps its source identity across changes in dates or currency.
      const stableAccountDayKey = point.metricId === 'northflank.daily_cost'
      const sourceKey = stableInvoiceKey ? [point.metricId,point.resourceId] : upcloudUsage || stableAccountDayKey
        ? [point.metricId,point.resourceId,start,end]
        : [point.metricId,point.resourceId,billingCurrency,atlasIssued ? start?.slice(0,7) : start,atlasIssued || atlasPending ? null : end]
      out.push({
        connectionId,sourceRecordKey:JSON.stringify(sourceKey),
        sourceRevision,
        mappingVersion:providerId + (providerId === 'upstash' || providerId === 'openrouter' || atlasIssued || atlasPending ||
          elasticPayment || stableInvoiceKey || upcloudUsage || stableAccountDayKey ? '/2' : '/1'),
        focusInputVersion,
        sourceType:actual ? focusInputVersion ? 'native_focus' : 'provider_api' :
          point.quality === 'estimated' ? 'estimate' : 'manual',
        sourceRef:providerId === 'anthropic' && evidence?.reportSource ? anthropicReportRefs[evidence.reportSource] :
          costMetricRefs[point.metricId] ?? sourceRef,
        billingAccountKey:account ? await accounts.get(account)! : null,billingCurrency,
        billingPeriodStart,billingPeriodEnd,chargePeriodStart:grain === 'daily' || upcloudUsage ? start : null,
        chargePeriodEnd:grain === 'daily' || (upcloudUsage && !upcloudEstimate) ? end : null,
        billedCost,effectiveCost:invoiceDocument ? null : amount(evidence?.effectiveCost),
        listCost:invoiceDocument ? null : amount(evidence?.listCost),contractedCost:invoiceDocument ? null : amount(evidence?.contractedCost),
        reportedCost:actual && billedCost === null ? reported : null,
        estimatedCost:point.quality === 'estimated' ? reported : null,
        manualCost:point.quality === 'manual' ? reported : null,
        serviceName:evidence?.serviceName ?? (providerId === 'upstash' ? 'Redis' : providerId === 'openrouter' ? 'Inference' : null),
        resourceId,metricId:point.metricId,grain,scope:invoiceDocument ? 'resource' : point.coverage,completeness:point.completeness,observedAt
      })
    } catch (cause) {
      if (!(cause instanceof ProviderError)) throw cause
    }
  }
  return out
}
