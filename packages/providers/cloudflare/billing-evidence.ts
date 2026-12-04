import {
  combineDecimals, createProviderHttp, currency, decimal, instant, JsonNumber, object, ProviderError,
  validateManifests, type Manifest
} from '../../plugin-sdk/src/index.ts'
import {cloudflareCredentials} from './adapter.ts'

export const cloudflareBillingSources = ['unpaid','subscriptions','history','credits'] as const
export type CloudflareBillingSource = typeof cloudflareBillingSources[number]
export const cloudflareBillingPageLimit = 10_000

const origin = 'https://api.cloudflare.com'
const perPage = 50
const paths = {
  unpaid:'/billing/unpaid-invoice',
  subscriptions:'/subscriptions',
  history:'/billing/history',
  credits:'/billing/credits'
} as const

export function cloudflareBillingSourceHasPages(source:CloudflareBillingSource):boolean {
  return source === 'subscriptions' || source === 'history'
}

interface InvoiceRow {
  id:string | null
  invoiceId:string | null
  occurredAt:string | null
  currency:string | null
  amount:string | null
  remaining:string | null
  action:string | null
  type:string | null
  status:string | null
}

interface SubscriptionRow {
  id:string | null
  plan:string | null
  state:string | null
  frequency:string | null
  periodStart:string | null
  periodEnd:string | null
  currency:string | null
  amount:string | null
}

interface CreditEvidence {
  hasRecord:boolean | null
  eligible:boolean | null
  currency:string | null
  confirmedBalance:string | null
  originalAmount:string | null
  validFrom:string | null
  validTo:string | null
  daysRemaining:string | null
  percentConsumed:string | null
  projectedDepletionAt:string | null
}

type Page<Row> = {page:number; hasNext:boolean; rows:Row[]}

export type CloudflareBillingEvidence =
  | ({source:'unpaid'; totals:{currency:string; value:string}[] | null} & Page<InvoiceRow>)
  | ({source:'subscriptions'} & Page<SubscriptionRow>)
  | ({source:'history'} & Page<InvoiceRow>)
  | {source:'credits'; page:1; hasNext:false; credits:CreditEvidence}

function optional<T>(parse:(value:unknown) => T, value:unknown):T | null {
  if (value === undefined || value === null) return null
  try {
    return parse(value)
  } catch (error) {
    if (error instanceof ProviderError && error.code === 'invalid_response') return null
    throw error
  }
}

function tag(value:unknown, limit = 128) {
  return typeof value === 'string' && value.length <= limit && /^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(value) ? value : null
}

function label(value:unknown) {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9 _-]{0,79}$/.test(value) ? value : null
}

function money(value:unknown) {
  return value instanceof JsonNumber ? optional(decimal,value) : null
}

function creditInteger(value:unknown) {
  const amount = money(value)
  if (amount === null || !/^-?\d{1,19}$/.test(amount)) return null
  const exact = BigInt(amount)
  return exact >= -9_223_372_036_854_775_808n && exact <= 9_223_372_036_854_775_807n ? amount : null
}

function creditAmount(value:unknown) {
  const cents = creditInteger(value)
  return cents === null ? null : decimal(cents + 'e-2')
}

function accountCredits(row:Record<string,unknown>):CreditEvidence {
  const hasRecord = typeof row.has_record === 'boolean' ? row.has_record : null
  const eligible = typeof row.eligible === 'boolean' ? row.eligible : null
  const details = hasRecord === false ? {} : row
  const code = optional(currency,details.currency)
  const percentage = money(details.percent_consumed)
  // Intl.NumberFormat accepts up to 100 fractional digits.
  const percentConsumed = percentage !== null && (percentage.split('.')[1]?.length ?? 0) <= 100 ? percentage : null
  return {
    hasRecord, eligible, currency:code,
    confirmedBalance:code === null ? null : creditAmount(details.confirmed_balance_cents),
    originalAmount:code === null ? null : creditAmount(details.original_amount_cents),
    validFrom:optional(instant,details.valid_from), validTo:optional(instant,details.valid_to),
    daysRemaining:creditInteger(details.days_remaining), percentConsumed,
    projectedDepletionAt:optional(instant,details.projected_depletion_date)
  }
}

function invoiceRow(row:Record<string,unknown>, id:string | null):InvoiceRow {
  return {
    id, invoiceId:tag(row.invoice_id), occurredAt:optional(instant,row.occurred_at), currency:optional(currency,row.currency),
    amount:money(row.amount), remaining:money(row.amount_to_pay),
    action:label(row.action), type:label(row.type), status:label(row.status)
  }
}

const states = new Set<unknown>(['Trial','Provisioned','Paid','AwaitingPayment','Cancelled','Failed','Expired'])
const frequencies = new Set<unknown>(['weekly','monthly','quarterly','yearly'])

export function cloudflareSubscriptionFields(row:Record<string,unknown>, id:string | null, scope:'zone' | 'account' = 'account'):SubscriptionRow {
  const plan = optional(object,row.rate_plan)
  // Cloudflare specifies USD for price. Explicit currencies must agree with that unit.
  const hasUsdPrice = (row.rate_plan === undefined || plan !== null) &&
    [row.currency,plan?.currency].every(value => value === undefined || optional(currency,value) === 'USD')
  const amount = hasUsdPrice ? money(row.price) : null
  return {
    id, plan:tag(plan?.id), state:states.has(row.state) ? row.state as string : null,
    frequency:frequencies.has(row.frequency) || (scope === 'zone' && row.frequency === 'not-applicable') ? row.frequency as string : null,
    periodStart:optional(instant,row.current_period_start), periodEnd:optional(instant,row.current_period_end),
    currency:amount === null ? null : 'USD', amount
  }
}

