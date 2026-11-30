import { createProviderHttp, object, ProviderError, validateCredentials,
  type CollectionPage, type CollectionSource, type Manifest } from '../../plugin-sdk/src/index.ts'
import { observations, type Adapter } from '../src/collectors.ts'
import { githubAiMetricIds, githubAiUsageAdapter, githubBudgetMetricIds, githubBudgetPage, githubBudgetsAdapter,
  githubMaxBudgetPages, githubSummaryMetricIds, githubUsageSummaryAdapter } from './billing.ts'

const usageReports = [
  {id:'ai_credit_usage',adapter:githubAiUsageAdapter,metricIds:githubAiMetricIds},
  {id:'usage_summary',adapter:githubUsageSummaryAdapter,metricIds:githubSummaryMetricIds}
]
const budgetReport = {id:'budgets',adapter:githubBudgetsAdapter,metricIds:githubBudgetMetricIds}

async function readBudgets(http: {get(page: number): Promise<unknown>}) {
  const budgets: unknown[] = []
  let total: number | undefined
  for (let page = 1; page <= githubMaxBudgetPages; page++) {
    const response = githubBudgetPage(await http.get(page))
    total ??= response.total
    budgets.push(...response.budgets)
    if (response.total !== total || (response.hasNext ? !response.budgets.length || budgets.length >= total : budgets.length !== total)) {
      throw new ProviderError('invalid_response')
    }
    if (!response.hasNext) return {budgets}
  }
  throw new ProviderError('invalid_response')
}

const retryable = new Set(['upstream_error','timeout','response_too_large'])
function errorPriority(error: ProviderError) {
  if (error.code === 'rate_limited') return 3
  if (retryable.has(error.code)) return 2
  return error.code === 'unauthorized' ? 0 : 1
}

/** Both historical reads and connection validation omit the current budget list. */
export async function collectGitHubBilling(manifest: Manifest, credentials: Record<string,string>, asOf: string,
  fetcher: typeof fetch, kind: 'snapshot' | 'usage'): Promise<CollectionPage> {
  validateCredentials(manifest,credentials)
  const resourceId = 'organization/' + credentials.organization!.toLowerCase()
  const ctx = {manifest,asOf,resourceId}
  const reports = kind === 'snapshot' ? [...usageReports,budgetReport] : usageReports
  const results = await Promise.allSettled(reports.map(async ({adapter}: {adapter: Adapter}) => {
    const http = createProviderHttp(manifest,adapter,credentials,fetcher,undefined,asOf)
    const payload = adapter === githubBudgetsAdapter ? await readBudgets(http) : object(await http.get())
    const raw = adapter.decode(payload,ctx)
    return raw.length ? observations(ctx,raw) : []
  }))
  const points: CollectionPage['observations'][number][] = []
  const sources: CollectionSource[] = []
  const refreshMetricIds: string[] = []
  let failure: ProviderError | undefined
  let retryAt = 0
  for (const [index,result] of results.entries()) {
    const {id,metricIds} = reports[index]!
    if (result.status === 'fulfilled') {
      points.push(...result.value)
      sources.push({id,status:result.value.length ? 'available' : 'no_data'})
      refreshMetricIds.push(...metricIds.map(metric => manifest.id + '.' + metric))
    } else {
      const error = result.reason instanceof ProviderError ? result.reason : new ProviderError('upstream_error')
      sources.push({id,status:'unavailable',error:error.code})
      if (!failure || errorPriority(error) > errorPriority(failure)) failure = error
      retryAt = Math.max(retryAt,error.retryAt ?? 0)
    }
  }
  if (!refreshMetricIds.length) throw new ProviderError(failure!.code,retryAt || undefined,failure!.httpStatus,sources)
  return {observations:points,sources,refreshMetricIds,...(failure ? {error:failure.code} : {}),...(retryAt ? {retryAt} : {})}
}

/** Calendar months are bounded to a valid date when crossing a leap day. */
export function githubHistoryFloor(now: number) {
  const date = new Date(now)
  const year = date.getUTCFullYear() - 2
  const month = date.getUTCMonth()
  const lastDay = new Date(Date.UTC(year,month + 1,0)).getUTCDate()
  return new Date(Date.UTC(year,month,Math.min(date.getUTCDate(),lastDay))).toISOString().slice(0,10)
}
