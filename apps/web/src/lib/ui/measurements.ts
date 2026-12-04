import { formatMoney, formatNumber, formatQuantity, isPlainMessageKey, t, type Locale } from '$lib/i18n';
import { findProvider, providerText } from '$lib/providers';
import type { Conversion } from '../../../../../packages/pricing/src/index.ts';

export interface Measurement {
  connectionId: string;
  connectionLabel: string;
  providerId: string;
  metricId: string;
  value: string;
  kind: string;
  unit: string;
  currency: string | null;
  source: string;
  quality: string;
  observedAt: string;
  resourceId: string;
  resourceName?: string | null;
  coverage: string;
  completeness: string;
  periodStart: string | null;
  periodEnd: string | null;
  reportedDate?: string | null;
  resetAt?: string | null;
  displayConversion?: Conversion & { target: string; asOfDate?: string };
}

const qualityKeys = {
  actual: 'metric.actual',
  estimated: 'metric.estimated',
  forecast: 'metric.forecast',
  manual: 'metric.manual',
  unavailable: 'metric.unavailable'
} as const;

const sourceKeys = {
  api: 'metric.api',
  fixture: 'metric.fixture',
  mcp: 'metric.mcp',
  catalog: 'metric.catalog',
  manual: 'metric.manual'
} as const;

const coverageKeys = {
  account: 'metric.account',
  resource: 'metric.resource',
  key: 'metric.key',
  project: 'metric.project'
} as const;

const completenessKeys = {
  complete: 'metric.complete',
  partial: 'metric.partial',
  unknown: 'metric.unknown'
} as const;

const unitKeys = {
  bytes: 'metric.bytes',
  ms: 'metric.milliseconds',
  units: 'metric.units',
  credits: 'metric.credits',
  count: 'metric.count',
  percent: 'metric.percent',
  seconds: 'metric.seconds',
  minutes: 'metric.minutes',
  hours: 'metric.hours',
  days: 'metric.days',
  gigabytes: 'metric.gigabytes',
  megabytes: 'metric.megabytes',
  megabyte_days: 'metric.megabyteDays',
  cpu_millicore_seconds: 'metric.cpuMillicoreSeconds',
  mib_seconds: 'metric.mibSeconds',
  credits_per_hour: 'metric.creditsPerHour',
  tflops: 'metric.tflops',
  gb_minutes: 'metric.gigabyteMinutes',
  compute_units: 'metric.computeUnits',
  diem: 'metric.diem',
  images: 'metric.images',
  vcpu_hours: 'metric.vcpuHours',
  vcpu_minutes: 'metric.vcpuMinutes',
  gib_hours: 'metric.gibHours',
  gpu_hours: 'metric.gpuHours',
  cores: 'metric.cores',
  requests_per_second: 'metric.requestsPerSecond',
  requests_per_minute: 'metric.requestsPerMinute',
  runs_per_day: 'metric.runsPerDay',
  connections_per_second: 'metric.connectionsPerSecond',
  packets_per_second: 'metric.packetsPerSecond',
  commands_per_second: 'metric.commandsPerSecond',
  bytes_per_second: 'metric.bytesPerSecond',
  operations_per_second: 'metric.operationsPerSecond',
  compute_unit_seconds: 'metric.computeUnitSeconds',
  byte_hours: 'metric.byteHours',
  byte_months: 'metric.byteMonths',
  branch_hours: 'metric.branchHours',
  branch_months: 'metric.branchMonths',
  capacity_microseconds: 'metric.capacityMicroseconds',
  rows: 'metric.rows',
  requests: 'metric.requests',
  tokens: 'metric.tokens',
  messages: 'metric.messages',
  emails: 'metric.emails',
  commands: 'metric.commands',
  characters: 'metric.characters',
  xno: 'metric.xno'
} as const;

const moneyRateKeys = {
  money_per_hour:'metric.perHour',
  money_per_minute:'metric.perMinute',
  money_per_unit:'metric.perUnit'
} as const;

const kindKeys = {
  delta: 'metric.delta',
  counter: 'metric.counter',
  gauge: 'metric.gauge',
  limit: 'metric.limit',
  balance: 'metric.balance',
  cost: 'metric.cost',
  period_total: 'metric.periodTotal'
} as const;

const connectionStatusKeys = {
  pending: 'connections.statusPending',
  connected: 'connections.statusConnected',
  partial: 'connections.statusPartial',
  paused: 'connections.statusPaused'
} as const;

const collectionErrorKeys = {
  invalid_credentials: 'connections.failedCredential',
  upstream_error: 'connections.failedUpstream',
  timeout: 'connections.failedTimeout',
  invalid_response: 'connections.failedResponse',
  rate_limited: 'connections.failedRateLimit',
  billing_limit: 'connections.openaiBillingLimit',
  vercel_organization_billed: 'connections.vercelOrganizationBilled',
  vercel_team_report_unavailable: 'connections.vercelTeamReportUnavailable',
  plan_required: 'providerDashboard.plan',
  unauthorized: 'connections.failedPermission',
  invalid_timestamp: 'connections.failedResponse',
  response_too_large: 'connections.failedResponse',
  unsupported_cursor: 'connections.failedResponse'
} as const;

