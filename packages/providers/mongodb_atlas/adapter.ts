import {atlasPendingInvoicePath,createMongoAtlasBillingReader,decimal,instant,JsonNumber,object,previousUtcMonth,
  ProviderError,utcCalendarMonth,type CollectionPage,type Manifest} from '../../plugin-sdk/src/index.ts'
import {observations,type Adapter,type RawMetric,type ReadContext} from '../src/collectors.ts'

type Phase = 'pending' | 'issued'
type Period = ReturnType<typeof utcCalendarMonth>
const atlasId = /^[a-f0-9]{24}$/
const issuedStates = new Set(['CLOSED','FAILED','FORGIVEN','FREE','INVOICED','PAID','PREPAID'])
const pageSize = 20
const maxPages = 3
const maxDetails = 5
const retryableErrors = new Set(['rate_limited','timeout','upstream_error'])
const invalid = () => new ProviderError('invalid_response')

interface Invoice extends Period {
  id:string
  hasReportedEnd:boolean
  charge:bigint
  credit?:bigint
  lineItems:unknown
}

function cents(value:unknown):bigint {
  if (!(value instanceof JsonNumber) || !/^-?(?:0|[1-9]\d{0,18})$/.test(value.source)) throw invalid()
  const n = BigInt(value.source)
  if (n < -9223372036854775808n || n > 9223372036854775807n) throw invalid()
  return n
}

function dollars(value:bigint) {
  const digits = (value < 0n ? -value : value).toString().padStart(3,'0')
  return decimal((value < 0n ? '-' : '') + digits.slice(0,-2) + '.' + digits.slice(-2))
}

function decodeInvoice(row:Record<string,unknown>, org:string, phase:Phase, now:string):Invoice {
  if (row.orgId !== org || typeof row.id !== 'string' || !atlasId.test(row.id) || typeof row.statusName !== 'string' ||
    (phase === 'pending' ? row.statusName !== 'PENDING' : !issuedStates.has(row.statusName))) throw invalid()
  const periodStart = instant(row.startDate)
  // Open invoices may have no closing timestamp yet. The accrued value is known through this read.
  const periodEnd = phase === 'pending' && row.endDate == null ? now : instant(row.endDate)
  if (periodStart >= periodEnd || periodStart > now || (phase === 'issued' && periodEnd > now)) throw invalid()
  return {id:row.id,periodStart,periodEnd,hasReportedEnd:row.endDate != null,charge:cents(row.amountBilledCents),
    credit:row.creditsCents == null ? undefined : cents(row.creditsCents),lineItems:row.lineItems}
}

function invoicePage(value:unknown,phase:Phase) {
  const payload = object(value)
  const rows = payload.results
  if (!Array.isArray(rows) || (phase === 'issued' && rows.length > pageSize)) throw invalid()
  const links = payload.links ?? []
  if (!Array.isArray(links)) throw invalid()
  const relations = links.map(link => {
    const {rel,href} = object(link)
    if (typeof rel !== 'string' || typeof href !== 'string' || !rel || !href) throw invalid()
    return rel
  })
  const next = relations.includes('next')
  if (next && (phase === 'pending' || !rows.length)) throw invalid()
  const count = payload.totalCount === undefined ? undefined : cents(payload.totalCount)
  if (count !== undefined && (count < 0n || count > 2147483647n)) throw invalid()
  // Atlas estimates totalCount. A self link with no next relation identifies the last page.
  if (next || relations.includes('self')) return {rows,next}
  // The invoice schema allows links to be omitted. Confirm any nonempty issued page by reading the next page.
  return {rows,next:phase === 'issued' && rows.length > 0}
}

