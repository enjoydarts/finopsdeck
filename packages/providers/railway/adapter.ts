import {decimal,instant,JsonNumber,object,previousUtcDay,ProviderError} from '../../plugin-sdk/src/index.ts'
import {isRailwayProjectCursor,railwayServiceMaxPages,railwayOperations} from '../../plugin-sdk/src/railway-usage.ts'
import type {Adapter,RawMetric,ReadContext} from '../src/collectors.ts'
import {dimensionId} from '../src/usage-quantities.ts'
import {agentMeters,resourceMeters} from './metrics.ts'

const base = {path:'/graphql/v2',auth:'bearer',resourceId:(c:Readonly<Record<string,string>>)=>'workspace/'+c.workspaceId!.toLowerCase()} as const
export const railwayMaxSnapshotRequests = 5 + railwayServiceMaxPages

function invalid(): never { throw new ProviderError('invalid_response') }

function graphqlData(row:Record<string,unknown>) {
  if (row.errors !== undefined) {
    if (!Array.isArray(row.errors)) return invalid()
    if (row.errors.length) {
      const errors = row.errors.map(object)
      if (errors.some(e=>e.message === 'Not Authorized')) throw new ProviderError('unauthorized',undefined,403)
      if (errors.some(e=>e.extensions && object(e.extensions).code === 'INTERNAL_SERVER_ERROR')) throw new ProviderError('upstream_error')
      return invalid()
    }
  }
  return object(row.data)
}
function workspaceData(row:Record<string,unknown>,ctx:ReadContext) {
  const data = graphqlData(row)
  const workspace = object(data.workspace)
  if (typeof workspace.id !== 'string' || 'workspace/'+workspace.id.toLowerCase() !== ctx.resourceId) return invalid()
  return {data,workspace,workspaceId:workspace.id.toLowerCase()}
}
function periodFor(customer:Record<string,unknown>,asOf:string) {
  const period = object(customer.billingPeriod)
  const periodStart = instant(period.start)
  const periodEnd = instant(period.end)
  if (asOf < periodStart || asOf >= periodEnd) return invalid()
  return {periodStart,periodEnd}
}
function quantity(raw:unknown,whole=false) {
  if (!(raw instanceof JsonNumber)) return invalid()
  const value = decimal(raw,whole)
  if (value.startsWith('-')) return invalid()
  return value
}
function cents(raw:unknown) { return decimal(quantity(raw,true)+'e-2') }

export const railwayWorkspace:Adapter = {
  ...base,source:'railway-workspace',
  graphql:railwayOperations.WorkspaceUsageContext,
  refreshMetrics:['current_period_resource_cost','compute_hard_limit','compute_soft_limit','trial_days_remaining','spend_commitment_minimum'],
  decode(row,ctx) {
    const {workspace,workspaceId} = workspaceData(row,ctx)
    const customer = object(workspace.customer)
    const details = {...periodFor(customer,ctx.asOf),currency:'USD',coverage:'account' as const}
    const result:RawMetric[] = [['current_period_resource_cost',quantity(customer.currentUsage),
      {...details,costEvidence:{billingAccountId:workspaceId}}]]
    if (customer.usageLimit === undefined || customer.spendCommitment === undefined) return invalid()
    if (customer.usageLimit !== null) {
      const limits = object(customer.usageLimit)
      for (const [field,id] of [['hardLimit','compute_hard_limit'],['softLimit','compute_soft_limit']] as const) {
        if (limits[field] === undefined) return invalid()
        if (limits[field] === null) continue
        const limit = quantity(limits[field],true)
        if (limit !== '0') result.push([id,limit,details])
      }
    }
    if (typeof customer.isTrialing !== 'boolean') return invalid()
    if (customer.isTrialing) result.push(['trial_days_remaining',quantity(customer.trialDaysRemaining,true)])
    if (customer.spendCommitment != null) result.push(['spend_commitment_minimum',cents(object(customer.spendCommitment).minSpendAmountCents),{currency:'USD'}])
    return result
  }
}

