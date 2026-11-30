import {
  combineDecimals, currency, decimal, instant, object, previousUtcDay, ProviderError, utcCalendarMonth
} from '../../plugin-sdk/src/index.ts'
import { previousUtcMonth } from '../../plugin-sdk/src/time.ts'
import type { RawMetric, ReadContext, SupplementalAdapter } from './collectors.ts'
import {
  bunnyBillingFields, bunnyNestedBillingFields, elevenLabsSubscriptionFields, neonProjectGaugeFields,
  neonProjectQuotaFields, neonProjectUsageFields, tursoOrganizationUsageFields,
  tursoPlanFields, upstashDailyFields, upstashLimitFields, upstashLiveFields, upstashMonthlyFields
} from './platform-metrics.ts'
import { hetznerHistory } from './hetzner-history.ts'
import { sentryExtraReports } from './report-adapters.ts'
import { cloudinaryHistory } from './usage-expansion-adapters.ts'
import { isUpstashCommandUpperBound } from '../upstash/limits.ts'
import { supabaseUsageReads } from '../supabase/adapter.ts'

type Details = NonNullable<RawMetric[2]>

function optionalFields(
  row: Record<string,unknown>, fields: readonly (readonly [string,string,...unknown[]])[], details?: Details
): RawMetric[] {
  return fields.flatMap(([field,id]): RawMetric[] => row[field] == null ? [] : [[id,row[field],details]])
}

export function neonProject(row: Record<string,unknown>, ctx: ReadContext): RawMetric[] {
  const project = object(row.project)
  if (typeof project.id !== 'string' || 'project/' + project.id !== ctx.resourceId) throw new ProviderError('invalid_response')
  let period: Details | undefined
  if (project.consumption_period_start != null && project.consumption_period_end != null) {
    const periodStart = instant(project.consumption_period_start)
    const periodEnd = instant(project.consumption_period_end)
    if (periodStart <= ctx.asOf && ctx.asOf < periodEnd) period = {periodStart,periodEnd,resetAt:periodEnd}
  }
  const metrics = [...optionalFields(project,neonProjectGaugeFields),...optionalFields(project,neonProjectUsageFields,period)]
  const quota = project.settings == null ? undefined : object(project.settings).quota
  if (quota != null) {
    for (const [key,value] of optionalFields(object(quota),neonProjectQuotaFields)) {
      const limit = decimal(value,true)
      // A zero project quota means unlimited.
      if (limit !== '0') metrics.push([key,limit,key === 'configured_branch_storage_limit_bytes' ? undefined : period])
    }
  }
  return metrics
}

export function upstashStats(row: Record<string,unknown>, ctx: ReadContext): RawMetric[] {
  const period = utcCalendarMonth(ctx.asOf)
  return [
    ...optionalFields(row,upstashDailyFields),
    ...optionalFields(row,upstashMonthlyFields.filter(([, ,unit]) => unit !== 'money'),period),
    ...optionalFields(row,upstashMonthlyFields.filter(([, ,unit]) => unit === 'money'),{...period,currency:'USD'}),
    ...optionalFields(row,upstashLiveFields),
    ...upstashGauges(row,ctx),
    ...upstashPastDay(row,ctx)
  ]
}

function upstashTimestamp(value: unknown): string {
  if (typeof value !== 'string') throw new ProviderError('invalid_response')
  return instant(value.replace(/^(\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d(?:\.\d{1,9})?) \+0000 UTC$/, '$1T$2Z'))
}

function upstashGauges(row: Record<string,unknown>,ctx: ReadContext): RawMetric[] {
  const from = new Date(Date.parse(ctx.asOf) - 3_600_000).toISOString()
  const fields = [['connection_count','connections'],['rest_conn_count','rest_connections'],['keyspace','keys']] as const
  return fields.flatMap(([field,id]): RawMetric[] => {
    const series = row[field]
    if (!Array.isArray(series)) return []
    let latest: {timestamp:string; value:string} | undefined
    for (const raw of series) {
      try {
        const point = object(raw)
        const timestamp = upstashTimestamp(point.x)
        if (timestamp < from || timestamp > ctx.asOf || (latest && timestamp <= latest.timestamp)) continue
        const value = decimal(point.y,true)
        if (!value.startsWith('-')) latest = {timestamp,value}
      } catch (cause) {
        if (!(cause instanceof ProviderError)) throw cause
      }
    }
    return latest ? [[id,latest.value,{providerUpdatedAt:latest.timestamp}]] : []
  })
}

