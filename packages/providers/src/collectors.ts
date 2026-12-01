import {resendUsageAdapter} from '../resend/adapter.ts'
import {brevoToday} from '../brevo/adapter.ts'
import { supabaseAdapter } from '../supabase/adapter.ts'
import { elevenlabsSubscriptionAdapter } from '../elevenlabs/adapter.ts'
import type {ResourceMetricRefresh} from '../../plugin-sdk/src/types.ts'
import { awsAdapter } from '../aws/adapter.ts'
import { ociUsageAdapter } from '../oci/adapter.ts'
import { waveAdapters } from './usage-adapters.ts'
import { mailgunPrimaryAdapter } from '../mailgun/adapter.ts'
import { additionalAdapters } from './report-adapters.ts'
import { usageExpansionAdapters } from './usage-expansion-adapters.ts'
import { cloudCdnAdapters } from './cloud-cdn-adapters.ts'
import { scalewayConsumption } from '../scaleway/billing.ts'
import { billingUsageAdapters } from './billing-usage-adapters.ts'
import { organizationUsageAdapters } from './organization-usage-adapters.ts'
import { upstashStats } from './platform-supplemental.ts'
import { openRouterCredits } from '../openrouter/adapter.ts'
import { digitalOceanBalanceAdapter } from './digitalocean-billing.ts'
import { decimal, object, readDecimalFields, ProviderError, type Endpoint, type Manifest, type ProviderContext, type ProviderObservation, type WithdrawnCost } from '../../plugin-sdk/src/index.ts'

export { observations } from './observations.ts'

type Details = Partial<Pick<ProviderObservation,
  'currency' | 'providerUpdatedAt' | 'periodStart' | 'periodEnd' | 'reportedDate' | 'resetAt' | 'resourceId' | 'coverage' | 'completeness' | 'quality' | 'unit' | 'quotaLimitKind' | 'costEvidence'
>>
export interface ReadContext {
  readonly manifest: Manifest
  readonly asOf: string
  readonly collectedAt?: string
  readonly resourceId: string
  readonly tenancyOcid?: string
  readonly billingCurrency?: string
}
export type RawMetric = readonly [key: string, value: unknown, details?: Details]
type Decoder = (payload: Record<string,unknown>, ctx: ReadContext) => RawMetric[]
export interface Adapter extends Endpoint {
  decode: Decoder
  decodeResponse?: (payload: unknown, ctx: ReadContext) => RawMetric[]
  /** Earlier periods included alongside ongoing observations in a snapshot response. */
  decodeSnapshotArchive?: Decoder
  decodeWithdrawnCosts?: (payload: Record<string,unknown>,ctx: ReadContext) => readonly WithdrawnCost[]
  /** Verified account identifier from the billing profile read with these same credentials. */
  decodeBillingAccountId?: (payload: Record<string,unknown>) => string | undefined
  pagination?: {maxRequests: number; read(http: ProviderContext['http'],asOf: string): Promise<unknown>}
  resourceId?: (credentials: Readonly<Record<string,string>>) => string
  source?: string
  /** A forbidden optional read does not invalidate successful independent reports. */
  optionalPermission?: true
  /** A documented absence of an optional resource is an empty source. */
  optionalNotFound?: true
  /** A documented missing resource retires these current metrics only in its own scope. */
  notFoundResourceRefresh?: readonly ResourceMetricRefresh[]
  /** Successful reads replace these current metric families. Keys are relative to the provider. */
  refreshMetrics?: readonly string[]
  /** Descendant or exact resource families corroborated by the decoded snapshot payload. */
  decodeResourceRefresh?: (payload:Record<string,unknown>,ctx:ReadContext)=>readonly ResourceMetricRefresh[]
  /** Separately validated snapshot details delivered in the same HTTP response as this source. */
  embeddedReport?: {source:string;decode:(payload:Record<string,unknown>,ctx:ReadContext)=>{
    metrics:RawMetric[];refresh?:readonly ResourceMetricRefresh[]
  }}
  snapshot?: false
  allowEmpty?: true
}
export type SupplementalAdapter = Adapter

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

export const adapters = new Map<string,Adapter>([
  ['supabase', supabaseAdapter],
  ['aws', awsAdapter],
  ['oci', ociUsageAdapter],
  ...additionalAdapters,
  ...waveAdapters,
  ['brevo',brevoToday],
  ['mailgun',mailgunPrimaryAdapter],
  ...usageExpansionAdapters,
  ...cloudCdnAdapters,
  ['scaleway', scalewayConsumption],
  ...billingUsageAdapters,
  ...organizationUsageAdapters,
  ['deepseek', {path:'/user/balance', auth:'bearer', decode:deepseek}],
  ['openrouter', openRouterCredits],
  ['resend', resendUsageAdapter],
  ['upstash', {path:'/v2/redis/stats/{databaseId}?period=1h', auth:'basic', decode:upstashStats}],
  ['digitalocean', digitalOceanBalanceAdapter],
  ['elevenlabs', elevenlabsSubscriptionAdapter]
])
