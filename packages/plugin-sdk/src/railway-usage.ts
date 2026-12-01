/** Railway pages by project ID, with at most 50 projects per GraphQL request. */
export const railwayUsageMeters = ['MEMORY_USAGE_GB','CPU_USAGE','NETWORK_TX_GB','DISK_USAGE_GB','BACKUP_USAGE_GB'] as const
export const railwayServiceMaxPages = 3
const railwayServiceQuery = `query WorkspaceServiceUsage($workspaceId: String!, $timeFrom: DateTime!, $timeTo: DateTime!, $after: String) {
  workspace(workspaceId: $workspaceId) { id }
  projectServiceUsage(workspaceId: $workspaceId, startDate: $timeFrom, endDate: $timeTo,
    measurements: [${railwayUsageMeters.join(', ')}], includeDeleted: true, first: 50, after: $after) {
    usage { measurement value tags { projectId serviceId } }
    pageInfo { hasNextPage endCursor }
  }
}`
export function isRailwayProjectCursor(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value)
}

export const railwayAgentMeters = ['AGENT_SPEND_USD','AGENT_INPUT_TOKENS','AGENT_OUTPUT_TOKENS','AGENT_CACHE_READ_TOKENS','AGENT_CACHE_WRITE_TOKENS'] as const
const workspaceVariables = ['workspaceId'] as const
const dayVariables = ['workspaceId','timeFrom','timeTo'] as const
const workspaceArgs = '$workspaceId: String!'
const dayArgs = workspaceArgs+', $timeFrom: DateTime!, $timeTo: DateTime!'
const workspaceSelection = 'workspace(workspaceId: $workspaceId) { id }'
const periodSelection = 'workspace(workspaceId: $workspaceId) { id customer { billingPeriod { start end } } }'
const dayFilter = 'workspaceId: $workspaceId, startDate: $timeFrom, endDate: $timeTo, includeDeleted: true'
const meters = railwayUsageMeters.join(', ')

export const railwayOperations = {
  WorkspaceUsageContext:{operationName:'WorkspaceUsageContext',variables:workspaceVariables,query:`query WorkspaceUsageContext(${workspaceArgs}) {
    workspace(workspaceId: $workspaceId) { id customer {
      currentUsage billingPeriod { start end } usageLimit { hardLimit softLimit }
      isTrialing trialDaysRemaining spendCommitment { minSpendAmountCents }
    } }
  }`},
  WorkspaceUsage:{operationName:'WorkspaceUsage',variables:dayVariables,query:`query WorkspaceUsage(${dayArgs}) {
    ${workspaceSelection}
    usage(${dayFilter}, measurements: [${meters}], groupBy: [PROJECT_ID]) { measurement value tags { projectId } }
  }`},
  AgentUsage:{operationName:'AgentUsage',variables:workspaceVariables,query:`query AgentUsage(${workspaceArgs}) {
    ${workspaceSelection}
    agentUsage(workspaceId: $workspaceId) { totalUsedCents hardLimitCents softLimitCents usageRemaining billingPeriodEnd }
  }`},
  WorkspaceAgentDaily:{operationName:'WorkspaceAgentDaily',variables:dayVariables,query:`query WorkspaceAgentDaily(${dayArgs}) {
    ${workspaceSelection}
    usage(${dayFilter}, measurements: [${railwayAgentMeters.join(', ')}], groupBy: []) { measurement value }
  }`},
  WorkspaceEstimatedUsage:{operationName:'WorkspaceEstimatedUsage',variables:workspaceVariables,query:`query WorkspaceEstimatedUsage(${workspaceArgs}) {
    ${periodSelection}
    estimatedUsage(workspaceId: $workspaceId, measurements: [${meters}], includeDeleted: true) { projectId measurement estimatedValue }
  }`},
  WorkspaceServiceUsage:{operationName:'WorkspaceServiceUsage',variables:dayVariables,query:railwayServiceQuery}
} as const
