import type {CostEvidence} from './cost.ts'

export type Capability = 'usage' | 'quota' | 'cost' | 'balance' | 'subscription'
export type MetricKind = 'period_total' | 'counter' | 'gauge' | 'balance' | 'limit' | 'cost'
export const metricUnits = [
  'money', 'emails', 'requests', 'commands', 'characters', 'bytes', 'rows', 'ms',
  'units', 'tokens', 'credits', 'count', 'percent', 'seconds', 'minutes', 'cores',
  'requests_per_second', 'commands_per_second', 'runs_per_day', 'compute_unit_seconds', 'byte_hours', 'byte_months', 'branch_months', 'branch_hours',
  'megabyte_days', 'cpu_millicore_seconds', 'mib_seconds', 'capacity_microseconds', 'bytes_per_second', 'operations_per_second',
  'hours', 'vcpu_hours', 'gib_hours', 'gpu_hours', 'money_per_hour', 'money_per_minute',
  'days', 'gigabytes', 'compute_units', 'money_per_unit', 'diem', 'images', 'gb_minutes', 'vcpu_minutes',
  'megabytes', 'credits_per_hour', 'tflops', 'connections_per_second', 'packets_per_second', 'requests_per_minute', 'xno'
] as const
export type Unit = typeof metricUnits[number]
export interface CredentialField {
  readonly id: string
  readonly labelKey: string
  readonly kind: 'secret' | 'text'
  readonly format?: 'pem'
  readonly required: boolean
}
export interface ConnectionDefinition {
  readonly id: string
  readonly kind: 'aws_sigv4' | 'oci_signing_key' | 'oauth_client_credentials' | 'manual' | 'api_key' | 'api_token' | 'basic'
  readonly recommended: boolean
  readonly fields: readonly CredentialField[]
  readonly scopes: readonly string[]
  readonly docsUrl: string
  readonly risk: 'read_only' | 'broad' | 'unknown'
}
export interface JobDefinition {
  readonly id: string
  readonly intervalSeconds: number
  readonly minIntervalSeconds: number
  readonly maxRequests: number
  readonly capabilities: readonly Capability[]
}
export interface Manifest {
  readonly id: string
  readonly name: string
  readonly version: string
  readonly sdkVersion: string
  readonly category: string
  readonly docsUrl: string
  readonly verification: 'fixture_tested'
  readonly synthetic: boolean
  readonly capabilities: readonly Capability[]
  readonly allowedOrigins: readonly string[]
  readonly fields: readonly CredentialField[]
  readonly connections: readonly ConnectionDefinition[]
  readonly jobs: readonly JobDefinition[]
  readonly metrics: readonly {id: string; unit: Unit; kind: MetricKind}[]
}
export type ProviderSummary = Manifest
export interface ProviderObservation {
  metricId: string
  resourceId: string
  kind: MetricKind
  value: string
  unit: Unit
  currency?: string
  observedAt: string
  providerUpdatedAt?: string
  periodStart?: string
  periodEnd?: string
  reportedDate?: string
  resetAt?: string
  source: 'api' | 'fixture'
  quality: 'actual' | 'estimated' | 'manual'
  coverage: 'account' | 'resource'
  completeness: 'complete' | 'partial' | 'unknown'
  /** Plan evidence from the same response as this raw limit. */
  quotaLimitKind?: 'finite' | 'unlimited' | 'unknown'
  /** Stable provider account identifier for matching cumulative allowance observations. */
  quotaAccountId?: string
  costEvidence?: CostEvidence
}
export type ProviderErrorCode = 'unknown_provider' | 'invalid_credentials' | 'invalid_timestamp'
  | 'unauthorized' | 'rate_limited' | 'billing_limit' | 'upstream_error' | 'timeout' | 'response_too_large'
  | 'invalid_response' | 'invalid_manifest' | 'unsupported_cursor'
  | 'vercel_organization_billed' | 'vercel_team_report_unavailable'