function rows(raw:unknown):unknown[] { return Array.isArray(raw) ? raw : invalid() }
function resourceMeter(value:unknown) {
  if (typeof value !== 'string' || !Object.hasOwn(resourceMeters,value)) return invalid()
  return resourceMeters[value as keyof typeof resourceMeters][0]
}
function tagResource(parent:string,kind:'project'|'service',tag:unknown) {
  if (tag === null) return parent+'/'+(kind === 'project' ? 'unassigned' : 'unassigned-service')
  if (typeof tag !== 'string' || tag.length > 128 || !tag.isWellFormed()) return invalid()
  return dimensionId(parent,kind,tag)
}
function meterPoints(raw:unknown,ctx:ReadContext,service:boolean,seen:Set<string>):RawMetric[] {
  return rows(raw).map(item=>{
    const entry = object(item)
    const tags = object(entry.tags)
    const project = tagResource(ctx.resourceId,'project',tags.projectId)
    const resourceId = service ? tagResource(project,'service',tags.serviceId) : project
    const key = (service ? 'daily_service_' : 'daily_')+resourceMeter(entry.measurement)
    const unique = resourceId+'|'+key
    if (seen.has(unique)) return invalid()
    seen.add(unique)
    return [key,quantity(entry.value),{...previousUtcDay(ctx.asOf),coverage:'resource',resourceId}]
  })
}
export const railwayProject:Adapter = {
  ...base,source:'railway-project-usage',history:'day',allowEmpty:true,
  graphql:railwayOperations.WorkspaceUsage,
  refreshMetrics:Object.values(resourceMeters).map(([id])=>'daily_'+id),
  decode(row,ctx) { return meterPoints(workspaceData(row,ctx).data.usage,ctx,false,new Set()) }
}
function servicePage(data:Record<string,unknown>) {
  const page = object(data.projectServiceUsage)
  const info = object(page.pageInfo)
  if (typeof info.hasNextPage !== 'boolean' || !(info.endCursor === null || isRailwayProjectCursor(info.endCursor)) ||
      info.hasNextPage && !info.endCursor) return invalid()
  const usage = rows(page.usage)
  const projects = new Set(usage.map(row=>object(object(row).tags).projectId))
  if (projects.size > 50) return invalid()
  return {usage,projects,cursor:info.hasNextPage ? info.endCursor as string : undefined}
}
export const railwayService:Adapter = {
  ...base,source:'railway-service-usage',history:'day',allowEmpty:true,pageParameter:'cursor',
  graphql:railwayOperations.WorkspaceServiceUsage,
  refreshMetrics:Object.values(resourceMeters).map(([id])=>'daily_service_'+id),
  pagination:{maxRequests:railwayServiceMaxPages,async read(http) {
    const pages:Record<string,unknown>[] = []
    const seen = new Set<string>()
    let cursor:string|undefined
    for (let i=0;i<railwayServiceMaxPages;i++) {
      const row = object(await http.get(cursor))
      pages.push(row)
      cursor = servicePage(graphqlData(row)).cursor
      if (!cursor) return {pages}
      if (seen.has(cursor)) return invalid()
      seen.add(cursor)
    }
    return invalid()
  }},
  decode(row,ctx) {
    const seen = new Set<string>()
    const seenProjects = new Set<unknown>()
    return rows(row.pages).flatMap(raw=>{
      const page = servicePage(workspaceData(object(raw),ctx).data)
      for (const project of page.projects) {
        if (seenProjects.has(project)) return invalid()
        seenProjects.add(project)
      }
      return meterPoints(page.usage,ctx,true,seen)
    })
  }
}

export const railwayAgent:Adapter = {
  ...base,source:'railway-agent',
  graphql:railwayOperations.AgentUsage,
  refreshMetrics:['agent_spend','agent_hard_limit','agent_soft_limit','agent_remaining_percent'],
  decode(row,ctx) {
    const agent = object(workspaceData(row,ctx).data.agentUsage)
    const resetAt = instant(agent.billingPeriodEnd)
    if (resetAt <= ctx.asOf) return invalid()
    const details = {currency:'USD',resetAt}
    const result:RawMetric[] = [['agent_spend',cents(agent.totalUsedCents),details]]
    for (const [field,id] of [['hardLimitCents','agent_hard_limit'],['softLimitCents','agent_soft_limit']] as const) {
      if (agent[field] === undefined) return invalid()
      if (agent[field] === null) continue
      const amount = cents(agent[field])
      if (field !== 'softLimitCents' || amount !== '0') result.push([id,amount,details])
    }
    if (agent.usageRemaining === undefined) return invalid()
    if (agent.usageRemaining !== null) {
      const share = quantity(agent.usageRemaining)
      if (share !== '1' && share !== '0' && !share.startsWith('0.')) return invalid()
      result.push(['agent_remaining_percent',decimal(share+'e2'),{resetAt}])
    }
    return result
  }
}
export const railwayAgentDaily:Adapter = {
  ...base,source:'railway-agent-daily',history:'day',allowEmpty:true,
  graphql:railwayOperations.WorkspaceAgentDaily,
  refreshMetrics:Object.values(agentMeters),
  decode(row,ctx) {
    const seen = new Set<string>()
    const period = previousUtcDay(ctx.asOf)
    return rows(workspaceData(row,ctx).data.usage).map(raw=>{
      const entry = object(raw)
      const meter = entry.measurement
      if (typeof meter !== 'string' || !Object.hasOwn(agentMeters,meter) || seen.has(meter)) return invalid()
      seen.add(meter)
      const spend = meter === 'AGENT_SPEND_USD'
      return [agentMeters[meter as keyof typeof agentMeters],quantity(entry.value,!spend),{...period,...(spend ? {currency:'USD'} : {})}]
    })
  }
}
export const railwayEstimated:Adapter = {
  ...base,source:'railway-estimated-usage',allowEmpty:true,
  graphql:railwayOperations.WorkspaceEstimatedUsage,
  refreshMetrics:Object.values(resourceMeters).map(([id])=>'estimated_'+id),
  decode(row,ctx) {
    const {data,workspace} = workspaceData(row,ctx)
    const period = periodFor(object(workspace.customer),ctx.asOf)
    const seen = new Set<string>()
    return rows(data.estimatedUsage).map(raw=>{
      const entry = object(raw)
      if (entry.projectId == null) return invalid()
      const resourceId = tagResource(ctx.resourceId,'project',entry.projectId)
      const key = 'estimated_'+resourceMeter(entry.measurement)
      const unique = resourceId+'|'+key
      if (seen.has(unique)) return invalid()
      seen.add(unique)
      return [key,quantity(entry.estimatedValue),{...period,resourceId,coverage:'resource',quality:'estimated'}]
    })
  }
}
export const railwayReports = [railwayProject,railwayService,railwayAgent,railwayAgentDaily,railwayEstimated] as const
