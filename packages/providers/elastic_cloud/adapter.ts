import {
  combineDecimals,createProviderHttp,currency,decimal,instant,object,previousUtcDay,ProviderError,validateCredentials,
  type CollectionPage,type CollectionResource,type CollectionSource,type Manifest,type ProviderObservation
} from '../../plugin-sdk/src/index.ts'
import {observations,type Adapter,type RawMetric} from '../src/collectors.ts'
import {addValue,dimensionId,nonnegative} from '../src/usage-quantities.ts'

const historyPath = '/api/v1/billing/organization/{organizationId}/history'
const creditsPath = '/api/v1/billing/organization/{organizationId}/line_items'
const instancesPath = '/api/v2/billing/organizations/{organizationId}/costs/instances'
const dayMs = 86_400_000
const metricFamilies = {
  invoices:['paid_invoice_total'],
  consumption:['daily_consumption'],
  instances:['daily_instance_consumption','daily_sku_consumption'],
  prepaid_credits:['prepaid_quantity','prepaid_balance']
} as const

function rows(value:unknown) {
  if (!Array.isArray(value)) throw new ProviderError('invalid_response')
  return value.map(object)
}

function billingHistory(payload:Record<string,unknown>,organizationId:string) {
  const invoices = payload.invoices === undefined ? [] : rows(payload.invoices)
  for (const row of invoices) {
    if (row.organization_id !== organizationId) throw new ProviderError('invalid_response')
  }
  if (payload.statements !== undefined) {
    for (const row of rows(payload.statements)) {
      if (row.organization_id != null && row.organization_id !== organizationId) throw new ProviderError('invalid_response')
    }
  }
  return invoices
}

function dateBoundary(value:unknown) {
  return instant(typeof value === 'string' ? value + 'T00:00:00Z' : null)
}

function paidInvoices(invoices:Record<string,unknown>[],organizationId:string,date?:string): RawMetric[] {
  const metrics:RawMetric[] = []
  const seen = new Set<string>()
  for (const row of invoices) {
    if (typeof row.status !== 'string' || typeof row.type !== 'string') throw new ProviderError('invalid_response')
    if (row.type !== 'invoice' || row.status !== 'paid' || row.payment_metadata == null) continue
    const payment = object(row.payment_metadata)
    if (payment.currency == null || payment.amount == null) continue
    const reportedDate = dateBoundary(row.issue_date).slice(0,10)
    if (date !== undefined && date !== reportedDate) continue
    const periodStart = dateBoundary(row.period_start_date)
    const periodEnd = new Date(Date.parse(dateBoundary(row.period_end_date)) + dayMs).toISOString()
    if (periodEnd <= periodStart) throw new ProviderError('invalid_response')
    const cents = decimal(row.invoiced_amount_in_cents)
    if (cents.includes('.')) throw new ProviderError('invalid_response')
    const amount = decimal(payment.amount)
    // Require the payment to match the invoice amount. Only the payment currency is reported.
    if (decimal(cents + 'e-2') !== amount) continue
    const id = decimal(row.number,true)
    if (seen.has(id)) throw new ProviderError('invalid_response')
    seen.add(id)
    metrics.push(['paid_invoice_total',amount,{resourceId:'invoice/' + id,currency:currency(payment.currency),
      periodStart,periodEnd,reportedDate,
      costEvidence:{billingAccountId:organizationId,billingPeriodStart:periodStart,billingPeriodEnd:periodEnd}}])
  }
  return metrics
}

export const elasticCloudAdapter:Adapter = {
  path:historyPath,auth:'elastic-api-key',history:'day',
  resourceId:credentials => 'organization/' + credentials.organizationId,
  decode(payload,ctx) {
    const organizationId = ctx.resourceId.slice('organization/'.length)
    return paidInvoices(billingHistory(payload,organizationId),organizationId)
  }
}

interface Batch {
  metrics:RawMetric[]
  resources?:CollectionResource[]
}
type Day = ReturnType<typeof previousUtcDay> & {reportedDate:string;quality:'estimated'}

function allocations(payload:Record<string,unknown>,period:Day): Batch {
  const metrics:RawMetric[] = []
  const names = new Map<string,string>()
  const skuCosts = new Map<string,string>()
  // Elastic's billing integration accepts an absent or null instances list on an empty report.
  const instances = payload.instances == null && decimal(payload.total_ecu) === '0' ? [] : rows(payload.instances)
  for (const row of instances) {
    const instanceId = dimensionId('instance',row.type,row.id)
    if (names.has(instanceId) || (row.name != null && typeof row.name !== 'string')) throw new ProviderError('invalid_response')
    const name = row.name || String(row.id)
    names.set(instanceId,name)
    metrics.push(['daily_instance_consumption',row.total_ecu,{...period,resourceId:instanceId}])
    for (const item of rows(row.product_line_items)) {
      const skuId = dimensionId('sku',row.type,row.id,item.type,item.sku,item.unit)
      names.set(skuId,name + ' / ' + String(item.sku) + ' (' + String(item.unit) + ')')
      addValue(skuCosts,skuId,item.total_ecu)
    }
  }
  for (const [id,amount] of skuCosts) metrics.push(['daily_sku_consumption',amount,{...period,resourceId:id}])
  return {metrics,resources:Array.from(names,([id,name]) => ({id,name}))}
}