export class ProviderError extends Error {
  readonly code: ProviderErrorCode
  readonly retryAt?: number
  readonly httpStatus?: number
  /** Source evidence from a collection which could not publish observations. */
  readonly sources?: readonly CollectionSource[]
  constructor(code: ProviderErrorCode, retryAt?: number, httpStatus?: number, sources?: readonly CollectionSource[]) {
    super(code)
    this.name = 'ProviderError'
    this.code = code
    this.retryAt = retryAt
    this.httpStatus = httpStatus
    this.sources = sources
  }
}

export interface ProviderContext {
  readonly now: string
  readonly resourceId: string
  /** Confirmed source currency, for reports whose API omits their denomination. */
  readonly billingCurrency?: string
  /** Bound to this connection and one statically reviewed route. */
  readonly http: {readonly origin?:string;get(page?: number | string): Promise<unknown>}
}
export interface DiscoveryPage {
  readonly capabilities: readonly Capability[]
  readonly resources: readonly {id: string; coverage: 'account' | 'resource'}[]
  readonly nextCursor?: string
}
export interface CollectionResource {
  readonly id: string
  readonly name: string
}
export interface WithdrawnCost {
  readonly metricId: string
  readonly resourceId: string
  readonly observedAt: string
  readonly reportedDate?: string
  readonly billingAccountId?: string
}
export interface ResourceMetricRefresh {
  readonly resourceId: string
  readonly metricIds: readonly string[]
  readonly descendants?: true
}
export const cloudflareWorkersAllowanceForecastMetricIds = [
  'cloudflare.workers_standard_metered_requests','cloudflare.workers_standard_metered_cpu_ms',
  'cloudflare.d1_metered_rows_read','cloudflare.d1_metered_rows_written',
  'cloudflare.kv_metered_keys_read','cloudflare.kv_metered_keys_written',
  'cloudflare.kv_metered_keys_deleted','cloudflare.kv_metered_list_requests'
] as const

export interface CloudflareWorkersAllowanceForecastEvidence {
  readonly metricId: typeof cloudflareWorkersAllowanceForecastMetricIds[number]
  /** Up to eight verified UTC midnight checkpoints, newest first, cumulative from the billing anchor. */
  readonly history: readonly (readonly [through: string, used: string])[]
  /** All matched rows for this meter reported USD under the verified self-serve Workers Paid subscription. */
  readonly usdPrices: boolean
}
export type NeonFreeComputePlan = 'free' | 'other' | 'unconfirmed'
export interface NeonFreeComputeProject {
  readonly resourceId: string
  readonly observedAt: string
  readonly reading: null | {
    readonly subscription: 'free_v2' | 'free_v3'
    readonly periodStart: string
    readonly periodEnd: string
    readonly usedCuSeconds: string
    readonly configuredLimitCuSeconds: string | null
  }
}
export interface NeonFreeStorageProject {
  readonly resourceId: string
  readonly observedAt: string
  readonly reading: null | {
    readonly usedBytes: string
    readonly branches: readonly {id:string;name:string;logicalBytes:string}[]
  }
}

