import {createProviderHttp, instant, ProviderError, type Manifest} from '../../plugin-sdk/src/index.ts'
import {cloudflareCredentials} from './adapter.ts'
import {cloudflareBillingDateRange, cloudflareFragmentBilledAmounts} from './billing.ts'
import {billingTimestamp, cloudflareUsageInfo, cloudflareUsageInfoEndpoint, currentBillingTerm, preciseInstant} from './usage-subscriptions.ts'

const day = 86_400_000
const maximumSubscriptions = 3

interface Opening {
  through: string
  amounts: ReturnType<typeof cloudflareFragmentBilledAmounts>
}

export type CloudflareCurrentBillingCycle = {
  state: 'not_covered' | 'no_subscription' | 'unconfirmed_period' | 'different_periods'
} | {
  state: 'ready'
  periodStart: string
  periodEnd: string
  subscriptionIds: string[]
  opening: Opening | null
}

function checkCycleInput(manifest: Manifest, now: Date) {
  if (manifest.id !== 'cloudflare' || manifest.allowedOrigins.length !== 1 ||
      manifest.allowedOrigins[0] !== cloudflareUsageInfoEndpoint.origin ||
      !['accountId','apiKey'].every(id=>manifest.fields.some(field=>field.id===id && field.required))) {
    throw new ProviderError('invalid_manifest')
  }
  if (!Number.isFinite(now.getTime())) throw new ProviderError('invalid_timestamp')
  return instant(now.toISOString(),true)
}

export async function readCloudflareCurrentBillingCycle(manifest: Manifest, credentials: Record<string,string>, now: Date,
  fetcher: typeof fetch = fetch): Promise<CloudflareCurrentBillingCycle> {
  const asOf = checkCycleInput(manifest,now)
  const account = cloudflareCredentials(credentials)
  const http = createProviderHttp(manifest,cloudflareUsageInfoEndpoint,account,fetcher)
  const info = cloudflareUsageInfo(await http.get())
  if (!info.covered) return {state:'not_covered'}
  const active = info.subscriptions.filter(row=>row.start <= asOf && (!row.end || row.end > asOf))
  if (!active.length) return {state:'no_subscription'}
  if (active.length > maximumSubscriptions) return {state:'unconfirmed_period'}
  const terms = await Promise.all(active.map(row=>currentBillingTerm(manifest,account,row,asOf,fetcher,true)))
  const term = terms[0]
  if (!term || terms.some(candidate=>!candidate || Date.parse(candidate.end)-Date.parse(candidate.start) > 35*day)) {
    return {state:'unconfirmed_period'}
  }
  const {start:periodStart,end:periodEnd} = term
  if (terms.some(candidate=>candidate?.start !== periodStart || candidate?.end !== periodEnd)) {
    return {state:'different_periods'}
  }
  const subscriptionIds = active.map(row=>row.id).sort()
  if (info.subscriptions.some(row=>!subscriptionIds.includes(row.id) &&
      row.start < periodEnd && (!row.end || row.end > periodStart))) {
    return {state:'unconfirmed_period'}
  }

  const startDate = periodStart.slice(0,10)
  const through = new Date(Date.parse(startDate)+day).toISOString()
  let opening: Opening | null = null
  if (!periodStart.endsWith('T00:00:00.000Z') && through <= asOf) {
    const range = cloudflareBillingDateRange(startDate,through.slice(0,10))
    const usage = await createProviderHttp(manifest,range,account,fetcher).get()
    const amounts = cloudflareFragmentBilledAmounts(usage,account.accountId!,
      {periodStart,chargeStart:periodStart,chargeEnd:through},subscriptionIds)
    if (amounts.length) opening = {through,amounts}
  }
  return {state:'ready',periodStart,periodEnd,subscriptionIds,opening}
}

export async function readCloudflareClosedBillingFragment(manifest: Manifest, credentials: Record<string,string>,
  term: {periodStart:string;periodEnd:string}, now: Date, matchesSubscriptionScope: (ids:readonly string[])=>Promise<boolean>,
  fetcher: typeof fetch = fetch): Promise<ReturnType<typeof cloudflareFragmentBilledAmounts>> {
  const asOf = checkCycleInput(manifest,now)
  const periodStart = billingTimestamp(term.periodStart)
  const periodEnd = billingTimestamp(term.periodEnd)
  if (!periodStart || !periodEnd) return []
  const closeDate = periodEnd.slice(0,10)
  const chargeStart = closeDate + 'T00:00:00.000Z'
  if (periodStart > chargeStart || periodEnd === chargeStart || Date.parse(periodEnd)-Date.parse(periodStart) > 35*day) return []
  const nextDay = new Date(Date.parse(chargeStart)+day).toISOString()
  if (asOf < nextDay) return []

  const account = cloudflareCredentials(credentials)
  const http = createProviderHttp(manifest,cloudflareUsageInfoEndpoint,account,fetcher)
  const info = cloudflareUsageInfo(await http.get(),preciseInstant)
  if (!info.covered) return []
  const first = preciseInstant(periodStart)!
  const last = preciseInstant(periodEnd)!
  const subscriptions = info.subscriptions.filter(row=>row.start < last && (!row.end || row.end > first))
  if (!subscriptions.length || subscriptions.length > maximumSubscriptions ||
      subscriptions.some(row=>row.start > first || (row.end && row.end < last))) return []
  const ids = subscriptions.map(row=>row.id).sort()
  if (!await matchesSubscriptionScope(ids)) return []

  // V1 requires the archived billing anchor day in the date-only query, including across short months.
  const range = cloudflareBillingDateRange(periodStart.slice(0,10),nextDay.slice(0,10))
  const usage = await createProviderHttp(manifest,range,account,fetcher).get()
  return cloudflareFragmentBilledAmounts(usage,account.accountId!,{periodStart,chargeStart,chargeEnd:periodEnd},ids)
}