function decodeInvoices(rows:unknown[],org:string,phase:Phase,now:string,window?:Period) {
  const seen = new Set<string>()
  const invoices:Invoice[] = []
  for (const raw of rows) {
    const row = object(raw)
    if (row.orgId !== org || typeof row.id !== 'string' || !atlasId.test(row.id) || seen.has(row.id)) throw invalid()
    seen.add(row.id)
    // The generic list includes pending invoices. The dedicated pending endpoint is authoritative.
    if (phase === 'issued' && row.statusName === 'PENDING') continue
    const invoice = decodeInvoice(row,org,phase,now)
    if (window && (invoice.periodStart < window.periodStart || invoice.periodEnd > window.periodEnd)) throw invalid()
    invoices.push(invoice)
  }
  return invoices
}

function pendingInvoices(payload:unknown,org:string,now:string) {
  return decodeInvoices(invoicePage(payload,'pending').rows,org,'pending',now)
}

async function issuedInvoices(http:ReturnType<typeof createMongoAtlasBillingReader>,month:Period,org:string,now:string) {
  const rows:unknown[] = []
  for (let pageNum = 1; pageNum <= maxPages; pageNum++) {
    const response = await http.issued(month.periodStart.slice(0,10),month.periodEnd.slice(0,10),pageNum)
    const page = invoicePage(response,'issued')
    rows.push(...page.rows)
    if (!page.next) return {invoices:decodeInvoices(rows,org,'issued',now,month),pages:pageNum}
  }
  throw new ProviderError('response_too_large')
}

function invoicePeriod(invoices:Invoice[]):Period {
  // Multiple invoices can be issued for one cycle. Report their combined charges over the span actually covered.
  return {periodStart:invoices.map(row=>row.periodStart).sort()[0]!,periodEnd:invoices.map(row=>row.periodEnd).sort().at(-1)!}
}

function accountMetrics(invoices:Invoice[],org:string,phase:Phase):RawMetric[] {
  if (!invoices.length) return []
  const period = invoicePeriod(invoices)
  const details = {currency:'USD',...period,resourceId:'organization/'+org,coverage:'account'} as const
  const amount = dollars(invoices.reduce((sum,row) => sum + row.charge,0n))
  const costEvidence = {billingAccountId:org,
    ...(invoices.every(invoice=>invoice.hasReportedEnd) ? {billingPeriodEnd:period.periodEnd} : {})}
  const metrics:RawMetric[] = [[phase+'_charges',amount,{...details,costEvidence}]]
  if (invoices.every(row => row.credit !== undefined)) {
    metrics.push([phase+'_credits',dollars(invoices.reduce((sum,row) => sum + row.credit!,0n)),details])
  }
  return metrics
}

function resourceMetrics(invoices:Invoice[], phase:Phase):RawMetric[] {
  if (!invoices.length) return []
  const totals = new Map<string,Period & {charge:bigint}>()
  function add(id:string,value:bigint,invoice:Invoice) {
    const total = totals.get(id)
    if (!total) {
      totals.set(id,{charge:value,periodStart:invoice.periodStart,periodEnd:invoice.periodEnd})
      return
    }
    total.charge += value
    if (invoice.periodStart < total.periodStart) total.periodStart = invoice.periodStart
    if (invoice.periodEnd > total.periodEnd) total.periodEnd = invoice.periodEnd
  }
  for (const invoice of invoices) {
    if (!Array.isArray(invoice.lineItems)) throw invalid()
    for (const raw of invoice.lineItems) {
      const line = object(raw)
      if (line.groupId == null) continue // Organization-wide costs cannot be assigned to a project or a cluster.
      if (typeof line.groupId !== 'string' || !atlasId.test(line.groupId)) throw invalid()
      const charge = cents(line.totalPriceCents)
      add('project/'+line.groupId,charge,invoice)
      if (line.clusterName == null || line.clusterName === '') continue
      if (typeof line.clusterName !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9-]{0,127}$/.test(line.clusterName)) throw invalid()
      add('cluster/'+line.groupId+'/'+line.clusterName,charge,invoice)
    }
  }
  return Array.from(totals,([resourceId,{charge,...period}]) => [
    phase+(resourceId.startsWith('project/') ? '_project_charges' : '_cluster_charges'),dollars(charge),
    {currency:'USD',coverage:'resource',resourceId,...period}
  ])
}

