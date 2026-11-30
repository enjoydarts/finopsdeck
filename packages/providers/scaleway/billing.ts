import {currency, decimal, instant, object, previousUtcMonth, ProviderError, utcCalendarMonth} from '../../plugin-sdk/src/index.ts'
import type {Adapter, RawMetric, SupplementalAdapter} from '../src/collectors.ts'
import {addValue, dimensionId} from '../src/usage-quantities.ts'

const pageSize = 100
const maxPages = 5
export const scalewayBillingRequestBudget = 3 * maxPages

type Report = 'consumptions' | 'taxes' | 'invoices'
type ReportField = 'total_discount_untaxed_value' | 'updated_at'

function billingList(key: Report): Pick<Adapter,'path'|'auth'|'pageParameter'|'pagination'> {
  const fields: readonly ReportField[] = key === 'invoices' ? [] : key === 'taxes' ? ['updated_at'] : ['updated_at','total_discount_untaxed_value']
  return {
    path:'/billing/v2beta1/' + key + '?organization_id={organizationUuid}&page=1&page_size=' + pageSize,
    auth:'x-auth-token',pageParameter:'page',pagination:{maxRequests:maxPages,async read(http) {
      const entries: unknown[] = []
      const metadata: Partial<Record<ReportField,string>> = {}
      let total: number | undefined
      for (let page = 1; page <= maxPages; page++) {
        const row = object(await http.get(page === 1 ? undefined : page))
        const pageEntries = row[key]
        const pageTotal = Number(decimal(row.total_count,true))
        total ??= pageTotal
        if (pageTotal !== total || total > pageSize * maxPages || !Array.isArray(pageEntries) ||
            pageEntries.length !== Math.min(pageSize,total - entries.length)) throw new ProviderError('invalid_response')
        for (const field of fields) {
          if (row[field] == null) continue
          const value = field === 'updated_at' ? instant(row[field]) : decimal(row[field])
          if (metadata[field] !== undefined && metadata[field] !== value) throw new ProviderError('invalid_response')
          metadata[field] = value
        }
        entries.push(...pageEntries)
        if (entries.length === total) return {[key]:entries,...metadata}
      }
      throw new ProviderError('invalid_response')
    }}
  }
}

function moneyInNanos(money: Record<string,unknown>): bigint {
  // Missing numeric fields are zero in google.type.Money scalar encoding.
  const unitsText = decimal(money.units ?? '0')
  const nanosText = decimal(money.nanos ?? '0')
  if (unitsText.includes('.') || nanosText.includes('.')) throw new ProviderError('invalid_response')
  const units = BigInt(unitsText)
  const nanos = BigInt(nanosText)
  if (units < -9_223_372_036_854_775_808n || units > 9_223_372_036_854_775_807n ||
      nanos < -999_999_999n || nanos > 999_999_999n || units * nanos < 0n) throw new ProviderError('invalid_response')
  return units * 1_000_000_000n + nanos
}

function validateOrganization(id: unknown, resourceId: string): string {
  if (typeof id !== 'string' || 'organization/' + id.toLowerCase() !== resourceId) throw new ProviderError('invalid_response')
  return id.toLowerCase()
}

