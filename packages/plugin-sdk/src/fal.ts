import {previousUtcDay,previousUtcMonth} from './time.ts'
import {ProviderError} from './types.ts'

export const falRoutes={
  balance:'/v1/account/billing?expand=credits',
  invoice:'/v1/account/focus?source=invoice',estimate:'/v1/account/focus?source=estimate',
  models:'/v1/models/usage',events:'/v1/models/billing-events',modelAnalytics:'/v1/models/analytics',
  serverless:'/v1/serverless/usage',serverlessAnalytics:'/v1/serverless/analytics',organization:'/v1/organization/usage'
} as const
export function falPageLimit(path:string) {return path===falRoutes.events || path===falRoutes.models ? 500 : 100}
export function falPageBudget(path:string) {
  if(path===falRoutes.events) return 3
  if([falRoutes.models,falRoutes.modelAnalytics,falRoutes.serverless,falRoutes.serverlessAnalytics,falRoutes.organization].some(p=>p===path)) return 2
  return 1
}
export function falCursor(value:unknown):value is string {
  return typeof value==='string' && /^[A-Za-z0-9_+/=-]{1,512}$/.test(value)
}
export function falReportUrl(path:string,scope:string,asOf:string|undefined,endpoints?:string) {
  if(!Object.values(falRoutes).some(route=>route===path) || !['account','organization'].includes(scope) ||
      (path===falRoutes.organization && scope!=='organization')) throw new ProviderError('invalid_manifest')
  const url=new URL(path,'https://api.fal.ai')
  if(path===falRoutes.balance) return url
  if(!asOf) throw new ProviderError('invalid_timestamp')
  const focus=path===falRoutes.invoice || path===falRoutes.estimate
  if(focus && scope==='organization') url.pathname='/v1/organization/focus'
  if(path===falRoutes.invoice) {
    url.searchParams.set('charge_month',previousUtcMonth(asOf).periodStart.slice(0,7))
    return url
  }
  const {periodStart,periodEnd}=previousUtcDay(asOf)
  url.searchParams.set('start',periodStart)
  url.searchParams.set('end',periodEnd)
  if(path!==falRoutes.events) {
    url.searchParams.set('timezone','UTC')
    url.searchParams.set('timeframe','day')
    url.searchParams.set('bound_to_timeframe','false')
    if(path===falRoutes.modelAnalytics || path===falRoutes.serverlessAnalytics) {
      const ids=endpoints?.split(',').map(id=>id.trim())??[]
      if(!ids.length || ids.length>50 || new Set(ids).size!==ids.length ||
        ids.some(id=>id.length>192 || !/^[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_.-]+)+$/.test(id) || id.split('/').some(s=>s==='.' || s==='..'))) {
        throw new ProviderError('invalid_credentials')
      }
      for(const id of ids) url.searchParams.append('endpoint_id',id)
      for(const field of ['summary','request_count','success_count','error_count','user_error_count','total_billable_duration']) url.searchParams.append('expand',field)
    } else if(!focus) url.searchParams.set('expand','summary')
  }
  if(path===falRoutes.events) url.searchParams.set('source','billed')
  if(path===falRoutes.models) url.searchParams.set('source','estimate')
  if(!focus) url.searchParams.set('limit',String(falPageLimit(path)))
  return url
}
