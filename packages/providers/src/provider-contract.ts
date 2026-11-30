import type {CapabilityKey,CapabilityReport,CapabilityState,MetricDefinition,ProviderContract} from '../../plugin-sdk/src/metric-definitions.ts'
import {validateMetricDefinition} from '../../plugin-sdk/src/metric-definitions.ts'
import type {CollectionPage,Manifest} from '../../plugin-sdk/src/types.ts'
import {findProvider,isPrimaryMetric} from './catalog.ts'
import {utcDailyVariableCostMetrics} from './forecast-sources.ts'
import {supplementalAdapters} from './supplemental-adapters.ts'

const billingDocs = 'https://developers.cloudflare.com/api/resources/billing/subresources/usage/methods/get_account_usage_v1/'
const analyticsDocs = 'https://developers.cloudflare.com/analytics/graphql-api/'
const inventoryDocs = 'https://developers.cloudflare.com/api/resources/d1/subresources/database/methods/list/'
const activityDocs = 'https://openrouter.ai/docs/api/api-reference/analytics/get-user-activity'
const databaseDocs = 'https://upstash.com/docs/devops/developer-api/redis/get_database'
const forecastMetrics = new Set<string>(utcDailyVariableCostMetrics)
// Grain and scope of each primary adapter that reads a historical partition.
// The registry test checks these declarations against executable history routes.
const primaryHistory: Readonly<Record<string,readonly ['daily'|'monthly',MetricDefinition['scope']]>> = {
  vercel:['daily','account'], sentry:['daily','project'], openai:['daily','account'], anthropic:['daily','account'],
  github:['daily','account'], neon:['daily','project'], turso:['daily','resource'], postmark:['daily','unknown'],
  bunny:['daily','account'], scaleway:['monthly','account'], algolia:['daily','unknown'], grafana:['monthly','account'],
  betterstack:['daily','account']
}
const priceMetrics = new Set(['betterstack.plan_price','betterstack.price_quantity'])
type Metric = Manifest['metrics'][number]
type States = Record<CapabilityKey,CapabilityState>

function unknownCapabilities(): States {
  return {billing:'unknown',usage:'unknown',quotas:'unknown',resources:'unknown',balance:'unknown',
    historicalUsage:'unknown',pricing:'unknown',nativeFocus:'unknown'}
}

type MetricMetadata = Pick<MetricDefinition,'grain'|'scope'|'aggregation'|'sourceDocsUrl'|'serviceKey'> &
  {history:boolean; semantic?:MetricDefinition['semantic']}

function metadata(provider: Manifest, metric: Metric): MetricMetadata {
  const key = metric.id.slice(provider.id.length + 1)
  const fallback: MetricMetadata = {serviceKey:provider.id,grain:'unknown',scope:'unknown',history:false,
    aggregation:metric.kind === 'period_total' || metric.kind === 'cost' ? 'none' : 'last',
    sourceDocsUrl:isPrimaryMetric(metric.id) && provider.docsUrl ? provider.docsUrl : null}
  if (provider.id === 'cloudflare') {
    const service = key.replace(/^daily_/,'').match(/^(workers_ai|workers|d1|r2|kv|vectorize|images|stream)_/)?.[1]
    const common = {...fallback,scope:'account' as const,serviceKey:service ?? provider.id}
    if (key === 'd1_storage') return {...common,scope:'resource',grain:'instant',sourceDocsUrl:inventoryDocs}
    if (key.includes('analytics')) return {...common,grain:'daily',aggregation:'sum',history:true,sourceDocsUrl:analyticsDocs}
    if (key.startsWith('daily_')) return {...common,grain:'daily',aggregation:'sum',history:true,sourceDocsUrl:billingDocs}
    return {...common,grain:'monthly',aggregation:'last',sourceDocsUrl:billingDocs}
  }
  if (provider.id === 'openrouter') {
    const daily = key.startsWith('daily_')
    return {...fallback,scope:'account',grain:daily ? 'daily' : 'instant',aggregation:daily ? 'sum' : 'last',
      ...(daily && metric.unit === 'money' ? {semantic:'money' as const} : {}),
      history:daily,sourceDocsUrl:daily ? activityDocs : provider.docsUrl}
  }
  if (provider.id === 'upstash') {
    const completed = key.startsWith('previous_day_')
    const grain = completed || key.startsWith('daily_') ? 'daily' : key.startsWith('monthly_') ? 'monthly' : 'instant'
    return {...fallback,scope:'resource',serviceKey:'redis',grain,aggregation:completed ? 'sum' : 'last',
      ...(metric.kind === 'period_total' && !completed ? {semantic:'cumulative' as const} : {}),
      history:completed,sourceDocsUrl:metric.kind === 'limit' ? databaseDocs : provider.docsUrl}
  }
  if (provider.id === 'vercel' || forecastMetrics.has(metric.id)) {
    return {...fallback,scope:metric.unit === 'units' ? 'resource' : 'account',grain:'daily',aggregation:'sum',
      ...(metric.unit === 'money' ? {semantic:'money' as const} : {}),history:true,sourceDocsUrl:provider.docsUrl}
  }
  const primary = primaryHistory[provider.id]
  if (primary && isPrimaryMetric(metric.id)) {
    const [grain,scope] = primary
    return {...fallback,grain,scope,history:true}
  }
  return fallback
}