const upstashPastDayFields = [['dailybilling','previous_day_cost'],['dailyrequests','previous_day_requests']] as const
function upstashPastDay(row: Record<string,unknown>, ctx: ReadContext): RawMetric[] {
  const period = previousUtcDay(ctx.asOf)
  return upstashPastDayFields.flatMap(([field,id]): RawMetric[] => {
    const series = row[field]
    if (series == null) return []
    if (!Array.isArray(series)) throw new ProviderError('invalid_response')
    let match: Record<string,unknown> | undefined
    for (const raw of series) {
      const point = object(raw)
      const timestamp = upstashTimestamp(point.x)
      if (timestamp < period.periodStart || timestamp >= period.periodEnd) continue
      if (match) throw new ProviderError('invalid_response')
      match = point
    }
    if (match?.y == null) return []
    return [[id,match.y,id === 'previous_day_cost' ? {...period,currency:'USD'} : period]]
  })
}

function upstashLimits(row: Record<string,unknown>, ctx: ReadContext): RawMetric[] {
  if (typeof row.database_id !== 'string' || 'redis/' + row.database_id !== ctx.resourceId) throw new ProviderError('invalid_response')
  // The API does not document a universal numeric sentinel. Require the same response
  // to identify a plan with unlimited monthly commands (https://upstash.com/pricing/redis).
  const requestLimit = row.db_request_limit == null ? null : decimal(row.db_request_limit, true)
  const payg = row.database_type === 'Pay as You Go' || row.type === 'payg'
  const upperBound = isUpstashCommandUpperBound('upstash.request_limit', requestLimit)
  const quotaLimitKind = upperBound ? (payg ? 'unlimited' : 'unknown') : 'finite'
  return [
    ...optionalFields(row,upstashLimitFields.filter(([field]) => field !== 'db_request_limit')),
    ...(requestLimit === null ? [] : [['request_limit', requestLimit, {quotaLimitKind}]] as const)
  ]
}

function shiftInteger(value: unknown, scale: number): string {
  return decimal(decimal(value,true) + 'e-' + scale)
}

const elevenInvoiceFields = [
  ['amount_due_cents','amount'], ['subtotal_cents','subtotal'], ['tax_cents','tax']
] as const

export function elevenlabsSubscription(row: Record<string,unknown>): RawMetric[] {
  const details: Details = {}
  if (row.next_character_count_reset_unix != null) {
    const resetMs = Number(decimal(row.next_character_count_reset_unix,true)) * 1000
    if (!Number.isSafeInteger(resetMs) || resetMs >= 253402300800000) throw new ProviderError('invalid_response')
    details.resetAt = new Date(resetMs).toISOString()
  }
  const used = decimal(row.character_count,true)
  const limit = decimal(row.character_limit,true)
  const remaining = combineDecimals(limit,used,'subtract')
  const metrics: RawMetric[] = [
    ['characters_used',used,details], ['character_limit',limit,details],
    ['characters_remaining',remaining.startsWith('-') ? '0' : remaining,details],
    ...optionalFields(row,elevenLabsSubscriptionFields)
  ]
  if (row.max_credit_limit_extension != null && row.max_credit_limit_extension !== 'unlimited') {
    metrics.push(['maximum_credit_overage',row.max_credit_limit_extension,details])
  }
  if (row.current_overage != null) {
    const overage = object(row.current_overage)
    metrics.push(['current_overage_cost',overage.amount,{...details,currency:currency(overage.currency)}])
  }
  if (row.currency == null) return metrics
  const code = currency(row.currency)
  if (row.next_invoice != null) {
    const invoice = object(row.next_invoice)
    for (const [field,suffix] of elevenInvoiceFields) {
      if (invoice[field] != null) metrics.push(['next_invoice_' + suffix,shiftInteger(invoice[field],2),{currency:code,quality:'estimated'}])
    }
  }
  if (row.open_invoices != null) {
    if (!Array.isArray(row.open_invoices)) throw new ProviderError('invalid_response')
    const invoices = row.open_invoices.map(object)
    for (const [field,suffix] of elevenInvoiceFields) {
      if (invoices.length && invoices.every(invoice => invoice[field] != null)) {
        const sum = invoices.reduce((total,invoice) => total + BigInt(decimal(invoice[field],true)),0n)
        metrics.push(['open_invoice_' + suffix,shiftInteger(sum.toString(),2),{currency:code}])
      }
    }
  }
  return metrics
}

