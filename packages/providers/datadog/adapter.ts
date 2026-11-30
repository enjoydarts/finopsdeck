import {
  combineDecimals, createProviderHttp, currency, decimal, instant, JsonNumber, object, previousUtcMonth,
  ProviderError, utcCalendarMonth, validateCredentials,
  type CollectionPage, type CollectionSource, type Manifest, type ProviderObservation
} from '../../plugin-sdk/src/index.ts'
import {observations, type Adapter, type RawMetric} from '../src/collectors.ts'
import {dimensionId} from '../src/usage-quantities.ts'

export {datadogOrigins} from '../../plugin-sdk/src/datadog-sites.ts'
export {datadogConnectionGuide} from './connection-guide.ts'

const base = '/api/v2/usage/'
type Endpoint = 'historical_cost' | 'estimated_cost' | 'projected_cost'
type Metric = Endpoint | 'historical_org_cost' | 'historical_product_cost'
type Period = ReturnType<typeof utcCalendarMonth>
type Row = Record<string,unknown>

function rowsOf(payload: Row, route: Endpoint, period: Period, subOrgs = false): Row[] {
  if (!Array.isArray(payload.data) || (!subOrgs && payload.data.length > 1)) throw new ProviderError('invalid_response')
  return payload.data.map(item => {
    const row = object(item)
    const attr = object(row.attributes)
    if (row.type !== (route === 'projected_cost' ? 'projected_cost' : 'cost_by_org') ||
        instant(attr.date).slice(0,7) !== period.periodStart.slice(0,7)) throw new ProviderError('invalid_response')
    return attr
  })
}

function amount(value: unknown) {
  if (!(value instanceof JsonNumber)) throw new ProviderError('invalid_response')
  return decimal(value)
}

function identifier(value: unknown) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(value)) throw new ProviderError('invalid_response')
  return value
}

function accountTotal(rows: Row[], route: Endpoint, period: Period, unit?: string, account?: string): RawMetric[] {
  const value = rows[0]?.[route === 'projected_cost' ? 'projected_total_cost' : 'total_cost']
  if (value == null) return []
  if (!unit) throw new ProviderError('invalid_credentials')
  return [[route,amount(value),{...period,currency:currency(unit),quality:route === 'historical_cost' ? 'actual' : 'estimated',
    resourceId:'account',coverage:'account',costEvidence:{billingAccountId:account}}]]
}

function productCharges(summary: Row[], period: Period, unit: string, account?: string): RawMetric[] {
  const lines = summary[0]?.charges
  if (lines == null) return []
  if (!Array.isArray(lines)) throw new ProviderError('invalid_response')
  const totals = new Map<string,{name:string; value:string | null}>()
  for (const line of lines) {
    const {product_name:name,charge_type:type,cost} = object(line)
    if (typeof name !== 'string') throw new ProviderError('invalid_response')
    const key = dimensionId('product',name,type)
    const prev = totals.get(key)
    // Datadog can return multiple charges of one type. Keep provider totals separate from components.
    const value = cost == null || prev?.value === null ? null : combineDecimals(prev?.value ?? '0',amount(cost),'add')
    totals.set(key,{name,value})
  }
  return Array.from(totals).flatMap(([id,{name,value}]):RawMetric[] => value === null ? [] : [
    ['historical_product_cost',value,{...period,currency:unit,coverage:'resource',resourceId:id,
      costEvidence:{billingAccountId:account,serviceName:name}}]
  ])
}

export const datadogAdapter: Adapter = {
  auth:'datadog',path:base + 'projected_cost?view=summary',history:'month',
  decode(payload,ctx) {
    const period = utcCalendarMonth(ctx.asOf)
    return accountTotal(rowsOf(payload,'projected_cost',period),'projected_cost',period,ctx.billingCurrency)
  }
}

