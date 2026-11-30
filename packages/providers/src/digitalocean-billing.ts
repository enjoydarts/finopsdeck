import { decimal, instant, object, previousUtcDay, previousUtcMonth, ProviderError, utcCalendarMonth } from '../../plugin-sdk/src/index.ts'
import { addValue, dimensionId, nonnegative } from './usage-quantities.ts'
import type { Adapter, RawMetric, ReadContext, SupplementalAdapter } from './collectors.ts'

const origin = 'https://api.digitalocean.com'
const billingPath = '/v2/customers/my/'
const perPage = 200
const maxPages = 7
export const digitalOceanBillingRequestBudget = 2 + 2 * maxPages

export const digitalOceanBalanceAdapter: Adapter = {
  path:billingPath + 'balance',auth:'bearer',decode(row,ctx) {
    const generatedAt = row.generated_at == null ? undefined : instant(row.generated_at)
    const providerUpdatedAt = generatedAt && generatedAt <= ctx.asOf ? generatedAt : undefined
    const details = {currency:'USD',providerUpdatedAt}
    const metrics: RawMetric[] = []
    if (row.account_balance != null) metrics.push(['account_balance',row.account_balance,details])
    if (row.month_to_date_balance != null) metrics.push(['month_to_date_balance',row.month_to_date_balance,details])
    if (row.month_to_date_usage != null && providerUpdatedAt) {
      metrics.push(['month_to_date_usage',row.month_to_date_usage,{...details,...utcCalendarMonth(providerUpdatedAt)}])
    }
    return metrics
  }
}

function readNextLink(row: Record<string,unknown>, path: string, page: number, hasMore: boolean) {
  const links = row.links == null ? undefined : object(row.links)
  const pages = links?.pages == null ? undefined : object(links.pages)
  const next = pages?.next
  if (!hasMore && next == null) return
  const url = typeof next === 'string' && URL.canParse(next) ? new URL(next) : undefined
  if (!hasMore || url?.origin !== origin || url.pathname !== path || url.username || url.password || url.hash ||
      url.searchParams.get('page') !== String(page + 1) || url.searchParams.get('per_page') !== String(perPage)) {
    throw new ProviderError('invalid_response')
  }
}

function pagedList(key: 'invoices' | 'billing_history'): Pick<Adapter,'path'|'pageParameter'|'pagination'> {
  const path = billingPath + key
  return {
    path:path + '?per_page=' + perPage,pageParameter:'page',pagination:{maxRequests:maxPages,async read(http) {
      const entries: unknown[] = []
      let total: number | undefined
      for (let page = 1; page <= maxPages; page++) {
        // Construct each page from the reviewed endpoint and page number.
        const row = object(await http.get(page === 1 ? undefined : page))
        const pageEntries = row[key]
        const pageTotal = Number(decimal(object(row.meta).total,true))
        total ??= pageTotal
        if (pageTotal !== total || total > perPage * maxPages || !Array.isArray(pageEntries) ||
            pageEntries.length !== Math.min(perPage,total - entries.length)) throw new ProviderError('invalid_response')
        entries.push(...pageEntries)
        const hasMore = entries.length < total
        readNextLink(row,path,page,hasMore)
        if (!hasMore) return {[key]:entries}
      }
      throw new ProviderError('invalid_response')
    }}
  }
}

function invoiceTotals(row: Record<string,unknown>,ctx: ReadContext): RawMetric[] {
  if (!Array.isArray(row.invoices)) throw new ProviderError('invalid_response')
  const period = previousUtcMonth(ctx.asOf)
  const seen = new Set<string>()
  return row.invoices.flatMap((raw): RawMetric[] => {
    const invoice = object(raw)
    const resourceId = dimensionId('invoice',invoice.invoice_uuid)
    if (seen.has(resourceId) || typeof invoice.invoice_period !== 'string' || !/^\d{4}-(0[1-9]|1[0-2])$/.test(invoice.invoice_period)) {
      throw new ProviderError('invalid_response')
    }
    seen.add(resourceId)
    if (invoice.invoice_period !== period.periodStart.slice(0,7)) return []
    return [['invoice_total',invoice.amount,{...period,resourceId,coverage:'resource',currency:'USD'}]]
  })
}

function prepayment(row: Record<string,unknown>): RawMetric[] {
  const status = row.status == null ? undefined : object(row.status)
  if (status?.eligible === false) return []
  if (status?.eligible != null && status.eligible !== true) throw new ProviderError('invalid_response')
  const metrics: RawMetric[] = []
  if (status?.balance != null) metrics.push(['prepaid_balance',status.balance,{currency:'USD'}])
  if (row.config == null) return metrics
  const config = object(row.config)
  const details = {currency:'USD',providerUpdatedAt:config.updated_at == null ? undefined : instant(config.updated_at)}
  if (config.spend_limit != null) metrics.push(['prepaid_spend_limit',nonnegative(config.spend_limit),details])
  if (config.is_auto_prepay_enabled != null && typeof config.is_auto_prepay_enabled !== 'boolean') throw new ProviderError('invalid_response')
  if (config.is_auto_prepay_enabled === true) {
    if (config.prepay_threshold != null) metrics.push(['top_up_threshold',nonnegative(config.prepay_threshold),details])
    if (config.prepay_amount != null) metrics.push(['top_up_amount',nonnegative(config.prepay_amount),details])
  }
  return metrics
}

const ledgerTypes = new Set(['ACHFailure','Adjustment','AttemptFailed','Chargeback','Credit','CreditExpiration','Invoice','Payment','Refund','Reversal'])

function ledger(row: Record<string,unknown>,ctx: ReadContext): RawMetric[] {
  if (!Array.isArray(row.billing_history)) throw new ProviderError('invalid_response')
  const totals = new Map<string,string>()
  const period = previousUtcDay(ctx.asOf)
  for (const raw of row.billing_history) {
    const event = object(raw)
    const date = instant(event.date)
    if (date < period.periodStart || date >= period.periodEnd) continue
    if (typeof event.type !== 'string' || !ledgerTypes.has(event.type)) throw new ProviderError('invalid_response')
    addValue(totals,dimensionId('ledger',event.type),event.amount)
  }
  return [...totals].map(([resourceId,total]) => ['daily_ledger_amount',total,{...period,currency:'USD',coverage:'resource',resourceId}])
}

export const digitalOceanBillingReports: readonly SupplementalAdapter[] = [
  {...pagedList('invoices'),auth:'bearer',history:'month',decode:invoiceTotals},
  {path:billingPath + 'prepayment_config',auth:'bearer',decode:prepayment},
  {...pagedList('billing_history'),auth:'bearer',history:'day',decode:ledger}
]