function elevenCostRequest(asOf: string) {
  const period = previousUtcDay(asOf)
  return {
    start_time:Date.parse(period.periodStart), end_time:Date.parse(period.periodEnd), interval_seconds:86_400,
    group_by:['fiat_currency']
  }
}

function elevenCost(row: Record<string,unknown>, ctx: ReadContext): RawMetric[] {
  if (!Array.isArray(row.columns) || row.columns.some(column => typeof column !== 'string') ||
      new Set(row.columns).size !== row.columns.length || !Array.isArray(row.rows)) throw new ProviderError('invalid_response')
  const period = previousUtcDay(ctx.asOf)
  const cost = row.columns.indexOf('total_cost')
  const billed = row.columns.indexOf('total_charge_count')
  const currencyColumn = row.columns.indexOf('fiat_currency')
  if (cost < 0 || currencyColumn < 0) throw new ProviderError('invalid_response')
  const width = row.columns.length
  const codes = new Set<string>()
  return row.rows.flatMap((entry): RawMetric[] => {
    if (!Array.isArray(entry) || entry.length !== width) throw new ProviderError('invalid_response')
    const code = currency(entry[currencyColumn])
    if (codes.has(code)) throw new ProviderError('invalid_response')
    codes.add(code)
    return [
      ['daily_base_usage_cost',entry[cost],{...period,currency:code}],
      ...(billed >= 0 && entry[billed] != null ? [['daily_billed_quantity',entry[billed],{...period,resourceId:'account/' + code.toLowerCase(),coverage:'account'}]] as const : [])
    ]
  })
}

function elevenCreditRequest(asOf: string) {
  return {...elevenCostRequest(asOf),group_by:['product_type']}
}

function elevenCredits(row: Record<string,unknown>, ctx: ReadContext): RawMetric[] {
  if (!Array.isArray(row.columns) || !Array.isArray(row.column_units) || !Array.isArray(row.rows) ||
      row.columns.length !== row.column_units.length) throw new ProviderError('invalid_response')
  if (!row.rows.length) return []
  const product = row.columns.indexOf('product_type')
  const credits = row.column_units.indexOf('credits')
  if (product < 0 || credits < 0 || row.column_units.lastIndexOf('credits') !== credits) throw new ProviderError('invalid_response')
  const width = row.columns.length
  const period = previousUtcDay(ctx.asOf)
  const products = new Set<string>()
  return row.rows.flatMap((entry): RawMetric[] => {
    if (!Array.isArray(entry) || entry.length !== width) throw new ProviderError('invalid_response')
    const key = entry[product]
    if (typeof key !== 'string' || !/^[a-zA-Z0-9_-]{1,48}$/.test(key) || products.has(key)) throw new ProviderError('invalid_response')
    products.add(key)
    return entry[credits] == null ? [] : [['daily_credits_used',entry[credits],{...period,resourceId:'product/' + key,coverage:'resource'}]]
  })
}

function bunnyBilling(row: Record<string,unknown>, ctx: ReadContext): RawMetric[] {
  const period = utcCalendarMonth(ctx.asOf)
  const collected: RawMetric[] = []
  for (const [field,id,unit] of bunnyBillingFields) {
    if (row[field] == null) continue
    const details: Details = field.startsWith('Monthly') || field === 'ThisMonthCharges' ? {...period} : {}
    if (unit === 'money') details.currency = 'USD'
    collected.push([id,row[field],details])
  }
  for (const [field,id] of bunnyNestedBillingFields) {
    if (row[field] == null) continue
    const usage = object(row[field])
    if (usage.TotalUnits != null) collected.push([id,usage.TotalUnits,period])
  }
  return collected
}

function monthPieces(period: {periodStart: string}) {
  const [year,month] = period.periodStart.split('-')
  return {year,month:String(Number(month))}
}

function qdrantMonthRows(row: Record<string,unknown>) {
  if (row.nextPageToken !== undefined || row.next_page_token !== undefined) throw new ProviderError('invalid_response')
  if (row.items === undefined) return []
  if (!Array.isArray(row.items)) throw new ProviderError('invalid_response')
  return row.items.map(object)
}

