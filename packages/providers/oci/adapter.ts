import { combineDecimals, createProviderHttp, currency, decimal, instant, JsonNumber, object, previousUtcDay, ProviderError,
  type CollectionPage, type Manifest } from '../../plugin-sdk/src/index.ts'
import { isOciTenancyOcid, OciPageLimit, ociUsagePath } from '../../plugin-sdk/src/oci-usage.ts'
import type { Adapter, RawMetric, ReadContext } from '../src/collectors.ts'
import { observations } from '../src/observations.ts'
import { dimensionId } from '../src/usage-quantities.ts'

type CostMetric = 'daily_cost' | 'daily_service_cost' | 'daily_resource_cost'
interface Total {
  metric: CostMetric
  resourceId: string
  currency: string
  value: string
  serviceName?: string
}

function sameBoundary(value: unknown, expected: string) {
  // instant() normalizes to milliseconds. Preserve the check on finer Oracle timestamp precision.
  return typeof value === 'string' && !/\.\d*[1-9]\d*(?:Z|[+-])/.test(value) && instant(value) === expected
}

function dimension(value: unknown): string | undefined {
  if (value == null || value === '') return undefined
  if (typeof value !== 'string' || !value.trim() || value !== value.trim()) throw new ProviderError('invalid_response')
  return value
}

function decode(payload: Record<string,unknown>, ctx: ReadContext, grouping?: 'currency'): RawMetric[] {
  const tenancyOcid = ctx.tenancyOcid ?? payload.tenancyOcid
  if (!isOciTenancyOcid(tenancyOcid) || !Array.isArray(payload.items) ||
      (payload.tenancyOcid !== undefined && payload.tenancyOcid !== tenancyOcid)) throw new ProviderError('invalid_response')
  const period = previousUtcDay(ctx.asOf)
  const totals = new Map<string,Total>()
  const rows = new Set<string>()

  function add(metric: CostMetric, resourceId: string, currency: string, value: string, serviceName?: string) {
    const key = JSON.stringify([metric,resourceId,currency])
    const total = totals.get(key)
    if (!total) {
      totals.set(key,{metric,resourceId,currency,value,serviceName})
    } else {
      total.value = combineDecimals(total.value,value,'add')
      if (total.serviceName !== serviceName) total.serviceName = undefined
    }
  }

  for (const item of payload.items) {
    const row = object(item)
    if (!sameBoundary(row.timeUsageStarted,period.periodStart) || !sameBoundary(row.timeUsageEnded,period.periodEnd) ||
        (row.isForecast != null && row.isForecast !== false) || !(row.computedAmount instanceof JsonNumber) ||
        (row.tenantId != null && row.tenantId !== '' && row.tenantId !== tenancyOcid)) throw new ProviderError('invalid_response')
    const unit = currency(row.currency)
    const value = decimal(row.computedAmount)
    const service = dimension(row.service)
    const resource = dimension(row.resourceId)
    if (grouping === 'currency' && (service || resource)) throw new ProviderError('invalid_response')
    const group = JSON.stringify([service,resource,unit])
    if (rows.has(group)) throw new ProviderError('invalid_response')
    rows.add(group)
    add('daily_cost','account',unit,value)
    if (service) add('daily_service_cost',dimensionId('service',service),unit,value,service)
    if (resource) add('daily_resource_cost',dimensionId('resource',resource),unit,value,service)
  }
  return Array.from(totals.values(),total => [total.metric,decimal(total.value),{
    ...period,resourceId:total.resourceId,coverage:total.metric === 'daily_cost' ? 'account' : 'resource',
    currency:total.currency,costEvidence:{billingAccountId:tenancyOcid,serviceName:total.serviceName}
  }])
}

export const ociUsageAdapter: Adapter = {auth:'oci-usage',path:ociUsagePath,history:'day',decode}

export async function collectOciUsage(manifest: Manifest, credentials: Record<string,string>, observedAt: string, reportTime: string,
  fetcher: typeof fetch, mode: 'snapshot' | 'history'): Promise<CollectionPage> {
  const job = manifest.jobs[0]!
  if (job.maxRequests < 2) throw new ProviderError('invalid_manifest')
  const ctx = {manifest,asOf:reportTime,resourceId:'account',tenancyOcid:credentials.tenancyOcid}
  async function read(grouping?: 'currency') {
    const maxRequests = grouping === 'currency' ? 1 : job.maxRequests - 1
    const budget = {...manifest,jobs:[{...job,maxRequests}]}
    const http = createProviderHttp(budget,{...ociUsageAdapter,ociGrouping:grouping},credentials,fetcher,undefined,reportTime)
    const metrics = decode(object(await http.get()),ctx,grouping)
    return metrics.length ? observations({...ctx,asOf:observedAt},metrics) : []
  }
  try {
    const points = await read()
    if (mode === 'history') return {observations:points}
    const resources = new Map(points.filter(point => point.coverage === 'resource').map(point => [point.resourceId,{
      id:point.resourceId,name:decodeURIComponent(point.resourceId.slice(point.resourceId.indexOf('/') + 1))
    }]))
    return {observations:points,resources:[...resources.values()]}
  } catch (cause) {
    if (!(cause instanceof OciPageLimit)) throw cause
    // Query Oracle for its independent total. A prefix of a detailed report cannot supply the account total.
    return {observations:await read('currency'),error:cause.code,refreshMetricIds:['oci.daily_cost']}
  }
}
