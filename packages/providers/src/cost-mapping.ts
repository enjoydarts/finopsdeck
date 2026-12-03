import {vercelTeamIdPattern} from '../vercel/billing.ts'
import {currency, decimal, instant, pacificDay, ProviderError, utcCalendarMonth, type CostRecord, type ProviderObservation, type WithdrawnCost} from '../../plugin-sdk/src/index.ts'
import {tavilyLatestDate} from '../tavily/adapter.ts'
import {moonshotOrgId,moonshotReportingDay} from '../../plugin-sdk/src/ai-account-reads.ts'
import {githubAccountIdPattern,githubOrganizationSummaryUrl,githubPersonalSummaryUrl,isGitHubOrganizationId} from '../github/billing.ts'
import {isQstashResourceId,qstashStatsDocs} from './upstash-qstash.ts'

export const anthropicAnalyticsCostRef = 'https://platform.claude.com/docs/en/api/beta/organization/analytics/cost/list'
export const ociCostAnalysisRef = 'https://docs.oracle.com/en-us/iaas/Content/Billing/Concepts/costanalysisoverview.htm'
export const openaiOrganizationCostRef = 'https://developers.openai.com/api/reference/resources/admin/subresources/organization/subresources/usage/methods/costs'

const sourceRefs: Readonly<Record<string,string>> = {
  aimlapi:'https://docs.aimlapi.com/api-references/service-endpoints/account-balance#get-account-transactions',
  aiven:'https://api.aiven.io/doc/#operation/OrganizationBillingInvoiceList',
  aircloud:'https://docs.aircloud.dev/account/billing',
  anthropic:anthropicAnalyticsCostRef,
  apify:'https://docs.apify.com/api/v2/users-me-usage-monthly-get',
  atlas_cloud:'https://www.atlascloud.ai/docs/public-api/model-costs',
  betterstack:'https://betterstack.com/docs/uptime/api/usage/overview/',
  brightdata:'https://docs.brightdata.com/api-reference/account-management-api/Export_cost_breakdown',
  bunny:'https://core-api-public-docs.b-cdn.net/docs/v3/public.json',
  cloudflare:'https://developers.cloudflare.com/api/resources/billing/subresources/usage/methods/get_account_usage_v1/',
  datadog:'https://docs.datadoghq.com/api/latest/usage-metering/get-historical-cost-across-your-account/',
  digitalocean:'https://docs.digitalocean.com/reference/api/reference/billing/#balance_get',
  dnsimple:'https://developer.dnsimple.com/v2/billing-charges/',
  elevenlabs:'https://elevenlabs.io/docs/api-reference/analytics/workspace/cost-usage',
  elastic_cloud:'https://www.elastic.co/docs/api/cloud-billing/operation/operation-gethistoryv1',
  fal:'https://fal.ai/docs/platform-apis/v1/account/focus',
  fastly:'https://www.fastly.com/documentation/reference/api/account/invoices/',
  grafana:'https://grafana.com/docs/grafana/latest/developer-resources/api-reference/cloud-api/#billed-usage',
  github:githubOrganizationSummaryUrl,
  hanzo:'https://github.com/hanzoai/cloud/blob/4eb4b8ecb8238943335fa3ffe22179f9c8142f1b/apps/billing/usage_coresident.go',
  heroku:'https://devcenter.heroku.com/articles/platform-api-reference#invoice-list',
  ionos_cloud:'https://api.ionos.com/docs/billing/v3/#operation/invoicesFindByPeriod',
  leaseweb:'https://developer.leaseweb.com/docs/#tag/invoices',
  linode:'https://techdocs.akamai.com/linode-api/reference/get-invoices',
  matmul_cloud:'https://matmul.cloud/docs/api#billing',
  mongodb_atlas:'https://www.mongodb.com/docs/api/doc/atlas-admin-api-v2/operation/operation-listorginvoices',
  moonshot:'https://platform.kimi.ai/docs/admin-api/billing-daily-bills',
  nanogpt:'https://docs.nano-gpt.com/api-reference/endpoint/usage',
  northflank:'https://northflank.com/docs/v1/api/billing-api',
  novita:'https://docs.novita.ai/api-reference/basic-query-monthly-bill',
  oci:ociCostAnalysisRef,
  openai:openaiOrganizationCostRef,
  openrouter:'https://openrouter.ai/docs/api/api-reference/analytics/get-user-activity-grouped-by-endpoint',
  plivo:'https://www.plivo.com/docs/account/api/usage-summary',
  posthog:'https://posthog.com/docs/api/organizations',
  qdrant:'https://github.com/qdrant/qdrant-cloud-public-api/blob/main/proto/qdrant/cloud/metering/v1/metering.proto',
  railway:'https://docs.railway.com/cli/usage',
  runpod:'https://docs.runpod.io/api-reference-v2/billing/get-aggregated-billing-history',
  scaleway:'https://www.scaleway.com/en/developers/api/billing/consumption#get-monthly-consumption',
  tavily:'https://docs.tavily.com/documentation/enterprise/org-usage',
  turso:'https://docs.turso.tech/api-reference/organizations/invoices',
  twilio:'https://www.twilio.com/docs/usage/api/usage-record',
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

const falReportRefs = {
  'fal-account-focus':sourceRefs.fal!,
  'fal-organization-focus':'https://fal.ai/docs/platform-apis/v1/organization/focus'
} as const
export const falInvoiceCharge = 'fal.focus_invoice_billed_cost'
export const twilioAccountCharge = 'twilio.daily_account_usage_cost'
export const plivoAccountCharge = 'plivo.daily_reported_spend'
export const hanzoOrganizationCharge = 'hanzo.daily_reported_spend'
export const nanogptKeyCharge = 'nanogpt.daily_key_net_cost'
export const elevenlabsWorkspaceCharge = 'elevenlabs.daily_workspace_base_usage_cost'
export const moonshotDailyCharge = 'moonshot.daily_billed_fee'
export const aimlapiWalletCharge = 'aimlapi.daily_reported_model_cost'
export const tavilyOrganizationCharge = 'tavily.daily_org_paygo_cost'

const costMetricRefs: Readonly<Record<string,string>> = {
  'upstash.qstash_daily_cost':qstashStatsDocs,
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
  'scaleway.invoice_taxed_total',
  'betterstack.previous_day_product_cost','mistral.current_spend_against_limit',
  'railway.current_period_resource_cost','railway.agent_spend','railway.daily_agent_spend',
  'brightdata.daily_product_cost','matmul_cloud.spent_last_24h',
  'fal.daily_billed_usage_cost','fal.daily_billed_usage_subtotal','fal.daily_billed_usage_discount',
  'fal.daily_estimated_usage_cost','fal.daily_estimated_usage_subtotal','fal.daily_estimated_usage_discount',
  'twilio.daily_reported_usage_cost','turso.outstanding_invoice_amount',
  'plivo.closed_month_reported_spend','plivo.month_to_date_reported_spend','plivo.daily_subaccount_spend',
  'plivo.daily_product_spend','plivo.daily_product_surcharge','plivo.reported_other_charge_amount','telnyx.daily_product_cost',
  'moonshot.daily_product_fee','moonshot.daily_product_recharge_deduction','moonshot.daily_product_voucher_deduction'
] as const

const invoiceResourcePatterns = new Map<string,RegExp>([
  ['fastly.invoiced_amount',/^invoice\/\d{1,60}$/],['linode.invoice_total',/^invoice\/\d{1,60}$/],
  ['vultr.invoice_total',/^invoice\/\d{1,60}$/],['leaseweb.invoice_total',/^invoice\/[^/\s]+$/],
  ['ionos_cloud.invoice_total',/^invoice\/\d{1,60}\/[^/\s]+$/],['dnsimple.invoice_issued_amount',/^invoice\/\d{1,60}\/[^/\s]+$/],
  ['heroku.invoice_total',/^invoice\/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/],
  ['novita.invoice_gross',/^invoice\/(?:[A-Za-z0-9.!~*'()_-]|%[0-9A-F]{2}){1,128}$/],
  ['turso.issued_invoice_amount',/^organization\/[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}\/invoice\/(?:[a-zA-Z0-9.!~*'()_-]|%[0-9A-F]{2}){1,180}$/]
])
export const invoiceDocumentMetrics: ReadonlySet<string> = new Set([...invoiceResourcePatterns.keys(),falInvoiceCharge])

const reportedOnlyProviders = new Set(['aimlapi','aircloud','apify','atlas_cloud','betterstack','bunny','digitalocean','dnsimple','elevenlabs','github','grafana','hanzo',
  'heroku','ionos_cloud','matmul_cloud','moonshot','nanogpt','northflank','openrouter','plivo','qdrant','railway','runpod','scaleway','tavily','turso','twilio','upcloud','venice'])
export const accountUsageDays: ReadonlySet<string> = new Set(['aircloud.daily_cost','apify.daily_usage_cost','atlas_cloud.daily_model_cost',
  'brightdata.daily_cost','northflank.daily_cost','runpod.daily_cost','venice.daily_usd_cost',plivoAccountCharge])
export const datedCostMetrics: ReadonlySet<string> = new Set(['betterstack.previous_day_account_cost','matmul_cloud.daily_posted_usage_cost',tavilyOrganizationCharge])
export const calendarMonthSnapshotMetrics: ReadonlySet<string> = new Set([
  'qdrant.monthly_metered_cost','scaleway.current_month_consumption'
])

const recordedGrains = new Map<string,CostRecord['grain']>([
  ['aircloud.daily_cost','daily'],['apify.daily_usage_cost','daily'],
  ['atlas_cloud.daily_model_cost','daily'],['betterstack.previous_day_account_cost','daily'],['brightdata.daily_cost','daily'],
  ['bunny.monthly_reported_charges','month_to_date'],[elevenlabsWorkspaceCharge,'daily'],
  ['aiven.invoice_total','billing_cycle'], ['aiven.marketplace_cost','billing_cycle'],
  ['datadog.historical_cost','billing_cycle'], ['datadog.estimated_cost','month_to_date'],
  ['digitalocean.month_to_date_usage','month_to_date'], ['digitalocean.invoice_total','billing_cycle'],
  ['dnsimple.invoice_issued_amount','billing_cycle'],
  ['elastic_cloud.paid_invoice_total','billing_cycle'],
  ['fastly.invoiced_amount','billing_cycle'],['heroku.invoice_total','billing_cycle'],
  ['grafana.previous_month_logs_charge','billing_cycle'], ['grafana.previous_month_metrics_charge','billing_cycle'],
  ['grafana.previous_month_product_charge','billing_cycle'],
  ['github.daily_metered_cost','daily'],[hanzoOrganizationCharge,'daily'],[nanogptKeyCharge,'daily'],
  ['ionos_cloud.invoice_total','billing_cycle'],
  ['leaseweb.invoice_total','billing_cycle'],['linode.invoice_total','billing_cycle'],
  ['matmul_cloud.daily_posted_usage_cost','daily'],['mongodb_atlas.issued_charges','billing_cycle'], ['mongodb_atlas.pending_charges','billing_cycle'],
  [moonshotDailyCharge,'daily'],[aimlapiWalletCharge,'daily'],[tavilyOrganizationCharge,'daily'],
  ['northflank.daily_cost','daily'],['railway.current_period_resource_cost','billing_cycle'],['runpod.daily_cost','daily'],
  ['novita.invoice_gross','billing_cycle'],['turso.issued_invoice_amount','billing_cycle'],[twilioAccountCharge,'daily'],[plivoAccountCharge,'daily'],
  ['upcloud.monthly_usage_cost','billing_cycle'],
  ['upcloud.current_month_usage_cost','month_to_date'],
  ['venice.daily_usd_cost','daily'],['vultr.invoice_total','billing_cycle'],
  ['anthropic.daily_cost','daily'], ['oci.daily_cost','daily'], ['openai.daily_cost','daily'], ['openrouter.daily_inference_cost','daily'],
  ['posthog.invoice_total','billing_cycle'], ['posthog.current_period_spend','billing_cycle'], ['posthog.daily_spend','daily'],
  ['qdrant.monthly_metered_cost','month_to_date'],
  ['scaleway.current_month_consumption','month_to_date'], ['scaleway.invoice_taxed_total','billing_cycle'],
  ['upstash.previous_day_cost','daily'], ['upstash.monthly_cost','month_to_date'], ['upstash.qstash_daily_cost','daily'],
  ['vercel.daily_billed_cost','daily']
])

function grainOf(providerId: string, key: string): CostRecord['grain'] | undefined {
  if (providerId === 'cloudflare' && key.endsWith('_billed_usage_cost')) {
    return key.startsWith('daily_') ? 'daily' : 'billing_cycle'
  }
  return recordedGrains.get(providerId + '.' + key)
}

export async function accountKey(providerId: string, accountId: string) {
  const input = new TextEncoder().encode(providerId + ':' + accountId)
  const hash = await crypto.subtle.digest('SHA-256',input)
  return Array.from(new Uint8Array(hash), part => part.toString(16).padStart(2,'0')).join('')
}

export async function falInvoiceAccountKeys(points: readonly ProviderObservation[]) {
  const accounts = new Set(points.flatMap(point => {
    const id = point.costEvidence?.billingAccountId
    return (point.metricId === falInvoiceCharge || point.metricId === 'fal.focus_invoice_unidentified_cost') && id ? [id] : []
  }))
  return Promise.all([...accounts].map(id => accountKey('fal',id)))
}

function novitaInvoiceKey(metricId: string, resourceId: string, billingAccountKey: string) {
  if (metricId !== 'novita.invoice_gross' || !invoiceResourcePatterns.get(metricId)!.test(resourceId)) return null
  return JSON.stringify([metricId,resourceId,billingAccountKey])
}

export async function mapNovitaWithdrawals(connectionId: string,costs: readonly WithdrawnCost[]) {
  const records: CostRecord[] = []
  const accounts = new Map<string,Promise<string>>()
  for (const {metricId,resourceId,billingAccountId,observedAt} of costs) {
    if (!billingAccountId || billingAccountId.length > 128) continue
    if (!accounts.has(billingAccountId)) accounts.set(billingAccountId,accountKey('novita',billingAccountId))
    const billingAccountKey = await accounts.get(billingAccountId)!
    const sourceRecordKey = novitaInvoiceKey(metricId,resourceId,billingAccountKey)
    if (!sourceRecordKey) continue
    records.push({connectionId, sourceRecordKey, sourceRevision:null,mappingVersion:'novita/cancelled_invoice',
      focusInputVersion:null,sourceType:'provider_api',sourceRef:sourceRefs.novita!,billingAccountKey,billingCurrency:'USD',
      billingPeriodStart:null,billingPeriodEnd:null,chargePeriodStart:null,chargePeriodEnd:null,billedCost:null,
      effectiveCost:null,listCost:null,contractedCost:null,reportedCost:null,estimatedCost:null,manualCost:null,serviceName:null,
      resourceId,metricId,grain:'billing_cycle',scope:'resource',completeness:'complete',observedAt:instant(observedAt)})
  }
  return records
}

export async function mapCostRecords(providerId: string, connectionId: string, points: readonly ProviderObservation[]) {
  const out: CostRecord[] = []
  const sourceRef = sourceRefs[providerId]
  if (!sourceRef) return out
  const accounts = new Map<string,Promise<string>>()
  for (const point of points) {
    if (point.source !== 'api' || point.kind !== 'cost' || point.unit !== 'money' || !point.currency ||
        !point.metricId.startsWith(providerId + '.')) continue
    if (providerId === 'fal') {
      const record = await mapFalInvoiceCharge(connectionId,point,accounts)
      if (record) out.push(record)
      continue
    }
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
      const reported = decimal(point.value)
      const datedAccount = datedCostMetrics.has(point.metricId)
      const tavilyDay=point.metricId===tavilyOrganizationCharge
      const moonshotDay = point.metricId === moonshotDailyCharge
      const aimlapiDay = point.metricId === aimlapiWalletCharge
      const vercelDay = point.metricId === 'vercel.daily_billed_cost'
      const railwayCycle = point.metricId === 'railway.current_period_resource_cost'
      const reportedDate = datedAccount || moonshotDay || aimlapiDay || vercelDay ? point.reportedDate : undefined
      const vercelTeam = vercelDay && point.resourceId.startsWith('team/')
      if (vercelDay) {
        const payer = evidence?.billingAccountId
        if (!reportedDate || !payer || (vercelTeam && !vercelTeamIdPattern.test(payer)) ||
            point.resourceId !== (vercelTeam ? 'team/' : 'organization/') + payer ||
            point.coverage !== 'account' || point.quality !== 'actual' || point.completeness !== 'complete' ||
            billingCurrency !== 'USD' || evidence.focusInputVersion !== '1.3' || evidence.billedCost === undefined ||
            decimal(evidence.billedCost) !== reported) continue
        const period = pacificDay(reportedDate)
        if (point.periodStart !== period.periodStart || point.periodEnd !== period.periodEnd || period.periodEnd > observedAt) continue
      }
      if (moonshotDay) {
        const [region,id,...extra] = (evidence?.billingAccountId ?? '').split('/')
        if (!id || !moonshotOrgId.test(id) || extra.length || (region==='global'?billingCurrency!=='USD':region!=='china'||billingCurrency!=='CNY') ||
          !reportedDate || point.resourceId!=='account' || point.coverage!=='account' || point.completeness!=='complete' ||
          point.quality!=='actual' || reported.startsWith('-')) continue
        const native = moonshotReportingDay(reportedDate)
        if (point.periodStart !== native.periodStart || point.periodEnd !== native.periodEnd || observedAt < native.readyAt) continue
      }
      if (datedAccount && (start || end || billingCurrency !== 'USD' ||
          (tavilyDay ? !/^organization\/[a-f0-9]{64}$/.test(point.resourceId) : point.resourceId !== 'account') || point.coverage !== 'account' ||
          point.completeness !== 'complete' || point.quality !== 'actual' || !reportedDate || reportedDate >= observedAt.slice(0,10) ||
          instant(reportedDate + 'T00:00:00Z',true).slice(0,10) !== reportedDate)) continue
      if (datedAccount && providerId === 'matmul_cloud' && reported.startsWith('-')) continue
      if (tavilyDay && (evidence?.reportSource!=='tavily-organization-usage'||!reportedDate||
          reportedDate>tavilyLatestDate(Date.parse(observedAt))||reported.startsWith('-'))) continue
      if (railwayCycle && (billingCurrency !== 'USD' || point.coverage !== 'account' || point.completeness !== 'complete' ||
          point.quality !== 'actual' || !evidence?.billingAccountId || point.resourceId !== 'workspace/' + evidence.billingAccountId ||
          !/^workspace\/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(point.resourceId) || !start || !end ||
          start > observedAt || end <= observedAt || reported.startsWith('-'))) continue
      const novitaInvoice = point.metricId === 'novita.invoice_gross'
      const herokuInvoice = point.metricId === 'heroku.invoice_total'
      const atlasDay = point.metricId === 'atlas_cloud.daily_model_cost'
      const brightDay = point.metricId === 'brightdata.daily_cost'
      const aircloudDay = point.metricId === 'aircloud.daily_cost'
      const twilioDay = point.metricId === twilioAccountCharge
      const plivoDay = point.metricId === plivoAccountCharge
      const bunnyMonth = point.metricId === 'bunny.monthly_reported_charges'
      const elevenlabsDay = point.metricId === elevenlabsWorkspaceCharge
      if (bunnyMonth && (point.quality !== 'actual' || point.coverage !== 'account' || point.resourceId !== 'account' ||
          billingCurrency !== 'USD' || start || end || point.reportedDate)) continue
      if (elevenlabsDay && (point.quality !== 'actual' || point.coverage !== 'account' || point.completeness !== 'unknown' ||
          !/^workspace\/[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(point.resourceId) || !start || !end ||
          !start.endsWith('T00:00:00.000Z') || Date.parse(end) - Date.parse(start) !== 86_400_000 || end > observedAt)) continue
      if (twilioDay) {
        const owner = evidence?.billingAccountId
        const account = /^account\/(AC[a-f\d]{32})$/i.exec(point.resourceId)?.[1]
        if (!owner || !account || !/^AC[a-f\d]{32}$/i.test(owner) || point.quality !== 'actual' ||
            point.completeness !== 'complete' || (point.coverage === 'account') !== (owner.toLowerCase() === account.toLowerCase()) ||
            !start || !end || !start.endsWith('T00:00:00.000Z') || Date.parse(end) - Date.parse(start) !== 86_400_000 ||
            end > observedAt) continue
      }
      const nativeUtcDayBoundary = /^\d{4}-\d{2}-\d{2}T00:00:00(?:\.0{1,9})?Z$/
      const qstashDay = point.metricId === 'upstash.qstash_daily_cost'
      if (qstashDay && (
        point.coverage !== 'resource' || !isQstashResourceId(point.resourceId) || billingCurrency !== 'USD' ||
        point.quality !== 'actual' || point.completeness !== 'complete' || !start || !end ||
        !nativeUtcDayBoundary.test(start) || Date.parse(end)-Date.parse(start) !== 86_400_000 || end > observedAt
      )) continue
      if (plivoDay && (!evidence?.billingAccountId || !/^MA[A-Za-z0-9]{8,126}$/.test(evidence.billingAccountId) ||
          point.resourceId !== 'organization/'+evidence.billingAccountId || point.completeness!=='complete' ||
          !nativeUtcDayBoundary.test(point.periodStart??'') || !nativeUtcDayBoundary.test(point.periodEnd??''))) continue
      const hanzoDay = point.metricId === hanzoOrganizationCharge
      const nanogptDay = point.metricId === nanogptKeyCharge
      const scopedReportedDay = aimlapiDay || hanzoDay || nanogptDay
      if (scopedReportedDay && (point.quality !== 'actual' || point.completeness !== 'complete' || billingCurrency !== 'USD' ||
          !start || !end || !nativeUtcDayBoundary.test(point.periodStart??'') || !nativeUtcDayBoundary.test(point.periodEnd??'') ||
          Date.parse(end) - Date.parse(start) !== 86_400_000 || end > observedAt || reported.startsWith('-') ||
          (point.reportedDate !== undefined && point.reportedDate !== start.slice(0,10)))) continue
      if (aimlapiDay && (point.coverage !== 'account' || point.resourceId !== 'account' || reportedDate !== start?.slice(0,10) ||
          !/^[1-9]\d{0,38}$/.test(evidence?.billingAccountId ?? ''))) continue
      if (hanzoDay && (point.coverage !== 'account' || !evidence?.billingAccountId ||
          !/^[A-Za-z0-9][A-Za-z0-9._-]{0,126}$/.test(evidence.billingAccountId) ||
          point.resourceId !== 'organization/' + evidence.billingAccountId)) continue
      if (nanogptDay && (point.coverage !== 'resource' || !/^key\/[a-f0-9]{64}$/.test(evidence?.billingAccountId ?? '') ||
          !/^key\/[1-9]\d{0,31}$/.test(point.resourceId))) continue
      if (point.metricId === 'turso.issued_invoice_amount' && (point.quality !== 'actual' || point.coverage !== 'resource' ||
          point.completeness !== 'complete' || billingCurrency !== 'USD' || start || end || point.reportedDate)) continue
      if ((herokuInvoice || novitaInvoice) &&
          (billingCurrency !== 'USD' || point.quality !== 'actual' || point.coverage !== 'resource' ||
           point.completeness !== 'complete' || !start || !end || end > observedAt)) continue
      if (novitaInvoice && (!evidence?.billingAccountId ||
          (evidence.billedCost !== undefined && decimal(evidence.billedCost) !== reported) ||
          !/^\d{4}-(0[1-9]|1[0-2])-01$/.test(point.reportedDate ?? ''))) continue
      if ((atlasDay || brightDay || aircloudDay) && point.completeness !== 'complete') continue
      if (brightDay && (evidence?.billedCost === undefined || decimal(evidence.billedCost) !== reported)) continue
      if (aircloudDay && (!evidence?.billingAccountId || point.resourceId !== 'account/' + evidence.billingAccountId ||
          !/^account\/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(point.resourceId))) continue
      const isCalendarMonthSnapshot = calendarMonthSnapshotMetrics.has(point.metricId)
      const isAccountUsageDay = accountUsageDays.has(point.metricId)
      if (isAccountUsageDay && (point.coverage !== 'account' || (!aircloudDay && !plivoDay && point.resourceId !== 'account') || point.quality !== 'actual' ||
          !start || !end || !start.endsWith('T00:00:00.000Z') || Date.parse(end) - Date.parse(start) !== 86_400_000 ||
          end > observedAt || (!aircloudDay && !plivoDay && providerId !== 'northflank' && billingCurrency !== 'USD'))) continue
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
      const hasBillingPeriod = !datedAccount && !moonshotDay && !twilioDay && !bunnyMonth && !elevenlabsDay && !upcloudUsage && !isAccountUsageDay && !scopedReportedDay &&
        (!invoiceDocument || ['fastly','heroku','novita'].includes(providerId))
      const billingPeriodStart = !hasBillingPeriod ? null : (herokuInvoice || novitaInvoice || railwayCycle) ? start : evidence?.billingPeriodStart ? instant(evidence.billingPeriodStart) :
        grain !== 'daily' ? start : null
      const billingPeriodEnd = !hasBillingPeriod ? null : (herokuInvoice || novitaInvoice || railwayCycle) ? end : evidence?.billingPeriodEnd ? instant(evidence.billingPeriodEnd) :
        grain === 'daily' || point.metricId === 'mongodb_atlas.pending_charges' ? null : end
      const sourceRevision = !datedAccount && !railwayCycle && !['dnsimple','leaseweb','novita'].includes(providerId) &&
        !isAccountUsageDay && point.providerUpdatedAt ? instant(point.providerUpdatedAt) : null
      if ((grain !== 'billing_cycle' && !datedAccount && !bunnyMonth && (!start || !end)) || (start && end && start >= end) ||
          (billingPeriodStart && billingPeriodEnd && billingPeriodStart >= billingPeriodEnd)) continue
      if (point.metricId === 'digitalocean.month_to_date_usage') {
        if (!sourceRevision || point.coverage !== 'account') continue
        const period = utcCalendarMonth(sourceRevision)
        if (billingPeriodStart !== period.periodStart || billingPeriodEnd !== period.periodEnd) continue
      }
      const actual = point.quality === 'actual'
      const elasticPayment = point.metricId === 'elastic_cloud.paid_invoice_total'
      const reportedOnly = reportedOnlyProviders.has(providerId) || elasticPayment || qstashDay
      const amount = (value: string | undefined) => actual && !reportedOnly && value !== undefined ? decimal(value) : null
      const billedCost = amount(evidence?.billedCost)
      const billedAxisOnly = invoiceDocument || brightDay
      const focusInputVersion = reportedOnly || billedAxisOnly ? null : evidence?.focusInputVersion ?? null
      const accountIdentityMissing = datedAccount || bunnyMonth || elevenlabsDay || isAccountUsageDay && !atlasDay && !brightDay && !aircloudDay && !plivoDay
      const account = accountIdentityMissing ? undefined : vercelTeam ? point.resourceId : twilioDay
        ? evidence!.billingAccountId!.toLowerCase() : evidence?.billingAccountId
      const githubPersonal = point.metricId === 'github.daily_metered_cost' && point.resourceId.startsWith('user/')
      if (githubPersonal && (point.coverage !== 'account' || account !== point.resourceId || !githubAccountIdPattern.test(account.slice(5)))) continue
      const githubOrganization = point.metricId === 'github.daily_metered_cost' && point.resourceId.startsWith('organization-id/')
      if (githubOrganization && (!isGitHubOrganizationId(account) || point.resourceId !== 'organization-id/'+account ||
          point.coverage !== 'account' || point.quality !== 'actual' || point.completeness !== 'complete' || billingCurrency !== 'USD' ||
          !start?.endsWith('T00:00:00.000Z') || !end || Date.parse(end)-Date.parse(start) !== 86_400_000 || end > observedAt)) continue
      if (account && !accounts.has(account)) accounts.set(account,accountKey(providerId,account))
      const billingAccountKey = account ? await accounts.get(account)! : null
      const resourceId = point.coverage === 'resource' || invoiceDocument || elevenlabsDay ? point.resourceId : null
      const atlasIssued = point.metricId === 'mongodb_atlas.issued_charges'
      const atlasPending = point.metricId === 'mongodb_atlas.pending_charges'
      const stableInvoiceKey = invoiceDocument && ['dnsimple','fastly','heroku','ionos_cloud','leaseweb','novita','turso'].includes(providerId)
      // A corrected invoice keeps its source identity across changes in dates or currency.
      const stableAccountDayKey = point.metricId === 'northflank.daily_cost' || aircloudDay || twilioDay || plivoDay || scopedReportedDay
      const sourceKey = aimlapiDay || moonshotDay ? [point.metricId,billingAccountKey,reportedDate] :
        datedAccount ? [point.metricId,point.resourceId,reportedDate] : railwayCycle ? [point.metricId,point.resourceId,start] :
        stableInvoiceKey ? [point.metricId,point.resourceId] : upcloudUsage || stableAccountDayKey
        ? [point.metricId,point.resourceId,start,end]
        : [point.metricId,point.resourceId,billingCurrency,atlasIssued ? start?.slice(0,7) : start,atlasIssued || atlasPending ? null : end]
      out.push({
        connectionId,sourceRecordKey:novitaInvoice ? novitaInvoiceKey(point.metricId,point.resourceId,billingAccountKey!)! : JSON.stringify(sourceKey),
        sourceRevision,
        mappingVersion:providerId + (providerId === 'upstash' || providerId === 'openrouter' || atlasIssued || atlasPending ||
          elasticPayment || stableInvoiceKey || upcloudUsage || stableAccountDayKey || atlasDay || brightDay || vercelDay ? '/2' : '/1'),
        focusInputVersion,
        sourceType:actual ? focusInputVersion ? 'native_focus' : 'provider_api' :
          point.quality === 'estimated' ? 'estimate' : 'manual',
        sourceRef:providerId === 'anthropic' && (evidence?.reportSource === 'anthropic-console-cost-report' ||
          evidence?.reportSource === 'anthropic-enterprise-cost-report') ? anthropicReportRefs[evidence.reportSource] :
          githubPersonal ? githubPersonalSummaryUrl :
          moonshotDay && billingCurrency === 'CNY' ? 'https://platform.kimi.com/docs/admin-api/billing-daily-bills' :
            costMetricRefs[point.metricId] ?? sourceRef,
        billingAccountKey,billingCurrency,
        billingPeriodStart,billingPeriodEnd,chargePeriodStart:grain === 'daily' || upcloudUsage ? start : null,
        chargePeriodEnd:grain === 'daily' || (upcloudUsage && !upcloudEstimate) ? end : null,
        ...(reportedDate ? {reportedDate} : {}),
        billedCost,effectiveCost:billedAxisOnly ? null : amount(evidence?.effectiveCost),
        listCost:billedAxisOnly ? null : amount(evidence?.listCost),contractedCost:billedAxisOnly ? null : amount(evidence?.contractedCost),
        reportedCost:actual && billedCost === null ? reported : null,
        estimatedCost:point.quality === 'estimated' ? reported : null,
        manualCost:point.quality === 'manual' ? reported : null,
        serviceName:evidence?.serviceName ?? (providerId === 'upstash' ? qstashDay ? 'QStash' : 'Redis' :
          providerId === 'openrouter' ? 'Inference' : null),
        resourceId,metricId:point.metricId,grain,scope:invoiceDocument ? 'resource' : point.coverage,
        completeness:elevenlabsDay ? 'partial' : point.completeness,observedAt
      })
    } catch (cause) {
      if (!(cause instanceof ProviderError)) throw cause
    }
  }
  return out
}

async function mapFalInvoiceCharge(connectionId: string, point: ProviderObservation, accounts: Map<string,Promise<string>>):
Promise<CostRecord | undefined> {
  const evidence = point.costEvidence
  const accountId = evidence?.billingAccountId
  const source = evidence?.reportSource
  if (point.metricId !== falInvoiceCharge || point.quality !== 'actual' || point.coverage !== 'resource' ||
      point.completeness !== 'complete' || !accountId?.trim() || evidence?.billedCost === undefined || !point.periodStart || !point.periodEnd ||
      !evidence.billingPeriodStart || !evidence.billingPeriodEnd ||
      (source !== 'fal-account-focus' && source !== 'fal-organization-focus')) return
  try {
    const observedAt = instant(point.observedAt)
    const start = instant(point.periodStart)
    const end = instant(point.periodEnd)
    const chargeMonth = utcCalendarMonth(start)
    const parts = point.resourceId.split('/')
    if (parts.length !== 7 || parts[0] !== 'billing-account' || parts[1] !== encodeURIComponent(accountId) ||
        parts[2] !== 'invoice' || !parts[3] || parts[4] !== 'charge' ||
        parts[5] !== encodeURIComponent(start) || parts[6] !== encodeURIComponent(end) ||
        start >= end || end > chargeMonth.periodEnd || end > observedAt) return
    const billedCost = decimal(evidence.billedCost)
    if (billedCost !== decimal(point.value)) return
    const billingPeriodStart = instant(evidence.billingPeriodStart)
    const billingPeriodEnd = instant(evidence.billingPeriodEnd)
    if (billingPeriodStart >= billingPeriodEnd) return
    const billingCurrency = currency(point.currency)
    const amount = (value: string | undefined) => value === undefined ? null : decimal(value)
    if (!accounts.has(accountId)) accounts.set(accountId,accountKey('fal',accountId))
    const focusInputVersion = evidence.focusInputVersion ?? null
    return {
      connectionId,sourceRecordKey:JSON.stringify([falInvoiceCharge,point.resourceId,billingCurrency]),sourceRevision:null,
      mappingVersion:'fal/1',sourceType:focusInputVersion ? 'native_focus' : 'provider_api',sourceRef:falReportRefs[source],
      focusInputVersion,billingAccountKey:await accounts.get(accountId)!,billingCurrency,billingPeriodStart,billingPeriodEnd,
      chargePeriodStart:start,chargePeriodEnd:end,billedCost,effectiveCost:amount(evidence.effectiveCost),listCost:amount(evidence.listCost),
      contractedCost:amount(evidence.contractedCost),reportedCost:null,estimatedCost:null,manualCost:null,
      serviceName:evidence.serviceName ?? null,resourceId:point.resourceId,metricId:point.metricId,
      grain:'billing_cycle',scope:'resource',completeness:'complete',observedAt
    }
  } catch (cause) {
    if (!(cause instanceof ProviderError)) throw cause
  }
}
