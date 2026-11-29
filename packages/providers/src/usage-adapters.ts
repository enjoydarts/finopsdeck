import { combineDecimals, decimal, instant, object, previousUtcDay, ProviderError } from '../../plugin-sdk/src/index.ts'
import type { Adapter, RawMetric, ReadContext } from './collectors.ts'

function single(value: unknown) {
  if (!Array.isArray(value) || value.length !== 1) throw new ProviderError('invalid_response')
  return object(value[0])
}

function github(report: Record<string,unknown>, ctx: ReadContext): RawMetric[] {
  const window = previousUtcDay(ctx.asOf)
  const day = new Date(window.periodStart)
  const period = object(report.timePeriod)
  if (typeof report.organization !== 'string' || 'organization/' + report.organization.toLowerCase() !== ctx.resourceId ||
      decimal(period.year,true) !== String(day.getUTCFullYear()) || decimal(period.month,true) !== String(day.getUTCMonth() + 1) ||
      decimal(period.day,true) !== String(day.getUTCDate()) || !Array.isArray(report.usageItems) || !report.usageItems.length) {
    throw new ProviderError('invalid_response')
  }
  let total = '0'
  for (const item of report.usageItems) {
    const row = object(item)
    if (row.unitType !== 'credits') throw new ProviderError('invalid_response')
    total = combineDecimals(total,decimal(row.netAmount),'add')
  }
  return [['daily_ai_credit_cost',total,{...window,currency:'USD'}]]
}

const transferMetrics = new Map([
  ['public_network_transfer_bytes','public_network_transfer'],
  ['private_network_transfer_bytes','private_network_transfer'],
  ['functions_egress_bytes','functions_egress']
])
function neon(report: Record<string,unknown>, ctx: ReadContext): RawMetric[] {
  const project = single(report.projects)
  const period = single(project.periods)
  const bucket = single(period.consumption)
  const window = previousUtcDay(ctx.asOf)
  if (typeof project.project_id !== 'string' || 'project/' + project.project_id !== ctx.resourceId || instant(bucket.timeframe_start) !== window.periodStart ||
      instant(bucket.timeframe_end) !== window.periodEnd || !Array.isArray(bucket.metrics)) throw new ProviderError('invalid_response')
  const values = new Map<string,unknown>()
  for (const entry of bucket.metrics) {
    const row = object(entry)
    if (typeof row.metric_name !== 'string' || !transferMetrics.has(row.metric_name) || values.has(row.metric_name)) {
      throw new ProviderError('invalid_response')
    }
    values.set(row.metric_name,row.value)
  }
  // The API can omit individual metrics. Emit only the ones that it actually measured.
  return [...transferMetrics].flatMap(([name,id]): RawMetric[] => values.has(name) ? [[id,values.get(name),window]] : [])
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
  ['github',{auth:'github',path:'/organizations/{organization}/settings/billing/ai_credit/usage',window:'previous_utc_day_parts',decode:github}],
  ['neon',{auth:'bearer',path:'/api/v2/consumption_history/v2/projects?granularity=daily&org_id={organizationId}&project_ids={projectId}&metrics=' +
    [...transferMetrics.keys()].join(','),window:'previous_utc_day_from_to',decode:neon}],
  ['mailgun',{auth:'mailgun',path:'/v5/accounts/limit/custom/monthly',
    decode(row) {
      if (row.period !== '1m') throw new ProviderError('invalid_response')
      return [['monthly_messages_sent',row.current],['monthly_custom_limit',row.limit]]
    }
  }],
  ['brevo',{auth:'brevo',path:'/v3/smtp/statistics/aggregatedReport?days=1',decode:brevo}]
]
