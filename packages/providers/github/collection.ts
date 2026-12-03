import { createProviderHttp, decimal, object, previousUtcDay, ProviderError, validateCredentials,
  type CollectionPage, type CollectionSource, type Manifest } from '../../plugin-sdk/src/index.ts'
import { observations, type Adapter } from '../src/collectors.ts'
import { githubAccountIdPattern, githubAiMetricIds, githubAiUsageAdapter, githubBudgetMetricIds, githubBudgetPage, githubBudgetsAdapter,
  githubLoginPattern, githubMaxBudgetPages, githubPersonalCreditsSource, githubPersonalReports, githubPersonalSummarySource,
  githubSummaryMetricIds, githubUsageSummaryAdapter } from './billing.ts'

type Report = {id:string;adapter:Adapter;metricIds:readonly string[]}
const organizationReports: readonly Report[] = [
  {id:'ai_credit_usage',adapter:githubAiUsageAdapter,metricIds:githubAiMetricIds},
  {id:'usage_summary',adapter:githubUsageSummaryAdapter,metricIds:githubSummaryMetricIds}
]
const budgetReport = {id:'budgets',adapter:githubBudgetsAdapter,metricIds:githubBudgetMetricIds}
const dailyCostMetricId = 'github.daily_metered_cost'

async function readPersonalAccount(manifest: Manifest, stored: Record<string,string>, fetcher: typeof fetch) {
  const {githubUserId, ...credentials} = stored
  validateCredentials(manifest,credentials)
  if (credentials.organization !== undefined || !githubLoginPattern.test(credentials.username ?? '') ||
    githubUserId !== undefined && !githubAccountIdPattern.test(githubUserId)) throw new ProviderError('invalid_credentials')
  const profile = object(await createProviderHttp(manifest,{path:'/user',auth:'github'},credentials,fetcher).get())
  const id = decimal(profile.id,true)
  if (!githubAccountIdPattern.test(id) || typeof profile.login !== 'string' || !githubLoginPattern.test(profile.login) ||
    profile.type !== 'User') throw new ProviderError('invalid_response')
  const login = profile.login.toLowerCase()
  if (githubUserId === undefined ? login !== credentials.username!.toLowerCase() : id !== githubUserId) {
    throw new ProviderError('unauthorized')
  }
  return {credentials,login,id}
}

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

function reportError(cause: unknown, personal: boolean) {
  if (!(cause instanceof ProviderError)) return new ProviderError('upstream_error')
  if (personal && cause.httpStatus === 400) return new ProviderError('invalid_response',undefined,400)
  return cause
}

