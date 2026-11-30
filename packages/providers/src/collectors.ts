import { supabaseAdapter } from '../supabase/adapter.ts'
import { awsAdapter } from '../aws/adapter.ts'
import { ociUsageAdapter } from '../oci/adapter.ts'
import { waveAdapters } from './usage-adapters.ts'
import { combineDecimals } from '../../plugin-sdk/src/validation.ts'
import { additionalAdapters } from './report-adapters.ts'
import { usageExpansionAdapters } from './usage-expansion-adapters.ts'
import { cloudCdnAdapters } from './cloud-cdn-adapters.ts'
import { billingUsageAdapters } from './billing-usage-adapters.ts'
import { organizationUsageAdapters } from './organization-usage-adapters.ts'
import { upstashStats, elevenlabsSubscription } from './platform-supplemental.ts'
import { decimal, instant, object, readDecimalFields, utcCalendarMonth, ProviderError, type Endpoint, type Manifest, type ProviderObservation } from '../../plugin-sdk/src/index.ts'

type Details = Partial<Pick<ProviderObservation,
  'currency' | 'providerUpdatedAt' | 'periodStart' | 'periodEnd' | 'reportedDate' | 'resetAt' | 'resourceId' | 'coverage' | 'quality' | 'unit' | 'quotaLimitKind' | 'costEvidence'
>>
export interface ReadContext {
  readonly manifest: Manifest
  readonly asOf: string
  readonly resourceId: string
  readonly tenancyOcid?: string
  readonly billingCurrency?: string
}
export type RawMetric = readonly [key: string, value: unknown, details?: Details]
type Decoder = (payload: Record<string,unknown>, ctx: ReadContext) => RawMetric[]
export interface Adapter extends Endpoint {
  decode: Decoder
  decodeResponse?: (payload: unknown, ctx: ReadContext) => RawMetric[]
  resourceId?: (credentials: Readonly<Record<string,string>>) => string
  snapshot?: false
  allowEmpty?: true
}
export interface SupplementalAdapter extends Adapter {
  source?: string
}

const balanceFields = ['total_balance','granted_balance','topped_up_balance'].map(id => ({id, path: [id]}))

function deepseek(payload: Record<string,unknown>): RawMetric[] {
  if (!Array.isArray(payload.balance_infos) || payload.balance_infos.length > 2 || typeof payload.is_available !== 'boolean') throw new ProviderError('invalid_response')
  const seen = new Set<string>()
  const metrics: RawMetric[] = []
  for (const info of payload.balance_infos) {
    const row = object(info)
    const currency = row.currency
    if ((currency !== 'USD' && currency !== 'CNY') || seen.has(currency)) throw new ProviderError('invalid_response')
    seen.add(currency)
    for (const [key, value] of readDecimalFields(row, balanceFields)) {
      metrics.push([key, value, {currency}])
    }
  }
  return metrics
}

function openrouter(payload: Record<string,unknown>): RawMetric[] {
  const row = object(payload.data)
  const purchased = decimal(row.total_credits)
  const used = decimal(row.total_usage)
  const usd = {currency:'USD'}
  return [['credits_purchased', purchased, usd], ['credits_used', used, usd], ['remaining_credits', combineDecimals(purchased,used,'subtract'), usd]]
}

function resend(payload: Record<string,unknown>, ctx: ReadContext): RawMetric[] {
  if (payload.object !== 'usage') throw new ProviderError('invalid_response')
  const emails = object(payload.emails)
  const metrics: RawMetric[] = []
  for (const window of ['daily','monthly'] as const) {
    const row = object(emails[window])
    const details: Details = {}
    if (row.resets_at != null) details.resetAt = instant(row.resets_at)
    if (window === 'monthly') {
      const reference = details.resetAt ? new Date(Date.parse(details.resetAt) - 1).toISOString() : ctx.asOf
      Object.assign(details, utcCalendarMonth(reference))
    }
    metrics.push([window + '_emails', row.used, details])
    if (row.limit !== null) metrics.push([window + '_limit', row.limit, details])
    if (row.limit != null) {
      const remaining = combineDecimals(decimal(row.limit,true),decimal(row.used,true),'subtract')
      metrics.push([window + '_remaining',remaining.startsWith('-') ? '0' : remaining,details])
    }
  }
  return metrics
}

function digitalocean(row: Record<string,unknown>): RawMetric[] {
  const details: Details = {currency:'USD'}
  if (row.generated_at != null) details.providerUpdatedAt = instant(row.generated_at)
  const metrics: RawMetric[] = []
  if (row.account_balance !== undefined) metrics.push(['account_balance', row.account_balance, details])
  if (row.month_to_date_balance !== undefined) metrics.push(['month_to_date_balance',row.month_to_date_balance,details])
  if (row.month_to_date_usage !== undefined) metrics.push(['month_to_date_usage', row.month_to_date_usage, {
    ...details, ...(details.providerUpdatedAt ? utcCalendarMonth(details.providerUpdatedAt) : {})
  }])
  return metrics
}

export const adapters = new Map<string,Adapter>([
  ['supabase', supabaseAdapter],
  ['aws', awsAdapter],
  ['oci', ociUsageAdapter],
  ...additionalAdapters,
  ...waveAdapters,
  ...usageExpansionAdapters,
  ...cloudCdnAdapters,
  ...billingUsageAdapters,
  ...organizationUsageAdapters,
  ['deepseek', {path:'/user/balance', auth:'bearer', decode:deepseek}],
  ['openrouter', {path:'/api/v1/credits', auth:'bearer', decode:openrouter}],
  ['resend', {path:'/usage', auth:'bearer', decode:resend}],
  ['upstash', {path:'/v2/redis/stats/{databaseId}?period=1h', auth:'basic', decode:upstashStats}],
  ['digitalocean', {path:'/v2/customers/my/balance', auth:'bearer', decode:digitalocean}],
  ['elevenlabs', {path:'/v1/user/subscription', auth:'xi-api-key', decode:elevenlabsSubscription}]
])

export function observations(ctx: ReadContext, metrics: RawMetric[]): ProviderObservation[] {
  const {manifest, asOf, resourceId} = ctx
  if (!metrics.length) throw new ProviderError('invalid_response')
  return metrics.map(([key, rawValue, details]) => {
    const metric = manifest.metrics.find(m => m.id === manifest.id + '.' + key)
    if (!metric) throw new ProviderError('invalid_manifest')
    const id = details?.resourceId ?? resourceId
    const unit = details?.unit ?? metric.unit
    const count = ['emails','requests','commands','characters','bytes','rows','tokens','count'].includes(unit)
    const value = decimal(rawValue,count)
    if (value.startsWith('-') && unit !== 'money') throw new ProviderError('invalid_response')
    return {
      metricId:metric.id, kind:metric.kind, unit, value, resourceId:id,
      observedAt:asOf, source:manifest.synthetic ? 'fixture' : 'api', quality:manifest.synthetic ? 'manual' : 'actual',
      coverage:id === 'account' || id.startsWith('organization/') || id.startsWith('workspace/')
        ? 'account' : 'resource',
      completeness:'complete', ...details
    }
  })
}