export interface CollectionPage {
  /** Organization-wide project visibility confirmed at the start of a native Free inventory scan. */
  readonly neonFreeStorageOrgScope?: boolean
  /** Complete active branch logical storage per project, or an explicit withdrawal for that scan. */
  readonly neonFreeStorageProjects?: readonly NeonFreeStorageProject[]
  /** Organization eligibility read during the current snapshot scan. */
  readonly neonFreeComputePlan?: NeonFreeComputePlan
  /** One result per project detail attempted during a snapshot partition. */
  readonly neonFreeComputeProjects?: readonly NeonFreeComputeProject[]
  readonly observations: readonly ProviderObservation[]
  /** Internal receipt for a scoped, closed UTC day of posted AI/ML API model charges. */
  readonly aimlapiModelCostDay?: {
    readonly billingAccountId: string
    readonly postingDate: string
    readonly observedAt: string
    readonly status: 'complete' | 'invalid'
  }
  /** Account and receipts from an initial AI/ML API detailed-wallet snapshot and its requested closed UTC posting day. */
  readonly aimlapiWalletEvidence?: {
    readonly billingAccountId: string
    readonly observedAt: string
    readonly postingDate: string
    readonly debitObservedAt?: string
    readonly autoTopUpEnabled?: boolean
  }
  /** Verified Workers Paid consumption series accompanying current-period quota observations in this snapshot. */
  readonly cloudflareWorkersAllowanceForecast?: readonly CloudflareWorkersAllowanceForecastEvidence[]
  /** Receipt of the subscription confirmation or ineligibility used to refresh Workers Paid allowance metrics. */
  readonly cloudflareWorkersAllowanceCheckedAt?: string
  /** Requested UTC date (YYYY-MM-DD) of a validated account-wide OpenRouter Activity report, including an empty report. */
  readonly openRouterActivityDate?: string
  /** Internal identity and native day verified by the Kimi Admin API reader. */
  readonly moonshotBillingEvidence?: {
    readonly billingAccountId: string
    readonly currency: 'USD' | 'CNY'
    readonly reportedDate: string
  }
  /** Earlier periods from this snapshot, preserved without replacing current readings. */
  readonly historicalObservations?: readonly ProviderObservation[]
  /** Sorted original subscription IDs represented in the proved historical Cloudflare charge day. */
  readonly cloudflareBillingSubscriptionIds?: readonly string[]
  /** A Cloudflare billing receipt prevents using older quantities for these exact daily meters. */
  readonly cloudflareDailyMeterBlock?: {
    readonly reportedDate: string
    readonly metricIds: readonly string[]
  }
  /** Additional cost evidence projected from the same source without adding live metric snapshots. */
  readonly costObservations?: readonly ProviderObservation[]
  /** Cloudflare charge scopes whose monetary amount could not be established. */
  readonly cloudflareBillingOmissions?: {
    readonly billingAccountId: string
    readonly charges: readonly {
      readonly metricId: string
      readonly currency: string
      readonly billingPeriodStart: string | null
      readonly chargePeriodStart?: string
    }[]
  }
  /** UTC dates covered by a completed daily cost report, inclusive start and exclusive end (YYYY-MM-DD). */
  readonly completedDailyCostWindow?: {
    readonly start: string
    readonly end: string
    /** A validated account report receipt, including when the account total is unknown. */
    readonly accountReceipt?: {
      readonly billingAccountId: string
      readonly observedAt: string
      readonly completeness: 'complete' | 'partial' | 'unknown'
    }
  }
  /** The complete Vercel charges response contained no rows for the requested Pacific day. */
  readonly vercelEmptyBillingDay?: {
    readonly resourceId: string
    readonly periodStart: string
    readonly periodEnd: string
    readonly observedAt: string
  }
  /** A validated team billing report identified a different payer for this period. */
  readonly teamBillingScopeChange?: {
    readonly teamResourceId: string
    readonly periodStart: string
    readonly periodEnd: string
    readonly observedAt: string
  }
  /** Explicit provider withdrawals of previously issued cost documents. */
  readonly withdrawnCosts?: readonly WithdrawnCost[]
  readonly resources?: readonly CollectionResource[]
  /** Fixed inventory families whose entire scan is confirmed, including an empty family. */
  readonly completedResourcePrefixes?: readonly string[]
  readonly nextCursor?: string
  readonly error?: ProviderErrorCode
  readonly retryAt?: number
  /** Metric families completely refreshed by this page, including confirmed empty results. */
  readonly refreshMetricIds?: readonly string[]
  /** A successful source can replace current metrics within one resource scope. */
  readonly refreshResourceMetrics?: readonly ResourceMetricRefresh[]
  readonly sources?: readonly CollectionSource[]
}
export interface CollectionSource {
  readonly id: string
  readonly status: 'available' | 'no_data' | 'unavailable'
  readonly restriction?: 'plan_required'
  readonly error?: ProviderErrorCode
  /** Epoch milliseconds before this source can be read again, independent of the connection schedule. */
  readonly retryAt?: number
}
export interface ProviderPlugin {
  readonly manifest: Manifest
  validate(ctx: ProviderContext): Promise<{ok: true}>
  discover(ctx: ProviderContext, cursor?: string): Promise<DiscoveryPage>
  collect(ctx: ProviderContext, jobId: string, cursor?: string): Promise<CollectionPage>
}