export const mongodbAtlasAdapter:Adapter = {
  auth:'atlas-billing',path:atlasPendingInvoicePath,history:'month',
  resourceId:credentials=>'organization/'+credentials.organizationId,
  decode(payload,ctx) {
    const org = ctx.resourceId.slice('organization/'.length)
    if (!atlasId.test(org)) throw invalid()
    const invoices = pendingInvoices(payload,org,ctx.asOf)
    return [...accountMetrics(invoices,org,'pending'),...resourceMetrics(invoices,'pending')]
  }
}

export async function collectMongoAtlasBilling(manifest:Manifest,credentials:Record<string,string>,observedAt:string,
  fetcher:typeof fetch,date?:string):Promise<CollectionPage> {
  const now = instant(observedAt,true)
  const http = createMongoAtlasBillingReader(manifest,credentials,fetcher)
  const month = date === undefined ? previousUtcMonth(now) : utcCalendarMonth(instant(date+'T00:00:00Z',true))
  if (date !== undefined) {
    if (date !== new Date(Date.parse(month.periodEnd)-1).toISOString().slice(0,10)) return {observations:[]}
    if (month.periodEnd > now) throw new ProviderError('invalid_timestamp')
  }
  const org = credentials.organizationId!
  const ctx:ReadContext = {manifest,resourceId:'organization/'+org,asOf:now}
  const metrics:RawMetric[] = []
  const refreshed:string[] = []
  let error:ProviderError|undefined
  let retryAt = 0
  function recordError(cause:unknown) {
    if (!(cause instanceof ProviderError)) throw cause
    retryAt = Math.max(retryAt,cause.retryAt ?? 0)
    if (!error || cause.code === 'rate_limited' || (retryableErrors.has(cause.code) && !retryableErrors.has(error.code))) error = cause
  }
  function append(phase:Phase,part:'account'|'resources',values:RawMetric[]) {
    metrics.push(...values)
    const suffixes = part === 'account' ? ['charges','credits'] : ['project_charges','cluster_charges']
    refreshed.push(...suffixes.map(key=>manifest.id+'.'+phase+'_'+key))
  }

  if (date === undefined) {
    try {
      const pending = pendingInvoices(await http.pending(),org,now)
      append('pending','account',accountMetrics(pending,org,'pending'))
      append('pending','resources',resourceMetrics(pending,'pending'))
    } catch (cause) { recordError(cause) }
  }
  try {
    const {invoices:issued,pages} = await issuedInvoices(http,month,org,now)
    append('issued','account',accountMetrics(issued,org,'issued'))
    const detailBudget = manifest.jobs[0]!.maxRequests - 1 - Number(date === undefined) - pages
    if (issued.length > Math.min(maxDetails,detailBudget)) throw new ProviderError('response_too_large')
    const details:Invoice[] = []
    for (const invoice of issued) {
      const detail = decodeInvoice(object(await http.invoice(invoice.id)),org,'issued',now)
      if (detail.id !== invoice.id || detail.periodStart !== invoice.periodStart || detail.periodEnd !== invoice.periodEnd ||
        detail.charge !== invoice.charge) throw invalid()
      details.push(detail)
    }
    append('issued','resources',resourceMetrics(details,'issued'))
  } catch (cause) { recordError(cause) }
  if (error && !metrics.length) throw new ProviderError(error.code,retryAt || undefined,error.httpStatus)
  const points = metrics.length ? observations(ctx,metrics) : []
  const resources = new Map(points.filter(row=>row.coverage === 'resource').map(row=>[row.resourceId,
    {id:row.resourceId,name:row.resourceId.split('/').at(-1)!}]))
  return {observations:points,resources:[...resources.values()],refreshMetricIds:refreshed,
    sources:[{id:'billing',status:points.length ? 'available' : 'no_data'}],
    ...(error ? {error:error.code,retryAt:retryAt || undefined} : {})}
}
