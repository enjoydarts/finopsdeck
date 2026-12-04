import {createProviderHttp, instant, object, ProviderError, type Manifest} from '../../plugin-sdk/src/index.ts'

const origin = 'https://api.cloudflare.com'
const subscriptionId = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/
const dayMilliseconds = 86_400_000
const inactiveStates = new Set(['Trial','AwaitingPayment','Cancelled','Failed','Expired'])

export const cloudflareWorkersAllowanceSource = 'workers-allowance'
export const cloudflareWorkersLimitIds = [
  'cloudflare.workers_standard_included_requests','cloudflare.workers_standard_included_cpu_ms'
] as const

export interface CloudflareWorkersSubscription {
  id: string
  periodStart: string
  periodEnd: string
}

type WorkersSubscriptionEvidence =
  | {state: 'confirmed'; subscription: CloudflareWorkersSubscription}
  | {state: 'ineligible' | 'unverified'}

function billingBoundary(value: unknown) {
  if (typeof value !== 'string' || /[1-9]/.test((/\.(\d+)(?:Z|[+-])/.exec(value)?.[1] ?? '').slice(3))) return null
  try {
    return instant(value)
  } catch (cause) {
    if (cause instanceof ProviderError && cause.code === 'invalid_response') return null
    throw cause
  }
}

export async function readCloudflareWorkersSubscription(manifest: Manifest, credentials: Record<string,string>,
  id: string, observedAt: string, fetcher: typeof fetch = fetch): Promise<WorkersSubscriptionEvidence> {
  if (manifest.id !== 'cloudflare' || !manifest.allowedOrigins.includes(origin)) throw new ProviderError('invalid_manifest')
  if (!/^[a-f\d]{32}$/i.test(credentials.accountId ?? '')) throw new ProviderError('invalid_credentials')
  if (!subscriptionId.test(id)) throw new ProviderError('invalid_response')
  const now = instant(observedAt,true)
  const http = createProviderHttp(manifest,{
    auth:'bearer',origin,path:'/client/v4/accounts/{accountId}/subscriptions/' + id
  },credentials,fetcher)
  const payload = object(await http.get())
  if (payload.success !== true || (payload.errors !== undefined && (!Array.isArray(payload.errors) || payload.errors.length))) {
    throw new ProviderError('invalid_response')
  }
  const result = object(payload.result)
  if (result.id !== id) throw new ProviderError('invalid_response')

  const plan = result.rate_plan == null ? {} : object(result.rate_plan)
  const name = typeof plan.id === 'string' ? plan.id.toUpperCase() : null
  if ((name && name !== 'WORKERS_PAID') || plan.is_contract === true || plan.externally_managed === true ||
    (typeof plan.scope === 'string' && plan.scope.toLowerCase() !== 'account') ||
    (typeof result.state === 'string' && inactiveStates.has(result.state)) ||
    ['weekly','quarterly','yearly'].some(frequency => frequency === result.frequency)) return {state:'ineligible'}

  const periodStart = billingBoundary(result.current_period_start)
  const periodEnd = billingBoundary(result.current_period_end)
  if (name !== 'WORKERS_PAID' || plan.is_contract !== false || plan.externally_managed !== false ||
    (plan.scope != null && typeof plan.scope !== 'string') || result.state !== 'Paid' || result.frequency !== 'monthly' ||
    !periodStart || !periodEnd) return {state:'unverified'}
  if (periodEnd <= periodStart) return {state:'unverified'}
  if (now < periodStart || now >= periodEnd) return {state:'ineligible'}

  // The public inclusion applies to a full monthly subscription. A shorter first period has no documented allotment here.
  const duration = Date.parse(periodEnd) - Date.parse(periodStart)
  if (duration < 28 * dayMilliseconds || duration > 31 * dayMilliseconds) return {state:'unverified'}
  return {state:'confirmed',subscription:{id,periodStart,periodEnd}}
}
