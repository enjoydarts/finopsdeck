import {combineDecimals, currency, decimal, instant, object, previousUtcMonth, ProviderError, utcCalendarMonth} from '../../plugin-sdk/src/index.ts'
import type {Adapter, RawMetric} from '../src/collectors.ts'

export const orgPath = '/v1/organization/{organizationId}/'
const issuedStates = new Set(['paid','due','mailed','failed_credit_card_charge','failed_no_credit_card','uncollectible'])
const excludedStates = new Set(['accrual','consolidated','estimate','no_payment_expected','partner_metering','waived'])
export type Period = ReturnType<typeof utcCalendarMonth>
export type Invoice = Period & {id:string; currency:string; total:string; downloadOnly:boolean}
type Amount = Period & {key:string; resourceId:string; currency:string; value:string}

export function rows(value: unknown) {
  if (!Array.isArray(value)) throw new ProviderError('invalid_response')
  return value.map(object)
}

export function pathId(value: unknown): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(value)) throw new ProviderError('invalid_response')
  return value
}

function boundary(value: unknown) {
  return instant(typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value + 'T00:00:00Z' : value)
}

// Aggregate only identical source periods, currencies and dimensions, using decimal arithmetic throughout.
export class Amounts {
  private readonly amounts = new Map<string,Amount>()

  add(key:string,resourceId:string,period:Period,billingCurrency:string,value:unknown) {
    const {periodStart,periodEnd} = period
    const id = JSON.stringify([key,resourceId,periodStart,periodEnd,billingCurrency])
    const amount = decimal(value)
    const previous = this.amounts.get(id)
    if (previous) previous.value = combineDecimals(previous.value,amount,'add')
    else this.amounts.set(id,{key,resourceId,periodStart,periodEnd,currency:billingCurrency,value:amount})
  }

  metrics(organizationId:string): RawMetric[] {
    return Array.from(this.amounts.values(),({key,resourceId,periodStart,periodEnd,currency,value}) => {
      const amount = decimal(value)
      return [key,amount,{resourceId,periodStart,periodEnd,currency,
        costEvidence:{billingAccountId:organizationId,billingPeriodStart:periodStart,billingPeriodEnd:periodEnd,
          ...(key === 'invoice_total' ? {billedCost:amount} : {})}}]
    })
  }
}

export function issuedInvoices(payload: Record<string,unknown>,organizationId:string,period:Period): Invoice[] {
  if (payload.next != null) throw new ProviderError('invalid_response')
  const invoices: Invoice[] = []
  const seen = new Set<string>()
  for (const invoice of rows(payload.invoices)) {
    if (invoice.organization_id !== organizationId || typeof invoice.state !== 'string') throw new ProviderError('invalid_response')
    if (excludedStates.has(invoice.state)) continue
    if (!issuedStates.has(invoice.state)) throw new ProviderError('invalid_response')
    const dates = object(invoice.invoice_period)
    const periodStart = boundary(dates.begin_time)
    const periodEnd = boundary(dates.end_time)
    if (periodStart >= periodEnd) throw new ProviderError('invalid_response')
    // The inclusive API range can also return invoices whose boundary touches an adjacent month.
    if (periodStart < period.periodStart || periodStart >= period.periodEnd) continue
    const id = pathId(invoice.invoice_number)
    if (seen.has(id) || typeof invoice.download_only !== 'boolean') throw new ProviderError('invalid_response')
    seen.add(id)
    invoices.push({id,periodStart,periodEnd,currency:currency(invoice.currency),total:decimal(invoice.total),downloadOnly:invoice.download_only})
  }
  return invoices
}

export function invoiceTotals(invoices:Invoice[],organizationId:string): RawMetric[] {
  const totals = new Amounts()
  for (const invoice of invoices) totals.add('invoice_total','organization/' + organizationId,invoice,invoice.currency,invoice.total)
  return totals.metrics(organizationId)
}

export const aivenAdapter: Adapter = {
  path:orgPath + 'invoices',auth:'aivenv1',history:'month',
  resourceId:credentials => 'organization/' + credentials.organizationId,
  decode(payload,ctx) {
    const organizationId = ctx.resourceId.slice('organization/'.length)
    return invoiceTotals(issuedInvoices(payload,organizationId,previousUtcMonth(ctx.asOf)),organizationId)
  }
}
