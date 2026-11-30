import { combineDecimals, decimal, instant, object, previousUtcDay, ProviderError } from '../../plugin-sdk/src/index.ts'
import { dimensionId } from './usage-quantities.ts'
import type { Adapter, RawMetric, ReadContext } from './collectors.ts'
import { neonConsumptionFields } from './platform-metrics.ts'

function single(value: unknown) {
  if (!Array.isArray(value) || value.length !== 1) throw new ProviderError('invalid_response')
  return object(value[0])
}

function githubRows(report: Record<string,unknown>, ctx: ReadContext) {
  const window = previousUtcDay(ctx.asOf)
  const day = new Date(window.periodStart)
  const period = object(report.timePeriod)
  if (typeof report.organization !== 'string' || 'organization/' + report.organization.toLowerCase() !== ctx.resourceId ||
      decimal(period.year,true) !== String(day.getUTCFullYear()) || decimal(period.month,true) !== String(day.getUTCMonth() + 1) ||
      decimal(period.day,true) !== String(day.getUTCDate()) || !Array.isArray(report.usageItems) || !report.usageItems.length) {
    throw new ProviderError('invalid_response')
  }
  return {rows:report.usageItems.map(object),window}
}
function github(report: Record<string,unknown>, ctx: ReadContext): RawMetric[] {
  const {rows,window} = githubRows(report,ctx)
  if (rows.some(row => row.unitType !== 'credits')) throw new ProviderError('invalid_response')
  return [
    ['netAmount','daily_ai_credit_cost'],['grossAmount','daily_ai_gross_amount'],['discountAmount','daily_ai_discount_amount'],
    ['grossQuantity','daily_ai_gross_credits'],['discountQuantity','daily_ai_discount_credits'],['netQuantity','daily_ai_net_credits']
  ].flatMap(([field,id]): RawMetric[] => {
    if (field !== 'netAmount' && rows.some(row => row[field!] == null)) return []
    const sum = rows.reduce((total,row) => combineDecimals(total,decimal(row[field!]),'add'),'0')
    return [[id!,sum,field!.endsWith('Amount') ? {...window,currency:'USD'} : window]]
  })
}
export function githubSummary(report: Record<string,unknown>, ctx: ReadContext): RawMetric[] {
  const {rows,window} = githubRows(report,ctx)
  const metrics: RawMetric[] = []
  const seen = new Set<string>()
  for (const row of rows) {
    const resourceId = dimensionId(ctx.resourceId,row.product,row.sku,row.unitType)
    if (seen.has(resourceId)) throw new ProviderError('invalid_response')
    seen.add(resourceId)
    const details = {...window,resourceId,coverage:'resource' as const}
    for (const kind of ['gross','discount','net']) {
      const amount = row[kind + 'Amount']
      const quantity = row[kind + 'Quantity']
      if (amount != null) metrics.push([kind === 'net' ? 'daily_net_cost' : 'daily_' + kind + '_amount',amount,{...details,currency:'USD'}])
      if (quantity != null) metrics.push(['daily_' + kind + '_quantity',quantity,details])
    }
  }
  return metrics
}

const neonMetrics = new Map<string,string>(neonConsumptionFields.map(([field,id]) => [field,id]))
export function neonProjectConsumption(project: Record<string,unknown>, ctx: ReadContext, allowEmpty = false): RawMetric[] {
  if (typeof project.project_id !== 'string' || 'project/' + project.project_id !== ctx.resourceId) throw new ProviderError('invalid_response')
  if (allowEmpty && Array.isArray(project.periods) && !project.periods.length) return []
  const period = single(project.periods)
  if (allowEmpty && Array.isArray(period.consumption) && !period.consumption.length) return []
  const bucket = single(period.consumption)
  const window = previousUtcDay(ctx.asOf)
  if (instant(bucket.timeframe_start) !== window.periodStart || instant(bucket.timeframe_end) !== window.periodEnd ||
    !Array.isArray(bucket.metrics)) throw new ProviderError('invalid_response')
  const values = new Map<string,unknown>()
  for (const entry of bucket.metrics) {
    const row = object(entry)
    if (typeof row.metric_name !== 'string' || !neonMetrics.has(row.metric_name) || values.has(row.metric_name)) {
      throw new ProviderError('invalid_response')
    }
    values.set(row.metric_name,row.value)
  }
  // The API can omit individual metrics. Emit only the ones that it actually measured.
  return [...neonMetrics].flatMap(([name,id]): RawMetric[] => values.has(name) ? [[id,values.get(name),window]] : [])
}

function neon(report: Record<string,unknown>, ctx: ReadContext): RawMetric[] {
  return neonProjectConsumption(single(report.projects),ctx)
}

function brevo(report: Record<string,unknown>, ctx: ReadContext): RawMetric[] {
  const range = typeof report.range === 'string' && /^(\d{4}-\d\d-\d\d)\|\1$/.exec(report.range)
  if (!range) throw new ProviderError('invalid_response')
  const day = instant(range[1] + 'T00:00:00Z').slice(0,10)
  const asOf = Date.parse(ctx.asOf)
  const earliestLocalDay = new Date(asOf - 12 * 3_600_000).toISOString().slice(0,10)
  const latestLocalDay = new Date(asOf + 14 * 3_600_000).toISOString().slice(0,10)
  if (day < earliestLocalDay || day > latestLocalDay) throw new ProviderError('invalid_response')
  // The endpoint identifies a local report date without a time-zone offset.
  const result: RawMetric[] = []
  if (report.requests !== undefined) result.push(['today_requests',report.requests])
  if (report.delivered !== undefined) result.push(['today_delivered',report.delivered])
  return result
}

export const waveAdapters: [string,Adapter][] = [
  ['github',{auth:'github',path:'/organizations/{organization}/settings/billing/ai_credit/usage',window:'previous_utc_day_parts',history:'day',decode:github}],
  ['neon',{auth:'bearer',path:'/api/v2/consumption_history/v2/projects?granularity=daily&org_id={organizationId}&project_ids={projectId}&metrics=' +
    [...neonMetrics.keys()].join(','),window:'previous_utc_day_from_to',history:'day',decode:neon}],
  ['mailgun',{auth:'mailgun',path:'/v5/accounts/limit/custom/monthly',
    decode(row) {
      if (row.period !== '1m') throw new ProviderError('invalid_response')
      return [['monthly_messages_sent',row.current],['monthly_custom_limit',row.limit]]
    }
  }],
  ['brevo',{auth:'brevo',path:'/v3/smtp/statistics/aggregatedReport?days=1',decode:brevo}]
]
