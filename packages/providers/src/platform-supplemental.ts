import {bunnyBilling} from '../bunny/adapter.ts'
import {
  combineDecimals, currency, decimal, instant, object, previousUtcDay, ProviderError, utcCalendarMonth
} from '../../plugin-sdk/src/index.ts'
import { previousUtcMonth } from '../../plugin-sdk/src/time.ts'
import type { RawMetric, ReadContext, SupplementalAdapter } from './collectors.ts'
import {
  neonProjectGaugeFields,
  neonProjectQuotaFields, neonProjectUsageFields, upstashDailyFields, upstashLimitFields, upstashLiveFields, upstashMonthlyFields
} from './platform-metrics.ts'
import { hetznerHistory } from './hetzner-history.ts'
import { sentryExtraReports } from './report-adapters.ts'
import { cloudinaryHistory } from './usage-expansion-adapters.ts'
import {falReports} from '../fal/adapter.ts'
import {tursoReports} from '../turso/adapter.ts'
import {neonExactInstant} from './neon-time.ts'
import {elevenlabsSupplementalAdapters} from '../elevenlabs/adapter.ts'
import { isUpstashCommandUpperBound } from '../upstash/limits.ts'
import { supabaseUsageReads } from '../supabase/adapter.ts'

type Details = NonNullable<RawMetric[2]>

function optionalFields(
  row: Record<string,unknown>, fields: readonly (readonly [string,string,...unknown[]])[], details?: Details
): RawMetric[] {
  return fields.flatMap(([field,id]): RawMetric[] => row[field] == null ? [] : [[id,row[field],details]])
}

const neonDeprecatedStorageKeys = new Set(['current_synthetic_storage_bytes','billing_period_storage_byte_hours'])
export const neonDeprecatedStorageMetrics = [...neonDeprecatedStorageKeys].map(key=>'neon.' + key)
const neonSnapshotGauges = neonProjectGaugeFields.filter(([,key])=>!neonDeprecatedStorageKeys.has(key))
const neonSnapshotUsage = neonProjectUsageFields.filter(([,key])=>!neonDeprecatedStorageKeys.has(key))

export function neonProject(row: Record<string,unknown>, ctx: ReadContext): RawMetric[] {
  const project = object(row.project)
  if (typeof project.id !== 'string' || 'project/' + project.id !== ctx.resourceId) throw new ProviderError('invalid_response')
  let period: Details | undefined
  if (project.consumption_period_start != null && project.consumption_period_end != null) {
    const periodStart = neonExactInstant(project.consumption_period_start)
    const periodEnd = neonExactInstant(project.consumption_period_end)
    const observed = ctx.asOf.slice(0,-1)
    if (periodStart.slice(0,-1) <= observed && observed < periodEnd.slice(0,-1)) period = {periodStart,periodEnd,resetAt:periodEnd}
  }
  // The current project schema returns zero for the retired storage fields regardless of usage.
  const metrics = [...optionalFields(project,neonSnapshotGauges),...optionalFields(project,neonSnapshotUsage,period)]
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
  ['elevenlabs',elevenlabsSupplementalAdapters],
  ['bunny',[bunnyBilling]],
  ['qdrant',[
    {path:qdrantMetering + '/meterings',auth:'qdrant',decode:qdrantMonthly,resourceId:qdrantAccount},
    {path:qdrantMetering + '/meterings',auth:'qdrant',history:'month',snapshot:false,decode:(row,ctx) => qdrantMonthly(row,ctx,true),resourceId:qdrantAccount},
    {path:qdrantMetering + '/usage-breakdown',auth:'qdrant',history:'month',window:'previous_utc_month_start_end_time',decode:qdrantBreakdown,resourceId:qdrantAccount},
    {path:qdrantMonitoring + '/summary-metrics',auth:'qdrant',decode:qdrantCapacity,resourceId:qdrantCluster}
  ]],
  ['turso',tursoReports],
  ['fal',falReports],
  ['sentry',sentryExtraReports],
  ['hetzner',[hetznerHistory]],
  ['supabase',supabaseUsageReads],
  ['cloudinary',[cloudinaryHistory]]
])
