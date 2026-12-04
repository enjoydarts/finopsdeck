import {
  combineDecimals, createProviderHttp, decimal, fetchCloudflareZoneBilling, instant, JsonNumber,
  object, ProviderError, type Manifest
} from '../../plugin-sdk/src/index.ts'
import {cloudflareCredentials} from './adapter.ts'
import {cloudflareR2StandardMeters} from './billing-meters.ts'
import {cloudflareBillingEndpoint} from './billing.ts'
import {isCloudflareSubscriptionId} from './workers-subscription.ts'

export {cloudflareR2PublicAllowances} from './r2-public-allowances.ts'

const origin = 'https://api.cloudflare.com'
const usageInfoEndpoint = {auth:'bearer',origin,path:'/client/v4/accounts/{accountId}/billable-usage/info'} as const
const meterIds = cloudflareR2StandardMeters.map(meter => meter.name)
type MeterId = typeof meterIds[number]

interface MeterReview {
  id: MeterId
  used: string | null
  through: string | null
}

export interface CloudflareR2BillingReview {
  state: 'ready' | 'notCovered' | 'noCurrentSubscription' | 'multipleCurrentSubscriptions' | 'noMeteredPeriod' | 'ambiguousMeteredPeriod'
  subscriptionId: string | null
  anchor: string | null
  periodStart: string | null
  periodEnd: string | null
  meters: MeterReview[]
}

interface UsageSubscription {
  id: string
  anchor: string
  start: string
  end: string | null
}

interface ChargeWindow {
  periodStart: string
  start: string
  end: string
}

interface MeterCharge {
  id: MeterId
  window: ChargeWindow | null
  compatibleUnit: boolean
  quantity: string | null
}

function result(value: unknown, requireErrors = true) {
  const envelope = object(value)
  if (envelope.success !== true || envelope.result_info !== undefined ||
      ((requireErrors || envelope.errors !== undefined) && (!Array.isArray(envelope.errors) || envelope.errors.length))) {
    throw new ProviderError('invalid_response')
  }
  return envelope.result
}

function timestamp(value: unknown) {
  if (typeof value !== 'string' || /[1-9]/.test((/\.(\d+)(?:Z|[+-])/.exec(value)?.[1] ?? '').slice(3))) return null
  try {
    const normalized = instant(value)
    // Preserve lexicographic ordering and lossless round-tripping for displayed UTC timestamps.
    return normalized.length === 24 ? normalized : null
  } catch (cause) {
    if (cause instanceof ProviderError && cause.code === 'invalid_response') return null
    throw cause
  }
}

function usageSubscription(value: unknown): UsageSubscription {
  const row = object(value)
  const {id} = row
  const anchor = timestamp(row.billing_cycle_anchor_timestamp)
  const start = timestamp(row.start_timestamp)
  const end = timestamp(row.end_timestamp)
  if (typeof id !== 'string' || !isCloudflareSubscriptionId(id) || !anchor || !start ||
      (row.end_timestamp !== undefined && !end) || (end && end <= start)) {
    throw new ProviderError('invalid_response')
  }
  return {id,anchor,start,end}
}

function usageInfo(value: unknown) {
  const {covered,subscriptions} = object(result(value))
  if (typeof covered !== 'boolean' || !Array.isArray(subscriptions)) throw new ProviderError('invalid_response')
  const rows = subscriptions.map(usageSubscription)
  if (new Set(rows.map(row => row.id)).size !== rows.length) throw new ProviderError('invalid_response')
  return {covered,subscriptions:rows}
}

function chargeWindow(row: Record<string,unknown>, subscription: UsageSubscription): ChargeWindow | null {
  if (row.ChargeCategory !== 'Usage' || row.ChargeClass != null || row.BillingAccountId == null ||
      row.SubscriptionId !== subscription.id || row.ZoneId != null || row.ZoneName != null) return null
  if (row.ServiceFamilyName !== undefined) {
    const family = typeof row.ServiceFamilyName === 'string' ? row.ServiceFamilyName.trim().toLowerCase() : null
    if (family !== 'r2' && family !== 'r2 storage') return null
  }
  const periodStart = timestamp(row.BillingPeriodStart)
  const start = timestamp(row.ChargePeriodStart)
  const end = timestamp(row.ChargePeriodEnd)
  if (!periodStart || !start || !end || periodStart < subscription.start || start < periodStart || start >= end) return null
  return {periodStart,start,end}
}

function nativeQuantity(value: unknown, count: boolean) {
  if (!(value instanceof JsonNumber)) return null
  try {
    const quantity = decimal(value,count)
    return quantity.startsWith('-') ? null : quantity
  } catch (cause) {
    if (cause instanceof ProviderError && cause.code === 'invalid_response') return null
    throw cause
  }
}

function meterCharges(value: unknown, accountId: string, subscription: UsageSubscription): MeterCharge[] {
  const rows = result(value)
  if (!Array.isArray(rows)) throw new ProviderError('invalid_response')
  const charges: MeterCharge[] = []
  for (const value of rows) {
    const row = object(value)
    const name = typeof row.ServiceName === 'string' ? row.ServiceName.trim().toLowerCase() : undefined
    const meter = cloudflareR2StandardMeters.find(meter => meter.serviceNames.some(alias => alias === name))
    if (!meter) continue
    if (row.BillingAccountId != null && (typeof row.BillingAccountId !== 'string' || row.BillingAccountId.toLowerCase() !== accountId)) {
      throw new ProviderError('invalid_response')
    }
    const unit = typeof row.ConsumedUnit === 'string' ? row.ConsumedUnit.trim().toLowerCase() : undefined
    const compatibleUnit = meter.units.some(alias => alias === unit)
    charges.push({id:meter.name,window:chargeWindow(row,subscription),compatibleUnit,
      quantity:compatibleUnit ? nativeQuantity(row.ConsumedQuantity,'count' in meter) : null})
  }
  return charges
}

