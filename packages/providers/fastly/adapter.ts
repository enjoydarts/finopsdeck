import {
  combineDecimals,createProviderHttp,currency,decimal,instant,object,previousUtcMonth,ProviderError,
  type CollectionPage,type CollectionResource,type Manifest
} from '../../plugin-sdk/src/index.ts'
import {observations,type Adapter,type RawMetric} from '../src/collectors.ts'
import {dimensionId} from '../src/usage-quantities.ts'

const invoicePath = '/billing/v3/invoices'
const historyLimit = 100
const snapshotMetrics = ['fastly.invoiced_amount','fastly.invoiced_product_region_amount']
type BillingWindow = ReturnType<typeof previousUtcMonth>

function productRegions(lines:unknown,invoiceId:string,invoiceAmount:string) {
  if (!Array.isArray(lines) || !lines.length) return []
  const groups = new Map<string,{resource:CollectionResource;amount:string}>()
  let sum = '0'
  try {
    for (const value of lines) {
      const line = object(value)
      const {product_line,product_group,product_name,region} = line
      const id = dimensionId('invoice-product-region',invoiceId,product_line,product_group,product_name,region)
      const amount = decimal(line.amount)
      sum = combineDecimals(sum,amount,'add')
      const group = groups.get(id)
      if (group) group.amount = combineDecimals(group.amount,amount,'add')
      else groups.set(id,{resource:{id,name:String(product_name) + ' · ' + String(region)},amount})
    }
    return decimal(sum) === invoiceAmount ? Array.from(groups.values(),group => ({...group,amount:decimal(group.amount)})) : []
  } catch (cause) {
    if (cause instanceof ProviderError || cause instanceof URIError) return []
    throw cause
  }
}

function readInvoice(row:Record<string,unknown>,month?:BillingWindow) {
  const {invoice_id:id,customer_id:account} = row
  if (typeof id !== 'string' || !/^\d{1,60}$/.test(id) ||
      typeof account !== 'string' || !/^[a-zA-Z0-9]{1,128}$/.test(account)) throw new ProviderError('invalid_response')
  const periodStart = instant(row.billing_start_date)
  const periodEnd = instant(row.billing_end_date)
  const posted = instant(row.invoice_posted_on)
  if (periodEnd <= periodStart || (month && (periodStart < month.periodStart || periodStart >= month.periodEnd))) {
    throw new ProviderError('invalid_response')
  }
  const amount = decimal(row.monthly_transaction_amount)
  const detail = {currency:currency(row.currency_code),periodStart,periodEnd,providerUpdatedAt:posted}
  const groups = productRegions(row.transaction_line_items,id,amount)
  const points: RawMetric[] = [
    ['invoiced_amount',amount,{...detail,resourceId:'invoice/' + id,coverage:'account',costEvidence:{billedCost:amount,billingAccountId:account}}],
    ...groups.map(({resource,amount}):RawMetric => ['invoiced_product_region_amount',amount,{...detail,resourceId:resource.id,coverage:'resource'}])
  ]
  return {id,account,posted,points,resources:groups.map(group => group.resource)}
}

function readInvoices(payload:Record<string,unknown>,limit:number,month?:BillingWindow) {
  if (!Array.isArray(payload.data) || payload.data.length > limit) throw new ProviderError('invalid_response')
  return payload.data.map(row => readInvoice(object(row),month))
}

function invoiceMetrics(invoices:ReturnType<typeof readInvoices>,observedAt:string): RawMetric[] {
  if (invoices.some(invoice => invoice.posted > observedAt)) throw new ProviderError('invalid_response')
  return invoices.flatMap(invoice => invoice.points)
}

function nextCursor(payload:Record<string,unknown>) {
  const cursor = payload.meta === undefined ? undefined : object(payload.meta).next_cursor
  if (cursor == null || cursor === '') return undefined
  if (typeof cursor !== 'string' || !/^[\x21-\x7e]{1,2048}$/.test(cursor)) throw new ProviderError('invalid_response')
  return cursor
}

export const fastlyAdapter: Adapter = {
  path:invoicePath + '?limit=1',auth:'fastly',history:'month',allowEmpty:true,
  decode(payload,ctx) {
    return invoiceMetrics(readInvoices(payload,1),ctx.asOf)
  }
}

export async function collectFastlyBilling(
  manifest:Manifest,credentials:Record<string,string>,now:string,fetcher:typeof fetch,date?:string,receivedAt?:() => string
): Promise<CollectionPage> {
  function finish(invoices:ReturnType<typeof readInvoices>): CollectionPage {
    const asOf = instant(receivedAt?.() ?? now,true)
    const points = invoiceMetrics(invoices,asOf)
    return {observations:points.length ? observations({manifest,asOf,resourceId:'account'},points) : [],
      sources:[{id:invoicePath,status:points.length ? 'available' : 'no_data'}]}
  }
  if (date === undefined) {
    const http = createProviderHttp(manifest,fastlyAdapter,credentials,fetcher)
    const invoices = readInvoices(object(await http.get()),1)
    return {...finish(invoices),refreshMetricIds:snapshotMetrics,resources:invoices.flatMap(invoice => invoice.resources)}
  }

  // The historical partition is the month whose last day the caller requested.
  const endOfMonth = new Date(Date.parse(date + 'T00:00:00Z') + 86_400_000).toISOString()
  const month = previousUtcMonth(endOfMonth)
  const http = createProviderHttp(manifest,{
    path:invoicePath + '?limit=' + historyLimit,auth:'fastly',window:'previous_month_billing_dates',pageParameter:'cursor'
  },credentials,fetcher,undefined,endOfMonth)
  const invoices: ReturnType<typeof readInvoices> = []
  const seenInvoices = new Set<string>()
  const seenCursors = new Set<string>()
  let account: string | undefined
  let cursor: string | undefined
  for (let page = 0; page < manifest.jobs[0]!.maxRequests; page++) {
    const payload = object(await http.get(cursor))
    for (const invoice of readInvoices(payload,historyLimit,month)) {
      account ??= invoice.account
      if (invoice.account !== account || seenInvoices.has(invoice.id)) throw new ProviderError('invalid_response')
      seenInvoices.add(invoice.id)
      invoices.push(invoice)
    }
    cursor = nextCursor(payload)
    if (cursor === undefined) return finish(invoices)
    if (seenCursors.has(cursor)) throw new ProviderError('invalid_response')
    seenCursors.add(cursor)
  }
  throw new ProviderError('invalid_response')
}