function qdrantMillicents(row: Record<string,unknown>, camel: string, snake: string) {
  const raw = row[camel] === undefined ? row[snake] : row[camel]
  // Non-optional scalar zero can be omitted by the ProtoJSON encoder.
  const amount = BigInt(decimal(raw === undefined ? '0' : raw,true))
  if (amount > 9_223_372_036_854_775_807n) throw new ProviderError('invalid_response')
  return amount
}

function qdrantMonthly(row: Record<string,unknown>, ctx: ReadContext, historical = false): RawMetric[] {
  const period = historical ? previousUtcMonth(ctx.asOf) : utcCalendarMonth(ctx.asOf)
  const {year,month} = monthPieces(period)
  const matching = qdrantMonthRows(row).filter(item => decimal(item.year,true) === year && decimal(item.month,true) === month)
  if (matching.length > 1) throw new ProviderError('invalid_response')
  return matching.map(item => [
    'monthly_metered_cost',shiftInteger(qdrantMillicents(item,'amountMillicents','amount_millicents').toString(),5),
    {...period,currency:currency(item.currency),coverage:'account',costEvidence:{billingAccountId:ctx.resourceId.slice(8)}}
  ])
}

const qdrantCapacityFields = [
  ['cpu','cluster_cpu_capacity'], ['ram','cluster_ram_capacity_bytes'],
  ['disk','cluster_disk_capacity_bytes'], ['gpuRam','cluster_gpu_ram_capacity_bytes']
] as const

function qdrantCapacity(row: Record<string,unknown>): RawMetric[] {
  if (row.nodes === undefined) return []
  if (!Array.isArray(row.nodes)) throw new ProviderError('invalid_response')
  const nodes = row.nodes.map(object)
  const nodeIds = nodes.map(node => node.nodeId ?? node.node_id)
  if (nodeIds.some(id => typeof id !== 'string' || !id.trim()) || new Set(nodeIds).size !== nodeIds.length) {
    throw new ProviderError('invalid_response')
  }
  return qdrantCapacityFields.flatMap(([field,key]): RawMetric[] => {
    let value = '0'
    let measured = 0
    for (const node of nodes) {
      const metric = node[field] ?? (field === 'gpuRam' ? node.gpu_ram : undefined)
      if (metric == null) continue
      const total = object(object(metric).total)
      const unit = field === 'cpu' ? 'vcpu/core' : 'bytes'
      if (typeof total.unit !== 'string' || total.unit.toLowerCase() !== unit) throw new ProviderError('invalid_response')
      const capacity = decimal(total.value === undefined ? '0' : total.value,field !== 'cpu')
      if (capacity.startsWith('-')) throw new ProviderError('invalid_response')
      value = combineDecimals(value,capacity,'add')
      measured++
    }
    return measured && (field === 'gpuRam' || measured === nodes.length) ? [[key,value]] : []
  })
}

function qdrantBreakdown(row: Record<string,unknown>, ctx: ReadContext): RawMetric[] {
  const rows = qdrantMonthRows(row)
  if (rows.length > 1) throw new ProviderError('invalid_response')
  const [bucket] = rows
  if (!bucket) return []
  const period = previousUtcMonth(ctx.asOf)
  const {year,month} = monthPieces(period)
  if (decimal(bucket.year,true) !== year || decimal(bucket.month,true) !== month) throw new ProviderError('invalid_response')
  const totals = new Map<string,{gross: bigint,discount: bigint}>()
  const accountIds = new Set<string>()
  if (bucket.accounts !== undefined && !Array.isArray(bucket.accounts)) throw new ProviderError('invalid_response')
  for (const rawAccount of bucket.accounts ?? []) {
    const account = object(rawAccount)
    const id = account.accountId ?? account.account_id
    if (typeof id !== 'string' || !/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(id) ||
        accountIds.has(id.toLowerCase())) throw new ProviderError('invalid_response')
    accountIds.add(id.toLowerCase())
    for (const field of ['clusters','spaces'] as const) {
      const items = account[field]
      if (items === undefined) continue
      if (!Array.isArray(items)) throw new ProviderError('invalid_response')
      for (const raw of items) {
        const item = object(raw)
        const start = instant(item.startTime ?? item.start_time)
        const end = instant(item.endTime ?? item.end_time)
        if (start < period.periodStart || end > period.periodEnd || end <= start) throw new ProviderError('invalid_response')
        const code = currency(item.currency)
        const gross = qdrantMillicents(item,'amountMillicents','amount_millicents')
        const discount = qdrantMillicents(item,'discountAmountMillicents','discount_amount_millicents')
        if (discount > gross) throw new ProviderError('invalid_response')
        const aggregate = totals.get(code) ?? {gross:0n,discount:0n}
        aggregate.gross += gross
        aggregate.discount += discount
        totals.set(code,aggregate)
      }
    }
  }
  const result: RawMetric[] = []
  for (const [code,{gross,discount}] of totals) {
    const details = {...period,currency:code,coverage:'account'} as const
    result.push(
      ['monthly_gross_usage_cost',shiftInteger(gross.toString(),5),details],
      ['monthly_usage_discount',shiftInteger(discount.toString(),5),details],
      ['monthly_net_usage_cost',shiftInteger((gross - discount).toString(),5),details]
    )
  }
  // Credit drawdowns lack currency and may follow different contracts from the usage entries.
  return result
}