function definition(provider: Manifest,metric: Metric): MetricDefinition {
  const {history,...meta} = metadata(provider,metric)
  const semantic = metric.kind === 'counter' ? 'cumulative' : metric.kind === 'period_total' ? 'delta' :
    metric.kind === 'cost' || metric.kind === 'balance' ? 'money' : metric.unit === 'percent' ? 'ratio' : 'gauge'
  const display = metric.kind === 'limit' ? 'quota' : metric.unit === 'money' ? 'currency' :
    metric.kind === 'gauge' || metric.kind === 'balance' ? 'gauge' : 'counter'
  const result: MetricDefinition = {key:metric.id,labelKey:metric.id,semantic,unit:metric.unit,display,...meta,
    capabilities:{history,forecast:forecastMetrics.has(metric.id),alert:metric.kind === 'cost'}}
  validateMetricDefinition(result)
  return result
}

const contracts = new Map<string,ProviderContract>()
export function findProviderContract(id: string): ProviderContract | undefined {
  const existing = contracts.get(id)
  if (existing) return existing
  const provider = findProvider(id)
  if (!provider) return undefined
  const capabilities: States = {...unknownCapabilities(),billing:'unsupported',usage:'unsupported',
    quotas:'unsupported',balance:'unsupported',historicalUsage:'unsupported'}
  const legacy = {cost:'billing',usage:'usage',quota:'quotas',balance:'balance'} as const
  for (const cap of provider.capabilities) {
    if (cap !== 'subscription') capabilities[legacy[cap]] = 'supported'
  }
  if (id === 'cloudflare' || id === 'upstash' || id === 'vercel') capabilities.resources = 'supported'
  if (provider.metrics.some(metric => priceMetrics.has(metric.id))) capabilities.pricing = 'supported'
  if (id === 'vercel') capabilities.nativeFocus = 'supported'
  if (id === 'cloudflare' || Object.hasOwn(primaryHistory,id) || supplementalAdapters.get(id)?.some(a => a.history)) {
    capabilities.historicalUsage = 'supported'
  }
  const contract: ProviderContract = {id,name:provider.name,sdkVersion:provider.sdkVersion,adapterVersion:provider.version,
    authMethods:provider.connections.map(method => method.kind),docsUrl:provider.docsUrl,capabilities,
    verification:id === 'cloudflare' ? 'beta' : 'experimental',
    verificationEvidence:id === 'cloudflare' ? [
      {feature:'billing',source:'billing',checkedAt:'2026-11-30',scope:'Account usage charges across two billing cycles',plan:null},
      {feature:'resources',source:'inventory',checkedAt:'2026-11-30',scope:'D1 database metadata',plan:null},
      {feature:'usage',source:'analytics',checkedAt:'2026-11-30',scope:'Account Workers, D1 and R2 analytics',plan:null}
    ] : [],metrics:provider.metrics.map(metric => definition(provider,metric))}
  contracts.set(id,contract)
  return contract
}

/** Evidence from a single collection. Only explicit source outcomes can classify an empty response. */
export function discoverConnectionCapabilities(id: string,page: CollectionPage,kind: 'snapshot'|'history' = 'snapshot'): CapabilityReport {
  const states = unknownCapabilities()
  const provider = findProvider(id)
  if (!provider || provider.synthetic) return states
  if (id === 'upstash' && page.resources !== undefined) states.resources = 'supported'
  if (page.resources !== undefined) states.resources = 'supported'
  if (id === 'cloudflare') {
    const sources: Readonly<Record<string,CapabilityKey>> = {inventory:'resources',analytics:'usage',billing:'billing'}
    for (const source of page.sources ?? []) {
      if (!Object.hasOwn(sources,source.id)) continue
      const capability = sources[source.id]!
      if (source.status !== 'unavailable') states[capability] = 'supported'
      else if (source.error === 'unauthorized') states[capability] = 'permission_required'
    }
  }
  for (const point of page.observations) {
    if (point.source !== 'api' || !provider.metrics.some(metric => metric.id === point.metricId && metric.kind === point.kind)) continue
    const key = point.kind === 'limit' ? 'quotas' : point.kind === 'balance' ? 'balance' : point.kind === 'cost' ? 'billing' : 'usage'
    states[key] = 'supported'
    if (point.coverage === 'resource') states.resources = 'supported'
    if (kind === 'history') states.historicalUsage = 'supported'
    if (priceMetrics.has(point.metricId)) states.pricing = 'supported'
    if (id === 'vercel') states.nativeFocus = 'supported'
  }
  return states
}
