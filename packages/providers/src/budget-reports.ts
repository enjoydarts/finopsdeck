import { decimal, instant, object, previousUtcDay, ProviderError } from '../../plugin-sdk/src/index.ts'
import { addValue, dimensionId, nonnegative } from './usage-quantities.ts'
import type { RawMetric, ReadContext } from './collectors.ts'

export function openaiSpendAlerts(row: Record<string,unknown>): RawMetric[] {
  if (row.object !== 'list' || row.has_more !== false || !Array.isArray(row.data)) throw new ProviderError('invalid_response')
  const seen = new Set<string>()
  return row.data.map((entry): RawMetric => {
    const alert = object(entry)
    const resourceId = dimensionId('alert',alert.id)
    if (seen.has(resourceId) || alert.object !== 'organization.spend_alert' || alert.interval !== 'month' || alert.currency !== 'USD') {
      throw new ProviderError('invalid_response')
    }
    seen.add(resourceId)
    return ['monthly_spend_alert',decimal(decimal(alert.threshold_amount,true) + 'e-2'),{resourceId,coverage:'resource',currency:'USD'}]
  })
}

export function githubBudgets(row: Record<string,unknown>,ctx: ReadContext): RawMetric[] {
  if (!Array.isArray(row.budgets) || row.has_next_page !== false || decimal(row.total_count,true) !== String(row.budgets.length)) {
    throw new ProviderError('invalid_response')
  }
  const seen = new Set<string>()
  return row.budgets.flatMap((entry): RawMetric[] => {
    const budget = object(entry)
    const resourceId = dimensionId(ctx.resourceId,'budget',budget.id)
    if (seen.has(resourceId) || !Array.isArray(budget.budget_product_skus) || typeof budget.prevent_further_usage !== 'boolean') throw new ProviderError('invalid_response')
    seen.add(resourceId)
    // A license budget uses a seat count in exactly the same API field as a dollar budget.
    const skus = budget.budget_product_skus
    if (!skus.length || !skus.every(s => typeof s === 'string' && /^(actions|packages|codespaces|git_lfs|ai_credits|premium_requests)(_|$)/i.test(s))) return []
    return [[budget.prevent_further_usage ? 'hard_budget' : 'soft_budget',decimal(budget.budget_amount,true),{resourceId,coverage:'resource',currency:'USD'}]]
  })
}

export function digitaloceanPrepayment(row: Record<string,unknown>): RawMetric[] {
  const status = object(row.status)
  if (status.eligible === false) return []
  const metrics: RawMetric[] = []
  if (status.balance != null) metrics.push(['prepaid_balance',status.balance,{currency:'USD'}])
  if (row.config == null) return metrics
  const config = object(row.config)
  const details = {currency:'USD',providerUpdatedAt:config.updated_at == null ? undefined : instant(config.updated_at)}
  if (config.spend_limit != null) metrics.push(['prepaid_spend_limit',nonnegative(config.spend_limit),details])
  if (config.is_auto_prepay_enabled === true) {
    if (config.prepay_threshold != null) metrics.push(['top_up_threshold',nonnegative(config.prepay_threshold),details])
    if (config.prepay_amount != null) metrics.push(['top_up_amount',nonnegative(config.prepay_amount),details])
  }
  return metrics
}

export function digitaloceanLedger(row: Record<string,unknown>,ctx: ReadContext): RawMetric[] {
  if (!Array.isArray(row.billing_history) || decimal(object(row.meta).total,true) !== String(row.billing_history.length)) {
    throw new ProviderError('invalid_response')
  }
  const totals = new Map<string,string>()
  const period = previousUtcDay(ctx.asOf)
  const types = new Set(['ACHFailure','Adjustment','AttemptFailed','Chargeback','Credit','CreditExpiration','Invoice','Payment','Refund','Reversal'])
  for (const raw of row.billing_history) {
    const event = object(raw)
    const date = instant(event.date)
    if (date < period.periodStart || date >= period.periodEnd) continue
    if (typeof event.type !== 'string' || !types.has(event.type)) throw new ProviderError('invalid_response')
    addValue(totals,dimensionId('ledger',event.type),event.amount)
  }
  return [...totals].map(([resourceId,total]) => ['daily_ledger_amount',total,{...period,currency:'USD',coverage:'resource',resourceId}])
}