function prepaidCredits(payload:unknown): Batch {
  let quantity = '0'
  let balance = '0'
  let activeLines = 0
  for (const line of rows(payload)) {
    if (typeof line.active !== 'boolean' || typeof line.type !== 'string') throw new ProviderError('invalid_response')
    if (!line.active || line.type !== 'prepaid_consumption') continue
    quantity = combineDecimals(quantity,nonnegative(line.ecu_quantity),'add')
    balance = combineDecimals(balance,nonnegative(line.ecu_balance),'add')
    activeLines++
  }
  return {metrics:activeLines ? [['prepaid_quantity',quantity],['prepaid_balance',balance]] : []}
}

export async function collectElasticCloudBilling(
  manifest:Manifest,credentials:Record<string,string>,now:string,fetcher:typeof fetch,date?:string
): Promise<CollectionPage> {
  validateCredentials(manifest,credentials)
  const asOf = instant(now,true)
  const start = date === undefined ? previousUtcDay(asOf).periodStart : instant(date + 'T00:00:00Z',true)
  const end = new Date(Date.parse(start) + dayMs).toISOString()
  if (end > asOf) throw new ProviderError('invalid_timestamp')
  if (date !== undefined && date < '2021-01-01') return {observations:[]}
  const period:Day = {periodStart:start,periodEnd:end,reportedDate:start.slice(0,10),quality:'estimated'}
  const organizationId = credentials.organizationId!
  const ctx = {manifest,asOf,resourceId:'organization/' + organizationId}
  let remaining = manifest.jobs[0]!.maxRequests
  async function read(path:string) {
    if (remaining-- <= 0) throw new ProviderError('upstream_error')
    return createProviderHttp(manifest,{path,auth:'elastic-api-key'},credentials,fetcher,undefined,asOf).get()
  }

  // Unlike costs/instances, billing history is restricted to organization owners and billing admins.
  let invoices: ReturnType<typeof billingHistory>
  try {
    invoices = billingHistory(object(await read(historyPath)),organizationId)
  } catch (cause) {
    if (!(cause instanceof ProviderError)) throw cause
    throw new ProviderError(cause.code,cause.retryAt,cause.httpStatus,[{id:'billing_access',status:'unavailable',error:cause.code}])
  }
  const query = new URLSearchParams({from:start,to:end,include_names:'true'})
  const daily = read(instancesPath + '?' + query).then(object)

  async function report(id:keyof typeof metricFamilies,readBatch:() => Promise<Batch>) {
    try {
      const batch = await readBatch()
      const points = batch.metrics.length ? observations(ctx,batch.metrics) : []
      return {id,status:points.length ? 'available' : 'no_data',points,resources:batch.resources} as const
    } catch (cause) {
      if (!(cause instanceof ProviderError)) throw cause
      return {id,status:'unavailable',failure:cause,points:[] as ProviderObservation[]} as const
    }
  }

  const results = await Promise.all([
    report('invoices',async () => {
      const metrics = paidInvoices(invoices,organizationId,date)
      return {metrics,resources:metrics.map(([, ,details]) => {
        const id = details!.resourceId!
        return {id,name:'#' + id.slice('invoice/'.length)}
      })}
    }),
    report('consumption',async () => ({metrics:[['daily_consumption',(await daily).total_ecu,period]]})),
    report('instances',async () => allocations(await daily,period)),
    ...(date === undefined ? [report('prepaid_credits',async () => prepaidCredits(await read(creditsPath)))] : [])
  ])
  const sources:CollectionSource[] = results.map(({id,status,failure}) => ({id,status,...(failure ? {error:failure.code} : {})}))
  const failures = results.flatMap(({failure}) => failure ? [failure] : [])
  const error = failures.find(failure => failure.code === 'rate_limited') ??
    failures.find(failure => failure.code === 'timeout' ||
      (failure.code === 'upstream_error' && (failure.httpStatus === undefined || failure.httpStatus >= 500))) ??
    failures[0]
  const retryAt = Math.max(0,...failures.map(failure => failure.retryAt ?? 0))
  if (error && failures.length === results.length) throw new ProviderError(error.code,retryAt || undefined,error.httpStatus,sources)
  const inventory = results.filter(r => r.id === 'instances' || r.id === 'invoices')
  const resources = inventory.every(r => r.resources !== undefined) ? inventory.flatMap(r => r.resources ?? []) : undefined
  return {observations:results.flatMap(r => r.points),sources,...(error ? {error:error.code} : {}),...(retryAt ? {retryAt} : {}),
    ...(date === undefined ? {
      refreshMetricIds:results.flatMap(r => r.status === 'unavailable' ? [] : metricFamilies[r.id].map(key => manifest.id + '.' + key)),
      ...(resources === undefined ? {} : {resources})
    } : {})}
}
