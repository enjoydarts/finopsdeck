import {createProviderHttp, instant, ProviderError, type Manifest} from '../../plugin-sdk/src/index.ts'
import {cloudflareCredentials} from './adapter.ts'
import {cloudflareBillingDateRange, cloudflareOpeningBilledAmounts} from './billing.ts'
import {cloudflareUsageInfo, cloudflareUsageInfoEndpoint, currentBillingTerm} from './usage-subscriptions.ts'

const day = 86_400_000
const maximumSubscriptions = 3

interface Opening {
  through: string
  amounts: ReturnType<typeof cloudflareOpeningBilledAmounts>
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

export async function readCloudflareCurrentBillingCycle(manifest: Manifest, credentials: Record<string,string>, now: Date,
  fetcher: typeof fetch = fetch): Promise<CloudflareCurrentBillingCycle> {
  if (manifest.id !== 'cloudflare' || manifest.allowedOrigins.length !== 1 ||
      manifest.allowedOrigins[0] !== cloudflareUsageInfoEndpoint.origin ||
      !['accountId','apiKey'].every(id=>manifest.fields.some(field=>field.id===id && field.required))) {
    throw new ProviderError('invalid_manifest')
  }
  if (!Number.isFinite(now.getTime())) throw new ProviderError('invalid_timestamp')
  const asOf = instant(now.toISOString(),true)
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
    const amounts = cloudflareOpeningBilledAmounts(usage,account.accountId!,periodStart,through,subscriptionIds)
    if (amounts.length) opening = {through,amounts}
  }
  return {state:'ready',periodStart,periodEnd,subscriptionIds,opening}
}
