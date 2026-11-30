import {Amounts, invoiceTotals, issuedInvoices, orgPath, pathId, rows, type Invoice, type Period} from './invoices.ts'
import {
  combineDecimals, createProviderHttp, currency, decimal, instant, object, previousUtcMonth, ProviderError, utcCalendarMonth,
  validateCredentials, type CollectionPage, type CollectionSource, type Manifest, type ProviderObservation
} from '../../plugin-sdk/src/index.ts'
import {observations, type RawMetric, type ReadContext} from '../src/collectors.ts'
import {dimensionId} from '../src/usage-quantities.ts'

export {aivenAdapter} from './invoices.ts'
export {aivenConnectionGuide} from './guide.ts'

const marketplaceMethods = new Set(['aws_subscription','azure_subscription','gcp_subscription'])
type Read = (path:string) => Promise<Record<string,unknown>>

async function invoiceDetails(read:Read,invoices:Invoice[],organizationId:string) {
  const totals = new Amounts()
  const bucket = (invoice:Invoice) => JSON.stringify([invoice.currency,invoice.periodStart,invoice.periodEnd])
  const unavailable = new Set(invoices.filter(invoice => invoice.downloadOnly).map(bucket))
  for (const invoice of invoices) {
    // Sibling invoices can include the same projects. Omitting one would understate their allocations.
    if (unavailable.has(bucket(invoice))) continue
    const payload = await read('invoice/' + invoice.id + '/lines')
    if (payload.next != null) throw new ProviderError('invalid_response')
    for (const line of rows(payload.lines)) {
      const amount = decimal(line.total)
      const lineCurrency = line.currency == null ? invoice.currency : currency(line.currency)
      if (lineCurrency !== invoice.currency) throw new ProviderError('invalid_response')
      if (line.project_id == null) continue
      totals.add('invoice_project_cost',dimensionId('project',line.project_id),invoice,lineCurrency,amount)
      if (line.service_id != null) {
        totals.add('invoice_service_cost',dimensionId('service',line.project_id,line.service_id),invoice,lineCurrency,amount)
      }
    }
  }
  return totals.metrics(organizationId)
}

async function billingGroups(read:Read,organizationId:string) {
  const groups = new Map<string,boolean>()
  const cursors = new Set<string>()
  const params = new URLSearchParams({limit:'30'})
  while (true) {
    const page = await read('billing-groups?' + params)
    const items = rows(page.billing_groups)
    if (items.length > 30) throw new ProviderError('invalid_response')
    for (const item of items) {
      const id = pathId(item.billing_group_id)
      if (groups.has(id) || item.organization_id !== organizationId) throw new ProviderError('invalid_response')
      const method = item.payment_method == null ? undefined : object(item.payment_method).payment_method_type
      groups.set(id,typeof method === 'string' && marketplaceMethods.has(method))
    }
    if (page.next == null) return groups
    if (typeof page.next !== 'string' || !/^[\x21-\x7e]{1,1024}$/.test(page.next) || !items.length || cursors.has(page.next)) {
      throw new ProviderError('invalid_response')
    }
    cursors.add(page.next)
    params.set('cursor',page.next)
  }
}

async function marketplace(read:Read,organizationId:string,period:Period,current:boolean) {
  if (period.periodStart < '2024-10-01') return []
  const totals = new Amounts()
  const groups = await billingGroups(read,organizationId)
  for (const [id,onMarketplace] of groups) {
    // A group can change payment method. Its present method cannot exclude historical marketplace charges.
    const payload = await read('billing-group/' + id + '/fee-breakdown?since=' + period.periodStart.slice(0,10))
    if (payload.next != null || payload.billing_group_id !== id ||
      instant(payload.period_begin) !== period.periodStart || instant(payload.period_end) !== period.periodEnd) {
      throw new ProviderError('invalid_response')
    }
    const amount = decimal(payload.total_charges_usd)
    const projects = rows(payload.project_charges)
    const other = rows(payload.non_project_charges)
    if (amount === '0' && !projects.length && !other.length && !(current && onMarketplace)) continue
    let groupSum = other.reduce((sum,item) => combineDecimals(sum,decimal(item.item_price_usd),'add'),'0')
    const seenProjects = new Set<string>()
    for (const project of projects) {
      const projectId = dimensionId('project',project.project_name)
      if (seenProjects.has(projectId)) throw new ProviderError('invalid_response')
      seenProjects.add(projectId)
      const projectAmount = decimal(project.total_project_charges_usd)
      let serviceSum = '0'
      for (const service of rows(project.service_charges)) {
        const serviceAmount = decimal(service.item_price_usd)
        serviceSum = combineDecimals(serviceSum,serviceAmount,'add')
        if (service.service_name != null) {
          totals.add('marketplace_service_cost',dimensionId('service',project.project_name,service.service_name),period,'USD',serviceAmount)
        }
      }
      if (decimal(serviceSum) !== projectAmount) throw new ProviderError('invalid_response')
      totals.add('marketplace_project_cost',projectId,period,'USD',projectAmount)
      groupSum = combineDecimals(groupSum,projectAmount,'add')
    }
    if (decimal(groupSum) !== amount) throw new ProviderError('invalid_response')
    totals.add('marketplace_cost','organization/' + organizationId,period,'USD',amount)
  }
  return totals.metrics(organizationId)
}

