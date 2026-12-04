import { combineDecimals, decimal, object, previousUtcDay, ProviderError, type CostEvidence } from '../../plugin-sdk/src/index.ts'
import type { Adapter, RawMetric, ReadContext } from '../src/collectors.ts'
import { dimensionId, nonnegative } from '../src/usage-quantities.ts'

const billingPath = '/organizations/{organization}/settings/billing'
const usageWindow = {auth:'github',window:'previous_utc_day_parts',history:'day',allowEmpty:true} as const
const money = {currency:'USD'} as const
const kinds = ['gross','discount','net'] as const

export const githubPersonalSummaryUrl = 'https://docs.github.com/en/rest/billing/usage#get-billing-usage-summary-for-a-user'
export const githubOrganizationSummaryUrl = 'https://docs.github.com/en/rest/billing/usage#get-billing-usage-summary-for-an-organization'
export const githubOrganizationSummarySource = 'usage_summary'
export const githubPersonalCreditUrl = 'https://docs.github.com/en/rest/billing/usage#get-billing-ai-credit-usage-report-for-a-user'
export const githubPersonalSummarySource = 'personal_usage_summary'
export const githubPersonalCreditsSource = 'personal_ai_credit_usage'
export const githubLoginPattern = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/
export const githubAccountIdPattern = /^[1-9]\d{0,19}$/

export function isGitHubOrganizationId(value: unknown): value is string {
  return typeof value === 'string' && /^[1-9]\d{0,15}$/.test(value) && Number.isSafeInteger(Number(value))
}

export const githubAiMetricIds = [
  'daily_ai_credit_cost','daily_ai_gross_amount','daily_ai_discount_amount',
  'daily_ai_gross_credits','daily_ai_discount_credits','daily_ai_net_credits'
] as const
export const githubSummaryMetricIds = [
  'daily_metered_cost','daily_net_cost','daily_gross_amount','daily_discount_amount',
  'daily_gross_quantity','daily_discount_quantity','daily_net_quantity'
] as const
export const githubBudgetMetricIds = ['hard_budget','soft_budget'] as const

function usageRows(report: Record<string,unknown>, ctx: ReadContext, personalLogin?: string) {
  const window = previousUtcDay(ctx.asOf)
  const day = new Date(window.periodStart)
  const period = object(report.timePeriod)
  const accountMatches = personalLogin === undefined
    ? typeof report.organization === 'string' && 'organization/' + report.organization.toLowerCase() === ctx.resourceId
    : typeof report.user === 'string' && report.user.toLowerCase() === personalLogin && report.organization === undefined
  if (!accountMatches ||
      decimal(period.year,true) !== String(day.getUTCFullYear()) || decimal(period.month,true) !== String(day.getUTCMonth() + 1) ||
      decimal(period.day,true) !== String(day.getUTCDate()) || !Array.isArray(report.usageItems) ||
      (report.currency != null && report.currency !== 'USD')) throw new ProviderError('invalid_response')
  const rows = report.usageItems.map(object)
  if (rows.some(row => row.currency != null && row.currency !== 'USD')) throw new ProviderError('invalid_response')
  return {rows,window}
}

function aiUsage(report: Record<string,unknown>, ctx: ReadContext, personalLogin?: string): RawMetric[] {
  const {rows,window} = usageRows(report,ctx,personalLogin)
  if (!rows.length) return []
  const creditUnit = personalLogin === undefined ? 'credits' : 'ai-credits'
  if (rows.some(row => row.unitType !== creditUnit)) throw new ProviderError('invalid_response')
  const fields = ['netAmount','grossAmount','discountAmount','grossQuantity','discountQuantity','netQuantity'] as const
  return fields.flatMap((field,index): RawMetric[] => {
    const isMoney = field.endsWith('Amount')
    const values = rows.map(row => row[field] == null ? undefined : isMoney ? decimal(row[field]) : nonnegative(row[field]))
    if (values.some(value => value === undefined)) {
      if (field === 'netAmount') throw new ProviderError('invalid_response')
      return []
    }
    const sum = values.reduce<string>((total,value) => combineDecimals(total,value!,'add'),'0')
    return [[githubAiMetricIds[index]!,sum,isMoney ? {...window,...money} : window]]
  })
}

function optionalRate(value: unknown) {
  if (value == null) return undefined
  try { return nonnegative(value) }
  catch { return undefined }
}