function unpaidTotals(rows:InvoiceRow[]) {
  const invoices = new Set<string>()
  const totals = new Map<string,string>()
  for (const {invoiceId,currency,remaining} of rows) {
    if (invoiceId === null || currency === null || remaining === null || remaining.startsWith('-') ||
        invoices.has(invoiceId)) return null
    invoices.add(invoiceId)
    totals.set(currency,combineDecimals(totals.get(currency) ?? '0',remaining,'add'))
  }
  return [...totals].sort(([left],[right]) => left.localeCompare(right,'en')).map(([currency,value]) => ({
    currency, value:value.replace(/(\.\d*?[1-9])0+$|\.0+$/, '$1')
  }))
}

function reviewedRows<Row>(
  values:unknown[], decode:(row:Record<string,unknown>, id:string | null) => Row, idLimit?:number
):Row[] {
  const ids = new Set<string>()
  const rows:Row[] = []
  for (const value of values) {
    const row = optional(object,value)
    if (row === null) continue
    const id = tag(row.id,idLimit)
    if (id !== null) {
      if (ids.has(id)) continue
      ids.add(id)
    } else if (row.id !== undefined) continue
    rows.push(decode(row,id))
  }
  return rows
}

function pagingNumber(value:unknown) {
  if (value === undefined) return undefined
  if (!(value instanceof JsonNumber)) throw new ProviderError('invalid_response')
  const number = Number(decimal(value,true))
  if (!Number.isSafeInteger(number)) throw new ProviderError('invalid_response')
  return number
}

function hasAnotherPage(metadata:unknown, page:number, count:number):boolean {
  const info = metadata === undefined ? {} : object(metadata)
  const reportedPage = pagingNumber(info.page)
  const reportedCount = pagingNumber(info.count)
  const pageSize = pagingNumber(info.per_page) ?? perPage
  const total = pagingNumber(info.total_count)
  if ((reportedPage !== undefined && reportedPage !== page) ||
      (reportedCount !== undefined && reportedCount !== count) ||
      pageSize < 1 || pageSize > perPage || count > pageSize) throw new ProviderError('invalid_response')
  const offset = (page - 1) * pageSize
  if (total !== undefined && (count === 0 ? total > offset : total < offset + count)) {
    throw new ProviderError('invalid_response')
  }
  return page < cloudflareBillingPageLimit && (total === undefined ? count === pageSize : total > offset + pageSize)
}

export function readCloudflareBillingEvidence<Source extends CloudflareBillingSource>(
  manifest:Manifest, credentials:Record<string,string>, source:Source, page:number, fetcher?:typeof fetch
):Promise<Extract<CloudflareBillingEvidence,{source:Source}>>
export async function readCloudflareBillingEvidence(
  manifest:Manifest, credentials:Record<string,string>, source:CloudflareBillingSource, page:number, fetcher:typeof fetch = fetch
):Promise<CloudflareBillingEvidence> {
  const paginated = cloudflareBillingSourceHasPages(source)
  if (!cloudflareBillingSources.includes(source) || !Number.isSafeInteger(page) || page < 1 ||
      page > cloudflareBillingPageLimit || (!paginated && page !== 1)) throw new ProviderError('unsupported_cursor')
  validateManifests([manifest])
  if (manifest.id !== 'cloudflare' || manifest.allowedOrigins.length !== 1 || manifest.allowedOrigins[0] !== origin ||
      !['accountId','apiKey'].every(id => manifest.fields.some(field => field.id === id && field.required))) {
    throw new ProviderError('invalid_manifest')
  }
  const path = '/client/v4/accounts/{accountId}' + paths[source] + (paginated ? '?per_page=' + perPage : '')
  const http = createProviderHttp(manifest,{
    auth:'bearer', origin, path, ...(paginated && {pageParameter:'page'})
  },cloudflareCredentials(credentials),fetcher)
  const payload = object(await http.get(paginated ? page : undefined))
  if (payload.success !== true || (payload.errors !== undefined &&
      (!Array.isArray(payload.errors) || payload.errors.length > 0))) throw new ProviderError('invalid_response')
  if (!paginated && payload.result_info !== undefined) throw new ProviderError('invalid_response')
  if (source === 'credits') {
    return {source,page:1,hasNext:false,credits:accountCredits(object(payload.result))}
  }
  if (source === 'unpaid') {
    const values = object(payload.result).invoices
    if (!Array.isArray(values)) throw new ProviderError('invalid_response')
    const rows = reviewedRows(values,invoiceRow)
    if (values.length > 0 && rows.length === 0) throw new ProviderError('invalid_response')
    return {source,page,rows,hasNext:false,totals:rows.length === values.length ? unpaidTotals(rows) : null}
  }
  const values = payload.result
  if (!Array.isArray(values)) throw new ProviderError('invalid_response')
  const hasNext = hasAnotherPage(payload.result_info,page,values.length)
  if (source === 'subscriptions') {
    const rows = reviewedRows(values,cloudflareSubscriptionFields,32)
    if (rows.length !== values.length) throw new ProviderError('invalid_response')
    return {source,page,rows,hasNext}
  }
  const rows = reviewedRows(values,invoiceRow)
  if (rows.length !== values.length) throw new ProviderError('invalid_response')
  return {source,page,rows,hasNext}
}
