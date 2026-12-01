import { currency, decimal, instant, JsonNumber, object, ProviderError, type ProviderContext } from '../../plugin-sdk/src/index.ts'
import type { Adapter, RawMetric, ReadContext } from '../src/collectors.ts'

export const herokuInvoiceDocs = 'https://devcenter.heroku.com/articles/platform-api-reference#invoice'
export const herokuCreditDocs = 'https://devcenter.heroku.com/articles/platform-api-reference#credit'
export const herokuPagesPerReport = 4
const uuid = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i

async function list(http: ProviderContext['http']) {
  const all: unknown[] = []
  const visited = new Set<string>()
  let cursor: string | undefined
  for (let page = 0; page < herokuPagesPerReport; page++) {
    const {rows,nextRange} = object(await http.get(cursor))
    if (!Array.isArray(rows) || rows.length > 200) throw new ProviderError('invalid_response')
    all.push(...rows)
    if (nextRange === null) return {rows:all}
    if (!rows.length || typeof nextRange !== 'string' || visited.has(nextRange)) throw new ProviderError('invalid_response')
    visited.add(nextRange)
    cursor = nextRange
  }
  throw new ProviderError('invalid_response')
}

function records(payload: Record<string,unknown>, ctx: ReadContext, kind: 'invoice' | 'credit') {
  if (!Array.isArray(payload.rows)) throw new ProviderError('invalid_response')
  const seen = new Set<string>()
  return payload.rows.map(entry => {
    const row = object(entry)
    if (typeof row.id !== 'string' || !uuid.test(row.id) ||
        (row.currency != null && currency(row.currency) !== 'USD')) throw new ProviderError('invalid_response')
    const resourceId = kind + '/' + row.id.toLowerCase()
    const providerUpdatedAt = instant(row.updated_at)
    if (seen.has(resourceId) || providerUpdatedAt > ctx.asOf) throw new ProviderError('invalid_response')
    seen.add(resourceId)
    return {row,details:{resourceId,coverage:'resource' as const,currency:'USD',providerUpdatedAt}}
  })
}

function invoiceDate(value: unknown) {
  const match = typeof value === 'string' && /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(value)
  if (!match) throw new ProviderError('invalid_response')
  return instant(match[3] + '-' + match[1] + '-' + match[2] + 'T00:00:00Z')
}

function reportedNumber(value: unknown) {
  if (!(value instanceof JsonNumber)) throw new ProviderError('invalid_response')
  return decimal(value)
}

const pagination = {maxRequests:herokuPagesPerReport,read:list}
export const herokuInvoices: Adapter = {
  path:'/account/invoices',source:'heroku-invoices',auth:'heroku',pagination,allowEmpty:true,
  refreshMetrics:['invoice_total','invoice_charges','invoice_credits'],
  decode(payload,ctx) {
    return records(payload,ctx,'invoice').flatMap(({row,details}): RawMetric[] => {
      const periodStart = invoiceDate(row.period_start)
      const periodEnd = new Date(Date.parse(invoiceDate(row.period_end)) + 86_400_000).toISOString()
      if (periodStart >= periodEnd || periodEnd > ctx.asOf || row.total == null) throw new ProviderError('invalid_response')
      const createdAt = row.created_at == null ? undefined : instant(row.created_at)
      if (createdAt && createdAt > details.providerUpdatedAt) throw new ProviderError('invalid_response')
      const interval = {...details,periodStart,periodEnd,...(createdAt ? {reportedDate:createdAt.slice(0,10)} : {})}
      const fields = [['total','invoice_total'],['charges_total','invoice_charges'],['credits_total','invoice_credits']] as const
      return fields.flatMap(([field,key]): RawMetric[] => row[field] == null ? [] : [[key,reportedNumber(row[field]),interval]])
    })
  }
}

export const herokuCredits: Adapter = {
  path:'/account/credits',source:'heroku-credits',auth:'heroku',pagination,allowEmpty:true,
  refreshMetrics:['credit_grant_amount','credit_grant_balance'],
  decode(payload,ctx) {
    return records(payload,ctx,'credit').flatMap(({row,details}): RawMetric[] => {
      const fields = [['amount','credit_grant_amount'],['balance','credit_grant_balance']] as const
      return fields.flatMap(([field,key]): RawMetric[] => {
        if (row[field] == null) return []
        const cents = reportedNumber(row[field])
        return [[key,decimal(cents + 'e-2'),details]]
      })
    })
  }
}