function usageSummary(report: Record<string,unknown>, ctx: ReadContext & {summaryResourceId?:string}, personalLogin?: string): RawMetric[] {
  const {rows,window} = usageRows(report,ctx,personalLogin)
  const account = ctx.summaryResourceId ?? ctx.resourceId
  const metrics: RawMetric[] = []
  const seen = new Set<string>()
  let total = '0'
  let completeNet = rows.length > 0
  for (const row of rows) {
    const resourceId = dimensionId(account,row.product,row.sku,row.unitType)
    const identity = resourceId.toLowerCase()
    if (seen.has(identity)) throw new ProviderError('invalid_response')
    seen.add(identity)
    const details = {...window,resourceId,coverage:'resource' as const}
    const githubSku: NonNullable<CostEvidence['githubSku']> = {}
    for (const kind of kinds) {
      const amount = row[kind + 'Amount']
      const quantity = row[kind + 'Quantity']
      if (amount != null) {
        const value = decimal(amount)
        if (kind === 'net') {
          const rate = optionalRate(row.pricePerUnit)
          if (rate !== undefined) githubSku.rate = rate
          metrics.push(['daily_net_cost',value,{...details,...money,costEvidence:{githubSku}}])
          total = combineDecimals(total,value,'add')
        } else {
          githubSku[kind] = value
          metrics.push(['daily_' + kind + '_amount',value,{...details,...money}])
        }
      } else if (kind === 'net') completeNet = false
      if (quantity != null) {
        const value = nonnegative(quantity)
        if (kind === 'gross') githubSku.quantity = value
        metrics.push(['daily_' + kind + '_quantity',value,details])
      }
    }
  }
  if (completeNet) metrics.push(['daily_metered_cost',total,{...window,...money,resourceId:account,coverage:'account'}])
  return metrics
}

export const githubBudgetPageSize = 100
export const githubMaxBudgetPages = 4
export const githubMaxSnapshotRequests = 2 + githubMaxBudgetPages

export function githubBudgetPage(value: unknown) {
  const page = object(value)
  if (!Array.isArray(page.budgets) || page.budgets.length > githubBudgetPageSize || typeof page.has_next_page !== 'boolean') {
    throw new ProviderError('invalid_response')
  }
  const total = Number(decimal(page.total_count,true))
  if (!Number.isSafeInteger(total) || total < page.budgets.length) throw new ProviderError('invalid_response')
  return {budgets:page.budgets,total,hasNext:page.has_next_page}
}

const meteredBudgetSkus = new Set([
  'coding_agent_ai_credit','code_review_premium_request','copilot_ai_credit','code_security_ai_unit',
  'deep_security_research_ai_unit','secret_protection_ai_unit','code_quality_ai_credit','models_inference','spark_ai_credits',
  'sandbox','sandbox_linux','sandbox_memory','sandbox_snapshot'
])
const budgetTypes = new Set(['ProductPricing','SkuPricing','BundlePricing'])

function meteredBudgetSku(value: unknown) {
  if (typeof value !== 'string') return false
  const sku = value.toLowerCase()
  return /^(actions|packages|codespaces|git_lfs|ai_credits|premium_requests)(_|$)/.test(sku) || meteredBudgetSkus.has(sku)
}

function budgets(report: Record<string,unknown>,ctx: ReadContext): RawMetric[] {
  if (!Array.isArray(report.budgets)) throw new ProviderError('invalid_response')
  const seen = new Set<string>()
  return report.budgets.flatMap((entry): RawMetric[] => {
    const budget = object(entry)
    const resourceId = dimensionId(ctx.resourceId,'budget',budget.id)
    if (seen.has(resourceId) || !Array.isArray(budget.budget_product_skus) || typeof budget.prevent_further_usage !== 'boolean') {
      throw new ProviderError('invalid_response')
    }
    seen.add(resourceId)
    // GitHub uses the same field for whole USD budgets and seat-count budgets.
    const skus = budget.budget_product_skus
    if (!skus.length || !skus.every(meteredBudgetSku)) return []
    if (budget.budget_type != null && (typeof budget.budget_type !== 'string' || !budgetTypes.has(budget.budget_type))) return []
    if (budget.budget_amount == null) return []
    const amount = decimal(budget.budget_amount,true)
    if (amount.startsWith('-')) throw new ProviderError('invalid_response')
    return [[budget.prevent_further_usage ? 'hard_budget' : 'soft_budget',amount,{resourceId,coverage:'resource',...money}]]
  })
}

export const githubAiUsageAdapter: Adapter = {...usageWindow,path:billingPath + '/ai_credit/usage',decode:aiUsage}
export const githubUsageSummaryAdapter: Adapter = {...usageWindow,path:billingPath + '/usage/summary',decode:usageSummary}
export const githubBudgetsAdapter: Adapter = {path:billingPath + '/budgets?per_page=' + githubBudgetPageSize,
  auth:'github',pageParameter:'page',decode:budgets}

export function githubPersonalReports(login: string) {
  const path = '/users/' + encodeURIComponent(login) + '/settings/billing'
  return [
    {id:githubPersonalCreditsSource,metricIds:githubAiMetricIds,
      adapter:{...usageWindow,path:path + '/ai_credit/usage',decode:(payload,ctx) => aiUsage(payload,ctx,login)}},
    {id:githubPersonalSummarySource,metricIds:githubSummaryMetricIds,
      adapter:{...usageWindow,path:path + '/usage/summary',decode:(payload,ctx) => usageSummary(payload,ctx,login)}}
  ] satisfies {id:string;metricIds:readonly string[];adapter:Adapter}[]
}