function tursoOrganizationUsage(row: Record<string,unknown>): RawMetric[] {
  return optionalFields(object(object(row.organization).usage),tursoOrganizationUsageFields)
}

function tursoPlans(row: Record<string,unknown>, ctx: ReadContext): RawMetric[] {
  if (!Array.isArray(row.plans)) throw new ProviderError('invalid_response')
  const names = new Set<string>()
  return row.plans.flatMap((raw): RawMetric[] => {
    const plan = object(raw)
    if (typeof plan.name !== 'string' || !/^[a-z0-9_-]{1,48}$/.test(plan.name) || names.has(plan.name)) {
      throw new ProviderError('invalid_response')
    }
    names.add(plan.name)
    const resourceId = ctx.resourceId + '/plan/' + plan.name
    return optionalFields(object(plan.quotas),tursoPlanFields,{resourceId,coverage:'resource'})
  })
}

function tursoInvoices(row: Record<string,unknown>, ctx: ReadContext, upcoming: boolean): RawMetric[] {
  if (!Array.isArray(row.invoices) || (upcoming && row.invoices.length > 1)) throw new ProviderError('invalid_response')
  if (upcoming) {
    if (!row.invoices.length) return []
    const invoice = object(row.invoices[0])
    return [['upcoming_invoice_amount',invoice.amount_due,{currency:'USD',quality:'estimated'}]]
  }
  let outstanding = '0'
  let anyOutstanding = false
  const invoiceNumbers = new Set<string>()
  const metrics: RawMetric[] = []
  for (const raw of row.invoices) {
    const invoice = object(raw)
    const number = invoice.invoice_number
    if (typeof number !== 'string' || !/^[A-Za-z0-9_-]{1,60}$/.test(number) || invoiceNumbers.has(number)) {
      throw new ProviderError('invalid_response')
    }
    invoiceNumbers.add(number)
    const amount = decimal(invoice.amount_due)
    metrics.push(['issued_invoice_amount',amount,{currency:'USD',resourceId:ctx.resourceId + '/invoice/' + number,coverage:'resource'}])
    if (invoice.paid_at == null) {
      outstanding = combineDecimals(outstanding,amount,'add')
      anyOutstanding = true
    }
  }
  if (anyOutstanding) metrics.push(['outstanding_invoice_amount',outstanding,{currency:'USD'}])
  return metrics
}

const falCostFields = [
  ['cost_total','cost'], ['cost_subtotal','subtotal'], ['cost_discount','discount']
] as const

function falDailyUsage(row: Record<string,unknown>, ctx: ReadContext, estimated: boolean): RawMetric[] {
  if (row.has_more !== false || row.next_cursor !== null) throw new ProviderError('invalid_response')
  const items = estimated ? row.summary : row.billing_events
  if (!Array.isArray(items)) throw new ProviderError('invalid_response')
  const period = previousUtcDay(ctx.asOf)
  const currencies = new Map<string,Map<string,string>>()
  const prefix = estimated ? 'daily_estimated_usage_' : 'daily_billed_usage_'
  for (const raw of items) {
    const entry = object(raw)
    const code = estimated ? currency(entry.currency) : 'USD'
    if (!estimated) {
      const timestamp = instant(entry.timestamp)
      if (timestamp < period.periodStart || timestamp >= period.periodEnd) throw new ProviderError('invalid_response')
    }
    const totals = currencies.get(code) ?? new Map<string,string>()
    for (const [field,id] of falCostFields) {
      const amount = decimal(entry[field])
      if (amount.startsWith('-')) throw new ProviderError('invalid_response')
      totals.set(id,combineDecimals(totals.get(id) ?? '0',amount,'add'))
    }
    currencies.set(code,totals)
  }
  const result: RawMetric[] = []
  for (const [code,values] of currencies) {
    for (const [id,value] of values) {
      result.push([prefix + id,value,{...period,currency:code,quality:estimated ? 'estimated' : 'actual'}])
    }
  }
  if (!estimated && items.length) result.push(['daily_billing_events',String(items.length),period])
  return result
}

