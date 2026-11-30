import {
  combineDecimals, createProviderHttp, currency, decimal, instant, object, ProviderError,
  type CollectionPage, type Manifest, type ProviderContext
} from '../../plugin-sdk/src/index.ts'
import { previousUtcMonth } from '../../plugin-sdk/src/time.ts'
import type { Adapter, RawMetric, ReadContext } from '../src/collectors.ts'
import { observations } from '../src/observations.ts'
import { dimensionId } from '../src/usage-quantities.ts'

export const leasewebInvoiceSource = '/invoices/v1/invoices'
export const leasewebInvoiceDocs = 'https://developer.leaseweb.com/docs/#tag/invoices'
export const leasewebRequestBudget = 8
const pageSize = 100

async function readInvoices(http: ProviderContext['http']) {
  const invoices: unknown[] = []
  let total: number | undefined
  for (let page = 0; page < leasewebRequestBudget; page++) {
    const offset = invoices.length
    const payload = object(await (page === 0 ? http.get() : http.get(offset)))
    const metadata = object(payload._metadata)
    const count = Number(decimal(metadata.totalCount,true))
    const limit = Number(decimal(metadata.limit,true))
    total ??= count
    if (decimal(metadata.offset,true) !== String(offset) || count !== total || count > pageSize * leasewebRequestBudget ||
        limit < 1 || limit > pageSize || !Array.isArray(payload.invoices) ||
        payload.invoices.length !== Math.min(limit,total - offset)) throw new ProviderError('invalid_response')
    invoices.push(...payload.invoices)
    if (invoices.length === total) return {invoices}
  }
  throw new ProviderError('invalid_response')
}

type Amounts = {total:string; net?:string; tax?:string}

function addReported(left: string | undefined, right: string | undefined): string | undefined {
  if (left !== undefined && right !== undefined) return combineDecimals(left,right,'add')
}

function decodeInvoices(payload: Record<string,unknown>, ctx: ReadContext, includeOpenAmount = true) {
  if (!Array.isArray(payload.invoices)) throw new ProviderError('invalid_response')
  const period = previousUtcMonth(ctx.asOf)
  const seen = new Set<string>()
  const totals = new Map<string,Amounts>()
  const documents: RawMetric[] = []
  const cancelled: string[] = []
  for (const entry of payload.invoices) {
    const row = object(entry)
    const issued = instant(row.date)
    if (typeof row.id !== 'string' || !row.id.isWellFormed()) throw new ProviderError('invalid_response')
    const resourceId = dimensionId('invoice',row.id)
    if (issued < period.periodStart || issued >= period.periodEnd || seen.has(resourceId)) throw new ProviderError('invalid_response')
    seen.add(resourceId)
    if (row.status === 'CANCELLED') {
      cancelled.push(resourceId)
      continue
    }
    if (row.status === 'READY') continue
    if (row.status !== 'OPEN' && row.status !== 'PAID' && row.status !== 'OVERDUE') throw new ProviderError('invalid_response')
    const code = currency(row.currency)
    const total = decimal(row.total)
    const net = row.netAmount == null ? undefined : decimal(row.netAmount)
    const tax = row.taxAmount == null ? undefined : decimal(row.taxAmount)
    const document = {currency:code,resourceId,providerUpdatedAt:issued,reportedDate:issued.slice(0,10)}
    documents.push(['invoice_total',total,{...document,costEvidence:{billedCost:total}}])
    if (net !== undefined) documents.push(['invoice_subtotal',net,document])
    if (tax !== undefined) documents.push(['invoice_tax',tax,document])
    if (includeOpenAmount && row.openAmount != null) {
      documents.push(['invoice_open_amount',row.openAmount,{currency:code,resourceId}])
    }

    const prior = totals.get(code) ?? {total:'0',net:'0',tax:'0'}
    totals.set(code,{total:combineDecimals(prior.total,total,'add'),net:addReported(prior.net,net),tax:addReported(prior.tax,tax)})
  }

  const monthly: RawMetric[] = []
  for (const [code,amount] of totals) {
    const details = {...period,currency:code}
    monthly.push(['monthly_invoice_total',amount.total,details])
    if (amount.net !== undefined) monthly.push(['monthly_invoice_subtotal',amount.net,details])
    if (amount.tax !== undefined) monthly.push(['monthly_invoice_tax',amount.tax,details])
  }
  return {metrics:[...monthly,...documents],cancelled}
}

export const leasewebInvoices: Adapter = {
  path:leasewebInvoiceSource + '?limit=' + pageSize + '&offset=0',auth:'x-lsw-auth',pageParameter:'offset',
  window:'previous_utc_month_invoice_dates',history:'month',allowEmpty:true,
  decode:(payload,ctx) => decodeInvoices(payload,ctx).metrics,
  pagination:{maxRequests:leasewebRequestBudget,read:readInvoices}
}

export async function collectLeasewebInvoices(manifest: Manifest, credentials: Record<string,string>, asOf: string,
  fetcher: typeof fetch, historicalObservedAt?: string): Promise<CollectionPage> {
  if (leasewebRequestBudget > manifest.jobs[0]!.maxRequests) throw new ProviderError('invalid_manifest')
  const http = createProviderHttp(manifest,leasewebInvoices,credentials,fetcher,undefined,asOf)
  try {
    const observedAt = historicalObservedAt ?? asOf
    const {metrics,cancelled} = decodeInvoices(await readInvoices(http),{manifest,asOf,resourceId:'account'},historicalObservedAt === undefined)
    const points = metrics.length ? observations({manifest,asOf:observedAt,resourceId:'account'},metrics) : []
    const withdrawnCosts = cancelled.map(resourceId => ({metricId:'leaseweb.invoice_total',resourceId,observedAt}))
    return {observations:points,sources:[{id:leasewebInvoiceSource,status:points.length ? 'available' : 'no_data'}],
      ...(withdrawnCosts.length ? {withdrawnCosts} : {}),
      ...(historicalObservedAt === undefined ? {refreshMetricIds:manifest.metrics.map(metric => metric.id)} : {})}
  } catch (cause) {
    if (!(cause instanceof ProviderError)) throw cause
    throw new ProviderError(cause.code,cause.retryAt,cause.httpStatus,[{id:leasewebInvoiceSource,status:'unavailable',error:cause.code}])
  }
}