export async function collectAivenBilling(manifest:Manifest,credentials:Record<string,string>,now:string,fetcher:typeof fetch,date?:string): Promise<CollectionPage> {
  validateCredentials(manifest,credentials)
  const asOf = instant(now,true)
  const organizationId = credentials.organizationId!
  let feePeriod = utcCalendarMonth(asOf)
  let invoicePeriod = previousUtcMonth(asOf)
  if (date !== undefined) {
    const start = instant(date + 'T00:00:00Z',true)
    const end = new Date(Date.parse(start) + 86_400_000).toISOString()
    if (end > asOf) throw new ProviderError('invalid_timestamp')
    if (end.slice(8,10) !== '01') return {observations:[]}
    invoicePeriod = feePeriod = utcCalendarMonth(start)
  }

  let remaining = manifest.jobs[0]!.maxRequests
  const read:Read = async path => {
    if (remaining <= 0) throw new ProviderError('response_too_large')
    --remaining
    return object(await createProviderHttp(manifest,{path:orgPath + path,auth:'aivenv1'},credentials,fetcher,undefined,asOf).get())
  }
  const ctx: ReadContext = {manifest,asOf,resourceId:'organization/' + organizationId}
  const points: ProviderObservation[] = []
  const sources: CollectionSource[] = []
  let retryAt = 0
  let throttled: ProviderError | undefined
  let transient: ProviderError | undefined
  let firstFailure: ProviderError | undefined
  async function collectSource(id:string,collect:() => Promise<RawMetric[]>) {
    try {
      if (throttled) throw throttled
      const raw = await collect()
      if (raw.length) points.push(...observations(ctx,raw))
      sources.push({id,status:raw.length ? 'available' : 'no_data'})
    } catch (cause) {
      if (!(cause instanceof ProviderError)) throw cause
      sources.push({id,status:'unavailable',error:cause.code})
      firstFailure ??= cause
      if (cause.code === 'rate_limited') throttled = cause
      if (cause.code === 'timeout' || (cause.code === 'upstream_error' && (cause.httpStatus === undefined || cause.httpStatus >= 500))) {
        transient ??= cause
      }
      if (cause.retryAt) retryAt = Math.max(retryAt,cause.retryAt)
    }
  }

  let invoices: Invoice[] = []
  await collectSource('invoices',async () => {
    const lastDay = new Date(Date.parse(invoicePeriod.periodEnd) - 1).toISOString().slice(0,10)
    const params = new URLSearchParams({starting_date:invoicePeriod.periodStart.slice(0,10),ending_date:lastDay})
    invoices = issuedInvoices(await read('invoices?' + params),organizationId,invoicePeriod)
    return invoiceTotals(invoices,organizationId)
  })
  await collectSource('marketplace',() => marketplace(read,organizationId,feePeriod,date === undefined))
  if (sources[0]?.status !== 'unavailable') await collectSource('invoice_lines',() => invoiceDetails(read,invoices,organizationId))
  const failure = throttled ?? transient ?? firstFailure
  if (failure && !points.length) throw new ProviderError(failure.code,retryAt || undefined,failure.httpStatus,sources)
  const resources = new Map(points.filter(point => point.coverage === 'resource').map(({resourceId}) =>
    [resourceId,{id:resourceId,name:resourceId.split('/').slice(1).map(decodeURIComponent).join(' / ')}]))
  const sourceMetrics: Record<string,string[]> = {
    invoices:['invoice_total'],invoice_lines:['invoice_project_cost','invoice_service_cost'],
    marketplace:['marketplace_cost','marketplace_project_cost','marketplace_service_cost']
  }
  const refreshMetricIds = sources.filter(source => source.status !== 'unavailable')
    .flatMap(source => sourceMetrics[source.id]!.map(id => 'aiven.' + id))
  return {observations:points,sources,resources:[...resources.values()],refreshMetricIds,
    ...(failure ? {error:failure.code} : {}),...(retryAt ? {retryAt} : {})}
}