export async function collectDatadogBilling(
  manifest: Manifest, credentials: Record<string,string>, now: string, fetcher: typeof fetch, date?: string
): Promise<CollectionPage> {
  validateCredentials(manifest,credentials)
  const asOf = instant(now,true)
  const unit = currency(credentials.billingCurrency)
  const current = utcCalendarMonth(asOf)
  let historical = previousUtcMonth(asOf)
  if (date !== undefined) {
    const day = instant(date + 'T00:00:00Z',true)
    const end = new Date(Date.parse(day) + 86_400_000).toISOString()
    if (end > asOf) throw new ProviderError('invalid_timestamp')
    const oldest = new Date(current.periodStart)
    oldest.setUTCMonth(oldest.getUTCMonth() - 14)
    if (end.slice(8,10) !== '01' || day < oldest.toISOString()) return {observations:[]}
    historical = utcCalendarMonth(day)
  } else if (asOf.slice(8,10) < '16') {
    historical = previousUtcMonth(historical.periodStart)
  }

  const ctx = {manifest,asOf,resourceId:'account'}
  const points: ProviderObservation[] = []
  const sources: CollectionSource[] = []
  const names = new Map<string,string>()
  let accountId: string | undefined
  let parentOrg: string | undefined
  let remaining = manifest.jobs[0]!.maxRequests
  let retryAt = 0
  async function read(route: Endpoint, period: Period, subOrgs = false) {
    if (remaining-- <= 0) throw new ProviderError('upstream_error')
    const params = new URLSearchParams({view:subOrgs ? 'sub-org' : 'summary'})
    if (route !== 'projected_cost') {
      const month = period.periodStart.slice(0,7)
      params.set('start_month',month)
      params.set('end_month',month)
    }
    const http = createProviderHttp(manifest,{auth:'datadog',path:base + route + '?' + params},credentials,fetcher,undefined,asOf)
    const rows = rowsOf(object(await http.get()),route,period,subOrgs)
    const accountIds = new Set(rows.filter(row => row.account_public_id != null).map(row => identifier(row.account_public_id)))
    if (accountId) accountIds.add(accountId)
    if (accountIds.size > 1) throw new ProviderError('invalid_response')
    if (!subOrgs && rows[0]?.public_id != null) {
      const org = identifier(rows[0].public_id)
      if (parentOrg && parentOrg !== org) throw new ProviderError('invalid_response')
      parentOrg = org
    }
    accountId = accountIds.values().next().value
    return rows
  }
  // The summary's organization ID remains stable even when the API omits its optional account ID.
  function billingAccount() {
    const id = parentOrg ?? accountId
    return id ? credentials.site + '/' + id : undefined
  }
  async function collect(metric: Metric, get: () => Promise<RawMetric[]>) {
    try {
      const raw = await get()
      if (raw.length) points.push(...observations(ctx,raw))
      sources.push({id:metric,status:raw.length ? 'available' : 'no_data'})
    } catch (cause) {
      if (!(cause instanceof ProviderError)) throw cause
      sources.push({id:metric,status:'unavailable',error:cause.code})
      retryAt = Math.max(retryAt,cause.retryAt ?? 0)
    }
  }

  const summary = read('historical_cost',historical)
  await collect('historical_cost',async () => accountTotal(await summary,'historical_cost',historical,unit,billingAccount()))
  await collect('historical_product_cost',async () => productCharges(await summary,historical,unit,billingAccount()))
  await collect('historical_org_cost',async () => {
    const rows = await read('historical_cost',historical,true)
    const seen = new Set<string>()
    const raw: RawMetric[] = []
    for (const row of rows) {
      const org = identifier(row.public_id)
      if (seen.has(org)) throw new ProviderError('invalid_response')
      seen.add(org)
      if (row.total_cost == null) continue
      const resourceId = dimensionId('sub-org',org)
      if (typeof row.org_name === 'string' && row.org_name.trim() && row.org_name.length <= 512 && !/[\x00-\x1f\x7f]/.test(row.org_name)) {
        names.set(resourceId,row.org_name)
      }
      raw.push(['historical_org_cost',amount(row.total_cost),{...historical,currency:unit,coverage:'resource',resourceId,
        costEvidence:{billingAccountId:billingAccount()}}])
    }
    return raw
  })
  if (date === undefined) {
    for (const route of ['estimated_cost','projected_cost'] as const) {
      await collect(route,async () => accountTotal(await read(route,current),route,current,unit,billingAccount()))
    }
  }
  const error = sources.find(source => source.error)?.error
  if (error && sources.every(source => source.status === 'unavailable')) throw new ProviderError(error,retryAt || undefined)
  const resources = points.filter(p => p.coverage === 'resource').map(({resourceId:id}) =>
    ({id,name:names.get(id) ?? id.split('/').slice(1).map(decodeURIComponent).join(' / ')}))
  return {observations:points,sources,...(error ? {error} : {}),...(retryAt ? {retryAt} : {}),
    ...(date === undefined ? {resources,refreshMetricIds:sources.filter(s => s.status !== 'unavailable').map(s => 'datadog.' + s.id)} : {})}
}