const tursoResource = (credentials: Readonly<Record<string,string>>) => 'organization/' + credentials.organization
const qdrantAccount = (credentials: Readonly<Record<string,string>>) => 'account/' + credentials.accountUuid!.toLowerCase()
const qdrantCluster = (credentials: Readonly<Record<string,string>>) => 'cluster/' + credentials.clusterId!.toLowerCase()
const qdrantMetering = '/api/metering/v1/accounts/{accountUuid}'
const qdrantMonitoring = '/api/monitoring/v1/accounts/{accountUuid}/cluster/{clusterId}'

export const platformSupplemental = new Map<string, readonly SupplementalAdapter[]>([
  ['neon',[{path:'/api/v2/projects/{projectId}',auth:'bearer',decode:neonProject}]],
  ['upstash',[
    {path:'/v2/redis/database/{databaseId}?credentials=hide',auth:'basic',decode:upstashLimits},
    {path:'/v2/redis/stats/{databaseId}?period=7d',auth:'basic',history:'day',snapshot:false,decode:upstashPastDay}
  ]],
  ['elevenlabs',[
    {path:'/v1/workspace/analytics/usage',auth:'xi-api-key',history:'day',json:elevenCostRequest,decode:elevenCost},
    {path:'/v1/workspace/analytics/query/usage-by-product-over-time',auth:'xi-api-key',history:'day',snapshot:false,
      json:elevenCreditRequest,decode:elevenCredits}
  ]],
  ['bunny',[{path:'/billing',auth:'accesskey',decode:bunnyBilling}]],
  ['qdrant',[
    {path:qdrantMetering + '/meterings',auth:'qdrant',decode:qdrantMonthly,resourceId:qdrantAccount},
    {path:qdrantMetering + '/meterings',auth:'qdrant',history:'month',snapshot:false,decode:(row,ctx) => qdrantMonthly(row,ctx,true),resourceId:qdrantAccount},
    {path:qdrantMetering + '/usage-breakdown',auth:'qdrant',history:'month',window:'previous_utc_month_start_end_time',decode:qdrantBreakdown,resourceId:qdrantAccount},
    {path:qdrantMonitoring + '/summary-metrics',auth:'qdrant',decode:qdrantCapacity,resourceId:qdrantCluster}
  ]],
  ['turso',[
    {path:'/v1/organizations/{organization}/usage',auth:'bearer',decode:tursoOrganizationUsage,resourceId:tursoResource},
    {path:'/v1/organizations/{organization}/plans',auth:'bearer',decode:tursoPlans,resourceId:tursoResource},
    {path:'/v1/organizations/{organization}/invoices?type=issued',auth:'bearer',decode:(row,ctx) => tursoInvoices(row,ctx,false),resourceId:tursoResource},
    {path:'/v1/organizations/{organization}/invoices?type=upcoming',auth:'bearer',decode:(row,ctx) => tursoInvoices(row,ctx,true),resourceId:tursoResource}
  ]],
  ['fal',[
    {path:'/v1/models/usage?expand=summary&timeframe=day&bound_to_timeframe=false&limit=500',auth:'key',history:'day',
      window:'previous_utc_day_start_end',decode:(row,ctx) => falDailyUsage(row,ctx,true)},
    {path:'/v1/models/billing-events?limit=500',auth:'key',history:'day',
      window:'previous_utc_day_start_end',decode:(row,ctx) => falDailyUsage(row,ctx,false)}
  ]],
  ['sentry',sentryExtraReports],
  ['hetzner',[hetznerHistory]],
  ['supabase',supabaseUsageReads],
  ['cloudinary',[cloudinaryHistory]]
])