export const scalewayConsumption: Adapter = {
  ...billingList('consumptions'),window:'current_utc_billing_month',history:'month',allowEmpty:true,
  resourceId:credentials => 'organization/' + credentials.organizationUuid!.toLowerCase(),
  decode(row,ctx): RawMetric[] {
    if (!Array.isArray(row.consumptions)) throw new ProviderError('invalid_response')
    const period = utcCalendarMonth(ctx.asOf)
    const providerUpdatedAt = row.updated_at == null ? undefined : instant(row.updated_at)
    const totals = new Map<string,bigint>()
    const quantities = new Map<string,string>()
    const unreportedQuantities = new Set<string>()
    for (const entry of row.consumptions) {
      const consumption = object(entry)
      validateOrganization(consumption.consumer_id,ctx.resourceId)
      const money = object(consumption.value)
      const code = currency(money.currency_code)
      totals.set(code,(totals.get(code) ?? 0n) + moneyInNanos(money))

      if (typeof consumption.sku !== 'string' || !consumption.sku || typeof consumption.unit !== 'string' || !consumption.unit) continue
      const dimension = dimensionId(ctx.resourceId,consumption.sku,consumption.unit)
      if (consumption.billed_quantity == null) unreportedQuantities.add(dimension)
      else addValue(quantities,dimension,consumption.billed_quantity)
    }

    const points: RawMetric[] = [...totals].map(([code,nanos]) => ['current_month_consumption',decimal(nanos.toString() + 'e-9'),{
      ...period,currency:code,providerUpdatedAt,costEvidence:{billingAccountId:ctx.resourceId.slice('organization/'.length)}
    }])
    for (const [resourceId,quantity] of quantities) {
      if (!unreportedQuantities.has(resourceId)) points.push(['current_month_billed_quantity',quantity,{...period,providerUpdatedAt,resourceId,coverage:'resource'}])
    }
    if (totals.size === 1 && row.total_discount_untaxed_value != null) {
      points.push(['current_month_discount',row.total_discount_untaxed_value,{...period,currency:[...totals.keys()][0],providerUpdatedAt}])
    }
    return points
  }
}

const invoiceFields = [['total_taxed','invoice_taxed_total'],['total_untaxed','invoice_untaxed_total'],
  ['total_tax','invoice_tax'],['total_discount','invoice_discount'],['total_undiscount','invoice_before_discount']] as const
const nonCurrentInvoiceStates = new Set(['draft','stopped','incomplete','outdated'])
const invoiceId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const scalewayInvoices: SupplementalAdapter = {
  ...billingList('invoices'),history:'month',
  decode(row,ctx): RawMetric[] {
    if (!Array.isArray(row.invoices)) throw new ProviderError('invalid_response')
    const period = previousUtcMonth(ctx.asOf)
    const seen = new Set<string>()
    return row.invoices.flatMap((entry): RawMetric[] => {
      const invoice = object(entry)
      const billingAccountId = validateOrganization(invoice.organization_id,ctx.resourceId)
      if (typeof invoice.id !== 'string' || !invoiceId.test(invoice.id)) throw new ProviderError('invalid_response')
      const documentId = invoice.id.toLowerCase()
      if (seen.has(documentId)) throw new ProviderError('invalid_response')
      seen.add(documentId)
      if (invoice.billing_period == null || invoice.issued_date == null ||
          (typeof invoice.state === 'string' && nonCurrentInvoiceStates.has(invoice.state.toLowerCase()))) return []
      const month = typeof invoice.billing_period === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(invoice.billing_period)
        ? invoice.billing_period : instant(invoice.billing_period).slice(0,7)
      if (month !== period.periodStart.slice(0,7)) return []
      const details = {...period,resourceId:dimensionId(ctx.resourceId,'invoice',documentId),coverage:'resource' as const,
        providerUpdatedAt:instant(invoice.issued_date),costEvidence:{billingAccountId}}
      return invoiceFields.flatMap(([field,id]): RawMetric[] => {
        if (invoice[field] == null) return []
        const money = object(invoice[field])
        return [[id,decimal(moneyInNanos(money).toString() + 'e-9'),{...details,currency:currency(money.currency_code)}]]
      })
    })
  }
}

const scalewayTaxes: SupplementalAdapter = {
  ...billingList('taxes'),window:'current_utc_billing_month',history:'month',
  decode(row,ctx): RawMetric[] {
    if (!Array.isArray(row.taxes)) throw new ProviderError('invalid_response')
    const totals = new Map<string,string>()
    const unreported = new Set<string>()
    for (const entry of row.taxes) {
      const tax = object(entry)
      const code = currency(tax.currency)
      if (tax.total_tax_value == null) unreported.add(code)
      else addValue(totals,code,tax.total_tax_value)
    }
    const providerUpdatedAt = row.updated_at == null ? undefined : instant(row.updated_at)
    const period = utcCalendarMonth(ctx.asOf)
    return [...totals].flatMap(([code,total]): RawMetric[] => unreported.has(code) ? [] :
      [['current_month_tax',total,{...period,currency:code,providerUpdatedAt}]])
  }
}

export const scalewayBillingReports: readonly SupplementalAdapter[] = [scalewayTaxes,scalewayInvoices]