async function collectReports(manifest: Manifest, credentials: Record<string,string>, asOf: string,
  fetcher: typeof fetch, resourceId: string, reports: readonly Report[], personal: boolean,
  receivedAt?: () => string): Promise<CollectionPage> {
  const ctx = {manifest,asOf,resourceId}
  const results = await Promise.allSettled(reports.map(async ({id,adapter}) => {
    const http = createProviderHttp(manifest,adapter,credentials,fetcher,undefined,asOf)
    const payload: Record<string,unknown> = adapter === githubBudgetsAdapter ? await readBudgets(http) : object(await http.get())
    const raw = adapter.decode(payload,ctx)
    const points = raw.length ? observations(ctx,raw) : []
    let window: CollectionPage['completedDailyCostWindow']
    if (personal && id === githubPersonalSummarySource && Array.isArray(payload.usageItems)) {
      const {periodStart,periodEnd} = previousUtcDay(asOf)
      const hasTotal = points.some(point => point.metricId === dailyCostMetricId && point.resourceId === resourceId)
      window = {
        start:periodStart.slice(0,10),end:periodEnd.slice(0,10),
        accountReceipt:{
          billingAccountId:resourceId,observedAt:receivedAt?.() ?? asOf,
          completeness:hasTotal ? 'complete' : payload.usageItems.length ? 'partial' : 'unknown'
        }
      }
    }
    const observedAt = window?.accountReceipt?.observedAt
    return {window,points:personal ? points.map(point => point.resourceId !== resourceId ? point : {
      ...point,coverage:'account' as const,
      ...(point.metricId === dailyCostMetricId && observedAt !== undefined
        ? {observedAt,costEvidence:{billingAccountId:resourceId}} : {})
    }) : points}
  }))
  const points: CollectionPage['observations'][number][] = []
  const sources: CollectionSource[] = []
  const refreshMetricIds: string[] = []
  let completedDailyCostWindow: CollectionPage['completedDailyCostWindow']
  let failure: ProviderError | undefined
  let retryAt = 0
  for (const [index,result] of results.entries()) {
    const {id,metricIds} = reports[index]!
    if (result.status === 'fulfilled') {
      const report = result.value
      points.push(...report.points)
      completedDailyCostWindow ??= report.window
      sources.push({id,status:report.points.length ? 'available' : 'no_data'})
      refreshMetricIds.push(...metricIds.map(metric => manifest.id + '.' + metric))
    } else {
      const error = reportError(result.reason,personal)
      sources.push({id,status:'unavailable',error:error.code})
      if (!failure || errorPriority(error) > errorPriority(failure)) failure = error
      retryAt = Math.max(retryAt,error.retryAt ?? 0)
    }
  }
  if (!refreshMetricIds.length) throw new ProviderError(failure!.code,retryAt || undefined,failure!.httpStatus,sources)
  return {observations:points,sources,refreshMetricIds,...(completedDailyCostWindow ? {completedDailyCostWindow} : {}),
    ...(failure ? {error:failure.code} : {}),...(retryAt ? {retryAt} : {})}
}

/** Both historical reads and organization connection validation omit the current budget list. */
export async function collectGitHubBilling(manifest: Manifest, credentials: Record<string,string>, asOf: string,
  fetcher: typeof fetch, kind: 'snapshot' | 'usage', receivedAt?: () => string): Promise<CollectionPage> {
  if (credentials.username !== undefined || credentials.githubUserId !== undefined) {
    const account = await readPersonalAccount(manifest,credentials,fetcher).catch(cause => {
      const error = reportError(cause,true)
      const sources = [githubPersonalCreditsSource,githubPersonalSummarySource].map(id => ({id,status:'unavailable' as const,error:error.code}))
      throw new ProviderError(error.code,error.retryAt,error.httpStatus,sources)
    })
    return collectReports(manifest,account.credentials,asOf,fetcher,'user/' + account.id,githubPersonalReports(account.login),true,receivedAt)
  }
  validateCredentials(manifest,credentials)
  if (!githubLoginPattern.test(credentials.organization ?? '')) throw new ProviderError('invalid_credentials')
  const resourceId = 'organization/' + credentials.organization!.toLowerCase()
  const reports = kind === 'snapshot' ? [...organizationReports,budgetReport] : organizationReports
  return collectReports(manifest,credentials,asOf,fetcher,resourceId,reports,false)
}

export async function validateGitHubPersonal(manifest: Manifest, credentials: Record<string,string>, asOf: string, fetcher: typeof fetch = fetch) {
  const account = await readPersonalAccount(manifest,credentials,fetcher)
  const evidence = await collectReports(manifest,account.credentials,asOf,fetcher,'user/' + account.id,githubPersonalReports(account.login),true)
  if (evidence.error === 'rate_limited') throw new ProviderError('rate_limited',evidence.retryAt)
  return {apiKey:account.credentials.apiKey!,username:account.login,githubUserId:account.id}
}

/** Calendar months are bounded to a valid date when crossing a leap day. */
export function githubHistoryFloor(now: number) {
  const date = new Date(now)
  const year = date.getUTCFullYear() - 2
  const month = date.getUTCMonth()
  const lastDay = new Date(Date.UTC(year,month + 1,0)).getUTCDate()
  return new Date(Date.UTC(year,month,Math.min(date.getUTCDate(),lastDay))).toISOString().slice(0,10)
}