function emptyMeter(id: MeterId): MeterReview {
  return {id,used:null,through:null}
}

function reviewMeter(id: MeterId, rows: readonly MeterCharge[], periodStart: string, now: string): MeterReview {
  const closed: {start: string; end: string; quantity: string}[] = []
  let firstOpen: string | undefined
  for (const {window,compatibleUnit,quantity} of rows) {
    if (!window || window.periodStart !== periodStart || !compatibleUnit) return emptyMeter(id)
    if (window.end > now) {
      if (!firstOpen || window.start < firstOpen) firstOpen = window.start
      continue
    }
    if (quantity === null) return emptyMeter(id)
    closed.push({start:window.start,end:window.end,quantity})
  }
  if (!closed.length) return emptyMeter(id)
  closed.sort((a,b) => a.start.localeCompare(b.start))
  let through = periodStart
  let used = '0'
  for (const row of closed) {
    if (row.start !== through) return emptyMeter(id)
    used = combineDecimals(used,row.quantity,'add')
    through = row.end
  }
  // A later open window cannot increase the displayed usage or overlap verified usage.
  if (firstOpen && firstOpen < through) return emptyMeter(id)
  return {id,used:used.replace(/(\.\d*?[1-9])0+$|\.0+$/,'$1'),through}
}

async function currentBillingTerm(manifest: Manifest, credentials: Record<string,string>, subscription: UsageSubscription,
  now: string, fetcher: typeof fetch) {
  const {payload,status} = await fetchCloudflareZoneBilling(manifest,credentials,
    {kind:'account-subscription',subscriptionId:subscription.id},fetcher)
  if (status === 404) return null
  const row = object(result(payload,false))
  if (row.id !== subscription.id || row.frequency !== 'monthly') return null
  if (row.state !== undefined && row.state !== 'Paid' && row.state !== 'Provisioned') return null
  if (row.rate_plan != null) {
    const {scope} = object(row.rate_plan)
    if (scope !== undefined && scope !== 'account') return null
  }
  const start = timestamp(row.current_period_start)
  const end = timestamp(row.current_period_end)
  if (!start || !end || start < subscription.start || now < start || now >= end ||
      (subscription.end && end > subscription.end)) return null
  return {start,end}
}

export async function readCloudflareR2BillingReview(manifest: Manifest, credentials: Record<string,string>, now: Date,
  fetcher: typeof fetch = fetch): Promise<CloudflareR2BillingReview> {
  if (manifest.id !== 'cloudflare' || manifest.allowedOrigins.length !== 1 || manifest.allowedOrigins[0] !== origin ||
      !['accountId','apiKey'].every(id => manifest.fields.some(field => field.id === id && field.required))) {
    throw new ProviderError('invalid_manifest')
  }
  if (!Number.isFinite(now.getTime())) throw new ProviderError('invalid_timestamp')
  const asOf = instant(now.toISOString(),true)
  const account = cloudflareCredentials(credentials)
  const info = usageInfo(await createProviderHttp(manifest,usageInfoEndpoint,account,fetcher).get())
  const empty = (state: CloudflareR2BillingReview['state'], subscription?: UsageSubscription): CloudflareR2BillingReview => ({
    state, subscriptionId:subscription?.id ?? null, anchor:subscription?.anchor ?? null,
    periodStart:null, periodEnd:null, meters:meterIds.map(emptyMeter)
  })
  if (!info.covered) return empty('notCovered')
  const active = info.subscriptions.filter(row => row.start <= asOf && (!row.end || asOf < row.end))
  if (active.length === 0) return empty('noCurrentSubscription')
  if (active.length !== 1) return empty('multipleCurrentSubscriptions')
  const subscription = active[0]!

  // The parameterless V1 response supplies the billing period start. The anchor only labels the subscription.
  const usage = await createProviderHttp(manifest,cloudflareBillingEndpoint,account,fetcher).get()
  const charges = meterCharges(usage,account.accountId!.toLowerCase(),subscription)
  const starts = new Set(charges.flatMap(({window}) => window && window.start <= asOf ? [window.periodStart] : []))
  if (starts.size === 0) return empty('noMeteredPeriod',subscription)
  if (starts.size !== 1) return empty('ambiguousMeteredPeriod',subscription)
  const periodStart = [...starts][0]!
  const term = await currentBillingTerm(manifest,account,subscription,asOf,fetcher)
  // The usage report can lag a renewal. A confirmed newer current term makes these amounts stale.
  if (term && term.start > periodStart) return empty('noMeteredPeriod',subscription)
  const meters = meterIds.map(id => reviewMeter(id,charges.filter(charge => charge.id === id),periodStart,asOf))
  const periodEnd = term?.start === periodStart ? term.end : null
  return {state:'ready',subscriptionId:subscription.id,anchor:subscription.anchor,periodStart,periodEnd,meters}
}
