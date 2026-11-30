import {
  createProviderHttp, decimal, instant, object, ProviderError, type CollectionPage,
  type CollectionSource, type Endpoint, type Manifest, type ProviderObservation
} from '../../plugin-sdk/src/index.ts'
import type { Adapter, RawMetric } from '../src/collectors.ts'
import { observations } from '../src/observations.ts'
import { dimensionId } from '../src/usage-quantities.ts'

const pageSize = 100
const invoicePageLimit = 5
export const linodeRequestBudget = invoicePageLimit + 2

const money = {currency:'USD'} as const
const accountKeys = ['account_balance','current_invoice_estimate']
const invoiceKeys = ['invoice_total','invoice_subtotal','invoice_tax']
const transferFields = [
  ['used','monthly_transfer_used_gb'],
  ['quota','monthly_transfer_quota_gb'],
  ['billable','monthly_transfer_billable_gb']
] as const

export const linodeAccount: Adapter = {
  path:'/v4/account',auth:'bearer',allowEmpty:true,
  decode(row) {
    const points: RawMetric[] = []
    if (row.balance != null) points.push(['account_balance',row.balance,money])
    if (row.balance_uninvoiced != null) points.push(['current_invoice_estimate',row.balance_uninvoiced,{...money,quality:'estimated'}])
    return points
  }
}

const linodeInvoices: Endpoint = {
  path:'/v4/account/invoices?page=1&page_size=' + pageSize,auth:'bearer',pageParameter:'page'
}
const linodeTransfer: Endpoint = {path:'/v4/account/transfer',auth:'bearer'}

async function readInvoices(http: ReturnType<typeof createProviderHttp>) {
  const entries: unknown[] = []
  let total: number | undefined
  for (let page = 1; page <= invoicePageLimit; page++) {
    const row = object(await http.get(page))
    const count = Number(decimal(row.results,true))
    const pages = Number(decimal(row.pages,true))
    total ??= count
    const expectedPages = Math.ceil(total / pageSize)
    if (decimal(row.page,true) !== String(page) || count !== total || total > pageSize * invoicePageLimit ||
        (pages !== expectedPages && !(total === 0 && pages === 1)) || !Array.isArray(row.data) ||
        row.data.length !== Math.min(pageSize,total - entries.length)) throw new ProviderError('invalid_response')
    entries.push(...row.data)
    if (entries.length === total) return entries
  }
  throw new ProviderError('invalid_response')
}

function invoiceMetrics(entries: unknown[], asOf: string): RawMetric[] {
  const seen = new Set<string>()
  return entries.flatMap((entry): RawMetric[] => {
    const row = object(entry)
    const resourceId = dimensionId('invoice',decimal(row.id,true))
    // The Linode API uses UTC for its offset-free timestamps.
    const date = typeof row.date === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?$/.test(row.date)
      ? row.date + 'Z' : row.date
    const issued = instant(date)
    if (issued > asOf || seen.has(resourceId)) throw new ProviderError('invalid_response')
    seen.add(resourceId)
    const details = {...money,resourceId,coverage:'resource' as const,providerUpdatedAt:issued,reportedDate:issued.slice(0,10)}
    const total = decimal(row.total)
    const points: RawMetric[] = [['invoice_total',total,{...details,costEvidence:{billedCost:total}}]]
    if (row.subtotal != null) points.push(['invoice_subtotal',row.subtotal,details])
    if (row.tax != null) points.push(['invoice_tax',row.tax,details])
    return points
  })
}

function transferMetrics(row: Record<string,unknown>): RawMetric[] {
  function pool(values: Record<string,unknown>,resourceId: string): RawMetric[] {
    return transferFields.flatMap(([field,key]): RawMetric[] =>
      values[field] == null ? [] : [[key,decimal(values[field],true),{resourceId}]])
  }
  const points = pool(row,'account')
  if (row.region_transfers == null) return points
  if (!Array.isArray(row.region_transfers)) throw new ProviderError('invalid_response')
  const seen = new Set<string>()
  for (const entry of row.region_transfers) {
    const region = object(entry)
    const resourceId = dimensionId('transfer-pool',region.id)
    if (seen.has(resourceId)) throw new ProviderError('invalid_response')
    seen.add(resourceId)
    points.push(...pool(region,resourceId))
  }
  return points
}

// Only the provider's account identifier is evidence of ownership. Billing contact fields are private.
function billingAccountId(value: unknown): string | undefined {
  return typeof value === 'string' && /^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{16}$/i.test(value)
    ? value.toLowerCase() : undefined
}

export async function collectLinodeSnapshot(manifest: Manifest, credentials: Record<string,string>, now: string,
  fetcher: typeof fetch, receivedAt?: () => string): Promise<CollectionPage> {
  if (linodeRequestBudget > manifest.jobs[0]!.maxRequests) throw new ProviderError('invalid_manifest')
  const base = {manifest,resourceId:'account'}
  const context = () => ({...base,asOf:receivedAt ? instant(receivedAt(),true) : now})
  const http = (endpoint: Endpoint) => createProviderHttp(manifest,endpoint,credentials,fetcher)
  const sources: CollectionSource[] = []
  const refreshMetricIds: string[] = []
  const errors: ProviderError[] = []
  let accountId: string | undefined

  const reports = [
    {endpoint:linodeAccount,keys:accountKeys,read:async () => {
      const row = object(await http(linodeAccount).get())
      const ctx = context()
      const metrics = linodeAccount.decode(row,ctx)
      const points = metrics.length ? observations(ctx,metrics) : []
      accountId = billingAccountId(row.euuid)
      return points
    }},
    {endpoint:linodeInvoices,keys:invoiceKeys,read:async () => {
      const rows = await readInvoices(http(linodeInvoices))
      const ctx = context()
      return rows.length ? observations(ctx,invoiceMetrics(rows,ctx.asOf)) : []
    }},
    {endpoint:linodeTransfer,keys:transferFields.map(([,key]) => key),read:async () => {
      const row = object(await http(linodeTransfer).get())
      const metrics = transferMetrics(row)
      return metrics.length ? observations(context(),metrics) : []
    }}
  ]
  const results = await Promise.allSettled(reports.map(report => report.read()))
  const points: ProviderObservation[] = []
  for (const [index,result] of results.entries()) {
    const {endpoint,keys} = reports[index]!
    const id = endpoint.path.split('?')[0]!
    if (result.status === 'fulfilled') {
      points.push(...result.value)
      refreshMetricIds.push(...keys.map(key => manifest.id + '.' + key))
      sources.push({id,status:result.value.length ? 'available' : 'no_data'})
      continue
    }
    const error = result.reason instanceof ProviderError ? result.reason : new ProviderError('upstream_error')
    sources.push({id,status:'unavailable',error:error.code})
    if (endpoint !== linodeTransfer || error.httpStatus !== 403) errors.push(error)
  }

  const retryAt = Math.max(0,...errors.map(error => error.retryAt ?? 0)) || undefined
  const error = errors.find(error => error.code === 'rate_limited') ??
    errors.find(error => error.code === 'upstream_error' || error.code === 'timeout') ?? errors[0]
  if (error && points.length === 0) {
    throw new ProviderError(error.code,retryAt,error.httpStatus,sources)
  }

  // All three requests use the same personal token. Keep invoice evidence when the account read is unavailable.
  const report = accountId === undefined ? points : points.map(point =>
    point.costEvidence ? {...point,costEvidence:{...point.costEvidence,billingAccountId:accountId}} : point)
  return {observations:report,sources,refreshMetricIds,...(error ? {error:error.code} : {}),...(retryAt ? {retryAt} : {})}
}
