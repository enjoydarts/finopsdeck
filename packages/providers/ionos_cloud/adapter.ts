import { currency, decimal, instant, object, ProviderError } from '../../plugin-sdk/src/index.ts'
import { previousUtcMonth } from '../../plugin-sdk/src/time.ts'
import type { Adapter, RawMetric, ReadContext } from '../src/collectors.ts'
import { addValue, dimensionId } from '../src/usage-quantities.ts'

type InvoicePeriod = ReturnType<typeof previousUtcMonth>

function createdDate(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  try { return instant(value.replace(' ','T')).slice(0,10) }
  catch (cause) {
    if (!(cause instanceof ProviderError)) throw cause
    return undefined
  }
}

function invoiceBreakdown(datacenters: unknown, invoiceParts: string[], period: InvoicePeriod): RawMetric[] {
  if (datacenters == null) return []
  if (!Array.isArray(datacenters)) throw new ProviderError('invalid_response')
  const readings = new Map<string,RawMetric | null>()
  function add(key: string, resourceId: string, value: string, code?: string) {
    const identity = JSON.stringify([key,resourceId,code])
    readings.set(identity,readings.has(identity) ? null : [key,value,{...period,resourceId,...(code ? {currency:code} : {})}])
  }
  function money(key: string, resourceId: string, value: unknown) {
    if (value == null) return
    const amount = object(value)
    if (amount.quantity != null && amount.unit != null) add(key,resourceId,decimal(amount.quantity),currency(amount.unit))
  }
  for (const entry of datacenters) {
    const dc = object(entry)
    if (dc.id == null) continue
    const parts = [...invoiceParts,dc.id]
    const group = dc.productGroup == null ? [] : ['datacenter-group',dc.productGroup]
    if (dc.rebate != null) {
      money('invoice_datacenter_rebate',dimensionId('invoice-datacenter',...parts,...group),object(dc.rebate).amount)
    }
    if (dc.meters == null) continue
    if (!Array.isArray(dc.meters)) throw new ProviderError('invalid_response')
    for (const entry of dc.meters) {
      const meter = object(entry)
      if (meter.meterId == null) continue
      const quantity = meter.quantity == null ? {} : object(meter.quantity)
      const dimensions = [...parts,meter.meterId]
      if (quantity.unit != null) dimensions.push('unit',quantity.unit)
      dimensions.push(...group)
      if (meter.productGroup != null) dimensions.push('meter-group',meter.productGroup)
      const id = dimensionId('invoice-meter',...dimensions)
      money('invoice_meter_amount',id,meter.amount)
      if (quantity.quantity != null && quantity.unit != null) {
        const amount = decimal(quantity.quantity)
        if (!amount.startsWith('-')) add('invoice_meter_quantity',id,amount)
      }
    }
  }
  // Repeated provider dimensions lack line IDs. Publishing either reading would be ambiguous.
  return [...readings.values()].filter(row => row !== null)
}

function ionosInvoices(payload: unknown, ctx: ReadContext): RawMetric[] {
  if (!Array.isArray(payload)) throw new ProviderError('invalid_response')
  const period = previousUtcMonth(ctx.asOf)
  const postingPeriod = period.periodStart.slice(0,7)
  const seen = new Set<string>()
  const totals = new Map<string,string>()
  const missingTotals = new Set<string | undefined>()
  const documents: RawMetric[] = []
  for (const entry of payload) {
    const invoice = object(entry)
    const metadata = object(invoice.metadata)
    if (metadata.postingPeriod !== postingPeriod || typeof metadata.finallyPosted !== 'boolean') throw new ProviderError('invalid_response')
    if (!metadata.finallyPosted) continue
    const {contractId,invoiceId} = metadata
    if (typeof contractId !== 'string' || !/^\d{5,10}$/.test(contractId) || typeof invoiceId !== 'string') {
      throw new ProviderError('invalid_response')
    }
    const identity = [contractId,invoiceId]
    const resourceId = dimensionId('invoice',...identity)
    if (seen.has(resourceId)) throw new ProviderError('invalid_response')
    seen.add(resourceId)
    const total = invoice.total == null ? {} : object(invoice.total)
    const code = total.unit == null ? undefined : currency(total.unit)
    if (code === undefined || total.quantity == null) {
      missingTotals.add(code)
    } else {
      const value = decimal(total.quantity)
      addValue(totals,code,value)
      const reportedDate = createdDate(metadata.createdDate)
      documents.push(['invoice_total',value,{...period,resourceId,currency:code,
        ...(reportedDate ? {reportedDate} : {}),costEvidence:{billingAccountId:contractId}}])
    }
    for (const detail of invoiceBreakdown(invoice.datacenters,identity,period)) documents.push(detail)
  }
  const summaries: RawMetric[] = []
  if (!missingTotals.has(undefined)) {
    for (const [code,total] of totals) {
      if (!missingTotals.has(code)) summaries.push(['monthly_invoice_total',decimal(total),{...period,currency:code}])
    }
  }
  return [...summaries,...documents]
}

export const ionosInvoiceAdapter: Adapter = {
  path:'/billing/invoices/{yearMonth}',auth:'bearer',window:'previous_utc_month_path',history:'month',
  allowEmpty:true,decode:ionosInvoices,decodeResponse:ionosInvoices
}
