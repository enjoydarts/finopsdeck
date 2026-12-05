import {fetchCloudflareZoneBilling, instant, object, previousUtcDay, ProviderError, type Manifest} from '../../plugin-sdk/src/index.ts'
import {isCloudflareSubscriptionId} from './workers-subscription.ts'

export const cloudflareUsageInfoEndpoint = {
  auth:'bearer',origin:'https://api.cloudflare.com',path:'/client/v4/accounts/{accountId}/billable-usage/info'
} as const

export interface UsageSubscription {
  id: string
  anchor: string
  start: string
  end: string | null
}

export function billingResult(value: unknown, requireErrors = true) {
  const envelope = object(value)
  if (envelope.success !== true || envelope.result_info !== undefined ||
      ((requireErrors || envelope.errors !== undefined) && (!Array.isArray(envelope.errors) || envelope.errors.length))) {
    throw new ProviderError('invalid_response')
  }
  return envelope.result
}

export function submillisecondDigits(value: unknown) {
  return typeof value === 'string' ? (/\.(\d+)(?:Z|[+-])/.exec(value)?.[1] ?? '').slice(3) : ''
}

// Keep the original nanoseconds for lifetime and charge-day comparisons.
export function preciseInstant(value: unknown): string | undefined {
  if (value == null) return
  try {
    const normalized = instant(value)
    if (normalized.length === 24) return normalized.slice(0,-1) + submillisecondDigits(value).padEnd(6,'0') + 'Z'
  } catch (cause) {
    if (!(cause instanceof ProviderError)) throw cause
  }
}

export function billingTimestamp(value: unknown): string | null {
  const precise = preciseInstant(value)
  return precise?.endsWith('000000Z') ? precise.slice(0,-7) + 'Z' : null
}

function usageSubscription(value: unknown, timestamp: (value:unknown) => string | null | undefined): UsageSubscription {
  const row = object(value)
  const {id} = row
  const anchor = timestamp(row.billing_cycle_anchor_timestamp)
  const start = timestamp(row.start_timestamp)
  const end = timestamp(row.end_timestamp)
  if (typeof id !== 'string' || !isCloudflareSubscriptionId(id) || !anchor || !start ||
      (row.end_timestamp !== undefined && !end) || (end && end <= start)) {
    throw new ProviderError('invalid_response')
  }
  return {id,anchor,start,end:end ?? null}
}

export function cloudflareUsageInfo(value: unknown, timestamp: (value:unknown) => string | null | undefined = billingTimestamp) {
  const {covered,subscriptions} = object(billingResult(value))
  if (typeof covered !== 'boolean' || !Array.isArray(subscriptions)) throw new ProviderError('invalid_response')
  const rows = subscriptions.map(row=>usageSubscription(row,timestamp))
  if (new Set(rows.map(row=>row.id)).size !== rows.length) throw new ProviderError('invalid_response')
  return {covered,subscriptions:rows}
}

export async function currentBillingTerm(manifest: Manifest, credentials: Record<string,string>, subscription: UsageSubscription,
  now: string, fetcher: typeof fetch, requireActivePayGo = false) {
  const {payload,status} = await fetchCloudflareZoneBilling(manifest,credentials,
    {kind:'account-subscription',subscriptionId:subscription.id},fetcher)
  if (status === 404) return null
  const row = object(billingResult(payload,false))
  if (row.id !== subscription.id || row.frequency !== 'monthly') return null
  if ((requireActivePayGo || row.state !== undefined) && row.state !== 'Paid' && row.state !== 'Provisioned') return null
  if (row.rate_plan != null) {
    const {scope,is_contract,externally_managed} = object(row.rate_plan)
    if ((scope !== undefined && scope !== 'account') ||
        (requireActivePayGo && [is_contract,externally_managed].some(flag=>flag !== undefined && flag !== false))) return null
  }
  const start = billingTimestamp(row.current_period_start)
  const end = billingTimestamp(row.current_period_end)
  if (!start || !end || start < subscription.start || now < start || now >= end ||
      (subscription.end && end > subscription.end)) return null
  return {start,end}
}

export interface HistoricalSubscriptionScope {
  ids: ReadonlySet<string>
  wholeDay: boolean
}

// Historical subscriptions have nanosecond-normalized bounds from the Info response.
export function historicalSubscriptionScope(subscriptions: readonly UsageSubscription[], asOf: string): HistoricalSubscriptionScope | undefined {
  const window = previousUtcDay(asOf)
  const start = preciseInstant(window.periodStart)!
  const end = preciseInstant(window.periodEnd)!
  const active = subscriptions.filter(row=>row.start < end && (!row.end || row.end > start))
  if (active.length) return {
    ids:new Set(active.map(row=>row.id)),
    wholeDay:active.every(row=>row.start <= start && (!row.end || row.end >= end))
  }
}
