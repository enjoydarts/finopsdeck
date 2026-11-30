import { decimal, instant, object, previousUtcDay, ProviderError } from '../../plugin-sdk/src/index.ts'
import type { Adapter, RawMetric, ReadContext } from './collectors.ts'
import { dimensionId, nonnegative } from './usage-quantities.ts'

const railwayMeasurements: Readonly<Record<string,string>> = {
  MEMORY_USAGE_GB:'daily_memory_gb_minutes',CPU_USAGE:'daily_vcpu_minutes',NETWORK_TX_GB:'daily_egress_gb',
  DISK_USAGE_GB:'daily_disk_gb_minutes',BACKUP_USAGE_GB:'daily_backup_gb_minutes'
}
function graphqlData(payload: Record<string,unknown>) {
  if (payload.errors !== undefined && (!Array.isArray(payload.errors) || payload.errors.length)) throw new ProviderError('invalid_response')
  return object(payload.data)
}

export const railwayDaily: Adapter = {
  path:'/graphql/v2',auth:'bearer',history:'day',
  graphql:{
    operationName:'WorkspaceUsage',variables:['workspaceId','timeFrom','timeTo'],
    query:`query WorkspaceUsage($workspaceId: String!, $timeFrom: DateTime!, $timeTo: DateTime!) {
      usage(workspaceId: $workspaceId, measurements: [MEMORY_USAGE_GB, CPU_USAGE, NETWORK_TX_GB, DISK_USAGE_GB, BACKUP_USAGE_GB],
        groupBy: [PROJECT_ID], startDate: $timeFrom, endDate: $timeTo, includeDeleted: true) {
        measurement value tags { projectId }
      }
    }`
  },
  decode(row,ctx) {
    const data = graphqlData(row).usage
    if (!Array.isArray(data)) throw new ProviderError('invalid_response')
    const seen = new Set<string>()
    return data.map((raw): RawMetric => {
      const entry = object(raw)
      const id = typeof entry.measurement === 'string' && railwayMeasurements[entry.measurement]
      if (!id) throw new ProviderError('invalid_response')
      const project = object(entry.tags).projectId
      const resourceId = project == null ? ctx.resourceId + '/unassigned' : dimensionId(ctx.resourceId,'project',project)
      if (seen.has(resourceId + ':' + id)) throw new ProviderError('invalid_response')
      seen.add(resourceId + ':' + id)
      return [id,nonnegative(entry.value),{...previousUtcDay(ctx.asOf),resourceId,coverage:'resource'}]
    })
  }
}
export const railwayAgent: Adapter = {
  path:'/graphql/v2',auth:'bearer',graphql:{operationName:'AgentUsage',variables:['workspaceId'],
    query:`query AgentUsage($workspaceId: String!) {
      agentUsage(workspaceId: $workspaceId) { totalUsedCents hardLimitCents softLimitCents usageRemaining billingPeriodEnd }
    }`},
  decode(row,ctx) {
    const agent = object(graphqlData(row).agentUsage)
    const resetAt = instant(agent.billingPeriodEnd)
    if (resetAt <= ctx.asOf) throw new ProviderError('invalid_response')
    const details = {currency:'USD',resetAt}
    const points: RawMetric[] = []
    for (const [field,id] of [['totalUsedCents','agent_spend'],['hardLimitCents','agent_hard_limit'],['softLimitCents','agent_soft_limit']] as const) {
      if (agent[field] == null) continue
      const cents = decimal(agent[field],true)
      if (field !== 'softLimitCents' || cents !== '0') points.push([id,decimal(cents + 'e-2'),details])
    }
    if (agent.usageRemaining != null) points.push(['agent_remaining_percent',decimal(nonnegative(agent.usageRemaining) + 'e2'),{resetAt}])
    return points
  }
}

const mistralDimensions = ['usage_type','billing_metric','billing_group']
export const mistralUsage: Adapter = {
  path:'/v1/admin/usage/query',auth:'x-api-key',history:'day',
  json(asOf) {
    const period = previousUtcDay(asOf)
    return {start:period.periodStart,end:period.periodEnd,group_by:mistralDimensions,include_aggregates:true,include_nb_api_calls:true,time_bucket:'day',limit:1000}
  },
  decode(row: Record<string,unknown>,ctx: ReadContext) {
    const period = previousUtcDay(ctx.asOf)
    const meta = object(row.metadata)
    const params = object(meta.query_params)
    if (instant(params.start) !== period.periodStart || instant(params.end) !== period.periodEnd || params.include_nb_api_calls !== true ||
        !Array.isArray(row.groups) || typeof meta.has_more !== 'boolean') throw new ProviderError('invalid_response')
    const points: RawMetric[] = [['daily_api_requests',object(row.aggregates).total_api_calls,period]]
    if (meta.has_more) return points // The API defines aggregates across the entire filtered report.
    const seen = new Set<string>()
    for (const raw of row.groups) {
      const group = object(raw)
      const resourceId = dimensionId('usage',...mistralDimensions.map(key => group[key] == null ? '-' : '+' + group[key]))
      if (seen.has(resourceId)) throw new ProviderError('invalid_response')
      seen.add(resourceId)
      const details = {...period,resourceId,coverage:'resource' as const}
      if (group.value != null) points.push(['daily_billing_quantity',group.value,details])
      if (group.nb_api_calls != null) points.push(['daily_billing_requests',group.nb_api_calls,details])
    }
    return points
  }
}