const alertKindKeys = {
  connection_failed: 'alerts.connectionFailed',
  low_balance: 'alerts.lowBalance',
  no_data: 'alerts.noData',
  quota_threshold: 'alerts.quotaThreshold',
  budget_threshold: 'alerts.budgetThreshold'
} as const;

export const categoryKeys = {
  ai: 'providers.categoryAi',
  cloud: 'providers.categoryCloud',
  database: 'providers.categoryDatabase',
  communication: 'providers.categoryCommunication',
  messaging: 'providers.categoryMessaging',
  email: 'providers.categoryEmail',
  testing: 'providers.categoryTesting',
  data: 'providers.categoryData',
  platform: 'providers.categoryPlatform',
  developer_tools: 'providers.categoryDeveloperTools'
} as const;

export const capabilityKeys = {
  usage: 'providers.capabilityUsage',
  quota: 'providers.capabilityQuota',
  cost: 'providers.capabilityCost',
  balance: 'providers.capabilityBalance',
  subscription: 'providers.capabilitySubscription'
} as const;

export const authKeys = {
  aws_sigv4: 'providers.authAwsSigv4',
  oci_signing_key: 'providers.authOciSigningKey',
  oauth_client_credentials: 'providers.authOAuthClientCredentials',
  api_key: 'providers.authApiKey',
  api_token: 'providers.authApiToken',
  manual: 'providers.authManual',
  basic: 'providers.authBasic'
} as const;

export const verificationLevelKeys = {
  planned: 'providers.verificationPlanned',
  experimental: 'providers.verificationExperimental',
  beta: 'providers.verificationBeta',
  verified: 'providers.verificationVerified'
} as const;

export function lookup<Value>(labels: Readonly<Record<string, Value>>, key: string): Value | undefined {
  return Object.hasOwn(labels, key) ? labels[key] : undefined;
}

export function providerName(locale: Locale, id: string): string {
  return findProvider(id) ? providerText(locale, id, 'name') : id;
}

export function metricName(locale: Locale, row: Pick<Measurement,'providerId' | 'metricId'>): string {
  return providerText(locale, row.providerId, row.metricId);
}

export function metricValue(locale: Locale, row: Measurement): string {
  if (row.quality === 'unavailable' || (!row.currency && (row.unit === 'money' || lookup(moneyRateKeys,row.unit)))) {
    return t(locale, 'common.emptyValue');
  }
  if (row.currency) return formatMoney(locale, row.currency, row.value);
  return formatNumber(locale, row.value, row.unit === 'xno' ? { maximumFractionDigits: 100 } : undefined);
}

export function measurementReading(locale: Locale, row: Measurement): string {
  if (row.quality === 'unavailable') return t(locale, 'common.emptyValue');
  if (!row.currency && (row.unit === 'bytes' || row.unit === 'ms')) return formatQuantity(locale, row.value, row.unit);
  return [metricValue(locale, row), metricUnit(locale, row)].filter(Boolean).join(' ');
}

export function exactReading(locale: Locale, row: Measurement): string | undefined {
  const rate = lookup(moneyRateKeys,row.unit);
  if (row.quality === 'unavailable' || (!row.currency && (row.unit === 'money' || rate))) return;
  const value = /^-?\d+(?:\.\d+)?$/.test(row.value)
    ? formatNumber(locale, row.value, { maximumFractionDigits: 100 }) : row.value;
  return [value, row.currency ?? metricUnit(locale, row), rate ? t(locale,rate) : ''].filter(Boolean).join(' ');
}

export function metricUnit(locale: Locale, row: Pick<Measurement, 'unit' | 'currency'>): string {
  const rate = lookup(moneyRateKeys,row.unit);
  if (rate) return row.currency ? t(locale,rate) : '';
  const key = lookup(unitKeys, row.unit);
  return row.currency || row.unit === 'money' ? '' : key ? t(locale, key) : row.unit;
}

export function measurementQuality(locale: Locale, quality: string): string {
  return t(locale, lookup(qualityKeys, quality) ?? 'common.unknown');
}

export function measurementSource(locale: Locale, source: string): string {
  return t(locale, lookup(sourceKeys, source) ?? 'common.unknown');
}

export function measurementCoverage(locale: Locale, coverage: string): string {
  return t(locale, lookup(coverageKeys, coverage) ?? 'common.unknown');
}

export function measurementCompleteness(locale: Locale, completeness: string): string {
  return t(locale, lookup(completenessKeys, completeness) ?? 'metric.unknown');
}

export function measurementKind(locale: Locale, kind: string): string {
  return t(locale, lookup(kindKeys, kind) ?? 'common.unknown');
}

export function connectionStatus(locale: Locale, status: string): string {
  return t(locale, lookup(connectionStatusKeys, status) ?? 'common.unknown');
}

export function collectionError(locale: Locale, code: string): string {
  const key = lookup(collectionErrorKeys, code);
  if (key) return t(locale, key);
  return t(locale, isPlainMessageKey(code) ? code : 'connections.failedInternal');
}

export function alertKind(locale: Locale, kind: string): string {
  return t(locale, lookup(alertKindKeys, kind) ?? 'common.unknown');
}

export function measurementKey(row: Measurement, historical = false): string {
  return JSON.stringify([row.connectionId, row.resourceId, row.metricId, row.currency, row.periodStart, row.periodEnd,
    historical ? row.observedAt : null]);
}
