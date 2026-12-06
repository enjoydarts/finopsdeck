/** Internal monetary model informed by FOCUS 1.4. All values are exact decimal strings. */
export interface CostAmounts {
  billedCost?: string;
  effectiveCost?: string;
  listCost?: string;
  contractedCost?: string;
}

export interface OpenRouterActivityBreakdown {
  readonly providers: readonly {label: string; amount: string}[];
  readonly models: readonly {label: string; amount: string}[];
}

export type VercelChargeKind = 'usage' | 'adjustment' | 'non_usage' | 'unclassified';

export interface VercelCostBreakdownItem {
  readonly id: string;
  readonly label: string;
  readonly amount: string;
}

export interface VercelProductUsageItem {
  readonly id: string;
  readonly unit: string;
  readonly quantity: string;
  readonly effectiveCost: string;
}

export interface VercelCostBreakdownEvidence {
  readonly products?: readonly VercelCostBreakdownItem[];
  /** Present with products for a verified partition. Each entry covers every row of that SKU. */
  readonly productUsage?: readonly VercelProductUsageItem[];
  readonly teams?: readonly VercelCostBreakdownItem[];
  /** Included with teams. Sum of BilledCost for rows that explicitly have a null SubAccountId. */
  readonly teamUnallocated?: string;
}

export const vercelBreakdownMaxGroups = 128;
export const vercelBreakdownMaxBytes = 16_384;

export function isVercelBreakdownText(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 256 && value.trim() === value &&
    value.isWellFormed() && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value);
}

const currencyCodes = new Set(Intl.supportedValuesOf('currency'));
const monetaryUnits = /\p{Sc}|(?<![\p{L}\p{M}])(?:MIUs?|managed[\s_-]+infrastructure[\s_-]+units?|credits?|dollars?|cents?|money|currency)(?![\p{L}\p{M}])/iu;

export function isVercelConsumedUnit(value: unknown): value is string {
  if (!isVercelBreakdownText(value) || monetaryUnits.test(value)) return false;
  const tokens = value.split(/[^\p{L}\p{M}]+/u);
  return !tokens.some(token => currencyCodes.has(token.toUpperCase()));
}

export interface CostEvidence extends CostAmounts {
  /** Classification of all BilledCost rows in a single Vercel FOCUS daily report. */
  vercelChargeKind?: VercelChargeKind;
  /** Complete native SKU and team BilledCost groupings from the same daily report, when available. */
  vercelBreakdown?: VercelCostBreakdownEvidence;
  /** Whether the complete source rows behind this amount identify a correction or a signed adjustment. */
  adjustment?: boolean;
  /** The billed amount covers one product's closed day even when the overall account partition is partial. */
  productBilledCostComplete?: true;
  /** Optional zone attribution of a complete Cloudflare daily billed amount, in the same currency. */
  cloudflareZoneBilledCost?: {
    zones: readonly {id: string; name: string; amount: string}[];
    unattributed: string;
  };
  /** Complete provider-name and model-permaslug views of the same OpenRouter credit spend in USD. */
  openRouterActivityBreakdown?: OpenRouterActivityBreakdown;
  /** Transient inputs from the GitHub usage summary row that supplied this SKU's reported net amount. */
  githubSku?: {gross?: string; discount?: string; quantity?: string; rate?: string};
  reportSource?: 'anthropic-console-cost-report' | 'anthropic-enterprise-cost-report' | 'fal-account-focus' | 'fal-organization-focus' | 'tavily-organization-usage';
  billingAccountId?: string;
  billingPeriodStart?: string;
  billingPeriodEnd?: string;
  serviceName?: string;
  focusInputVersion?: string;
}

export interface CostRecord extends Required<{[K in keyof CostAmounts]: string | null}> {
  connectionId: string;
  sourceRecordKey: string;
  sourceRevision: string | null;
  mappingVersion: string;
  focusInputVersion: string | null;
  sourceType: 'native_focus' | 'provider_api' | 'estimate' | 'manual';
  sourceRef: string;
  billingAccountKey: string | null;
  billingCurrency: string;
  billingPeriodStart: string | null;
  billingPeriodEnd: string | null;
  chargePeriodStart: string | null;
  chargePeriodEnd: string | null;
  /** The provider's calendar date when the exact charge boundary is unspecified. */
  reportedDate?: string | null;
  reportedCost: string | null;
  estimatedCost: string | null;
  manualCost: string | null;
  serviceName: string | null;
  resourceId: string | null;
  metricId: string;
  grain: 'daily' | 'billing_cycle' | 'month_to_date';
  scope: 'account' | 'resource';
  completeness: 'complete' | 'partial' | 'unknown';
  observedAt: string;
}
