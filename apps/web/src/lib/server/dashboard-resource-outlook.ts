import { quotaUtilizationPercent } from '../../../../../packages/plugin-sdk/src/quota.ts';
import { parseDecimal } from '../../../../../packages/pricing/src/decimal.ts';
import { providerCatalog } from '../../../../../packages/providers/src/catalog.ts';
import { allowanceForecastProviders, allowanceForecastRuleForMetric, cloudflareWorkersAllowanceForecastRules, loadAllowanceForecasts,
  type AllowanceForecastRow } from './allowance-forecasts.ts';
import { balanceForecastProviders, loadBalanceForecasts, type BalanceForecastRow } from './balance-forecasts.ts';
import type { QuotaWindowView } from './quota-windows.ts';

type ForecastPreview<Row> = { rows: Row[]; truncated: boolean; more: boolean };
type AllowancePreviewRow = AllowanceForecastRow & { utilizationPercent: string | null };
type Connection = { id: string; providerId: string; status: string };
type Utilization = { percent: string; numerator: bigint; denominator: bigint };

export interface DashboardResourceOutlook {
  balances: ForecastPreview<BalanceForecastRow> | null;
  allowances: ForecastPreview<AllowancePreviewRow> | null;
  freeQuotas: { rows: QuotaWindowView[]; more: boolean };
}

const displayLimit = 6;
// Rank a bounded set of candidates. The extra database row only detects overflow.
const forecastCandidateLimit = 12;
const balanceProviders = new Set<string>(balanceForecastProviders);
const allowanceProviders = new Set<string>(allowanceForecastProviders);
const snapshotGrace = new Map(providerCatalog.filter(provider => !provider.synthetic).flatMap(provider =>
  provider.jobs.filter(job => job.id === 'snapshot').map(job => [provider.id, 2_000 * job.intervalSeconds] as const)));
const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
const earliest = (a: string | null, b: string | null) => a && b ? compare(a, b) : Number(!a) - Number(!b);

function utilization(used: string, limit: string): Utilization | null {
  try {
    const usage = parseDecimal(used);
    const capacity = parseDecimal(limit);
    const percent = quotaUtilizationPercent({ used, limit, limitKind: 'finite' });
    if (percent === null) return null;
    return { percent, numerator: usage.coefficient * 10n ** BigInt(capacity.scale),
      denominator: capacity.coefficient * 10n ** BigInt(usage.scale) };
  } catch {
    return null;
  }
}

// The formatted percentage can suppress small differences. Rank the unrounded ratios.
function highestUtilization(a: Utilization | null, b: Utilization | null) {
  if (!a || !b) return Number(!a) - Number(!b);
  const difference = b.numerator * a.denominator - a.numerator * b.denominator;
  return difference < 0n ? -1 : difference > 0n ? 1 : 0;
}

const emptyPreview = <Row>(): ForecastPreview<Row> => ({ rows: [], truncated: false, more: false });

async function balancePreview(db: D1Database, now: Date, connectionIds: string[]) {
  if (!connectionIds.length) return emptyPreview<BalanceForecastRow>();
  try {
    const { rows, truncated } = await loadBalanceForecasts(db, { now, preview: { connectionIds, limit: forecastCandidateLimit } });
    rows.sort((a, b) => Number(b.reason === 'nonpositive_balance') - Number(a.reason === 'nonpositive_balance') ||
      earliest(a.exhaustionAt, b.exhaustionAt) || Number(a.balance === null) - Number(b.balance === null) ||
      compare(b.observedAt ?? '', a.observedAt ?? '') || compare(a.connectionId, b.connectionId));
    return { rows: rows.slice(0, displayLimit), truncated, more: truncated || rows.length > displayLimit };
  } catch {
    console.warn('dashboard_balance_forecasts_unavailable');
    return null;
  }
}

async function allowancePreview(db: D1Database, now: Date, connectionIds: string[], cloudflareConnectionIds: string[]) {
  if (!connectionIds.length && !cloudflareConnectionIds.length) return emptyPreview<AllowancePreviewRow>();
  try {
    const { rows, truncated } = await loadAllowanceForecasts(db, {
      now, preview: { connectionIds, cloudflareConnectionIds, limit: forecastCandidateLimit }
    });
    const ranked = rows.filter(row => row.providerId !== 'cloudflare' || row.usageThrough !== undefined)
      .map(row => ({ row, usage: utilization(row.used, row.limit) }));
    ranked.sort((a, b) => Number(b.row.reason === 'at_limit') - Number(a.row.reason === 'at_limit') ||
      earliest(a.row.projectedLimitAt, b.row.projectedLimitAt) || highestUtilization(a.usage, b.usage) ||
      earliest(a.row.resetAt, b.row.resetAt) || compare(a.row.connectionId, b.row.connectionId) ||
      compare(a.row.metricId, b.row.metricId) || compare(a.row.scopeId, b.row.scopeId));
    return { rows: ranked.slice(0, displayLimit).map(({ row, usage }) => ({ ...row, utilizationPercent: usage?.percent ?? null })),
      truncated, more: truncated || ranked.length > displayLimit };
  } catch {
    console.warn('dashboard_allowance_forecasts_unavailable');
    return null;
  }
}

function quotaIdentity(row: QuotaWindowView) {
  return JSON.stringify([row.connectionId, row.providerId, row.metricKey, row.scope, row.scopeId, row.kind, row.unit, row.currency,
    row.windowType, row.windowCadence ?? null, row.windowId, row.windowStart, row.windowEnd, row.resetAt, row.timezone, row.sourceRef]);
}

function isPresentedAllowance(window: QuotaWindowView, allowances: readonly AllowancePreviewRow[]) {
  const cloudflare = window.providerId === 'cloudflare';
  const rule = cloudflare ? cloudflareWorkersAllowanceForecastRules.find(rule => rule.metricId === window.metricKey)
    : allowanceForecastRuleForMetric(window.metricKey);
  return rule && window.providerId === rule.providerId && window.sourceRef === rule.source && window.kind === 'included' &&
    window.scope === rule.scope && window.unit === rule.unit && window.currency === null &&
    window.windowType === (cloudflare ? 'billing' : 'calendar') && window.windowCadence === 'month' &&
    window.timezone === (cloudflare ? null : 'UTC') && window.windowEnd === window.resetAt &&
    window.windowId === 'start:' + window.windowStart && allowances.some(row => row.providerId === window.providerId &&
      row.connectionId === window.connectionId && row.metricId === window.metricKey && row.scopeId === window.scopeId &&
      row.windowStart === window.windowStart && row.resetAt === window.resetAt && row.observedAt === window.observedAt &&
      row.used === window.used && row.limit === window.limit);
}

function freeQuotaPreview(connections: ReadonlyMap<string, string>, windows: readonly QuotaWindowView[],
  allowances: readonly AllowancePreviewRow[], now: number) {
  const distinct = new Map<string, { row: QuotaWindowView; usage: Utilization }>();
  for (const window of windows) {
    const grace = snapshotGrace.get(window.providerId);
    if (grace === undefined || connections.get(window.connectionId) !== window.providerId || window.availability !== 'available' ||
      (window.kind !== 'free_tier' && window.kind !== 'included') || window.quality !== 'actual' || window.coverage !== 'complete' ||
      window.limitKind !== 'finite' || window.used === null || window.limit === null) continue;
    const observed = Date.parse(window.observedAt);
    if (!Number.isFinite(observed) || observed > now || now - observed >= grace ||
      (window.windowStart !== null && !(Date.parse(window.windowStart) <= observed)) ||
      [window.windowEnd, window.resetAt].some(boundary => boundary !== null && !(Date.parse(boundary) > now))) continue;
    const usage = utilization(window.used, window.limit);
    if (!usage || isPresentedAllowance(window, allowances)) continue;
    const identity = quotaIdentity(window);
    const current = distinct.get(identity)?.row;
    if (!current || current.observedAt < window.observedAt) {
      distinct.set(identity, { row: { ...window, utilizationPercent: usage.percent }, usage });
    }
  }
  const ranked = [...distinct].sort(([a, left], [b, right]) => highestUtilization(left.usage, right.usage) ||
    earliest(left.row.resetAt ?? left.row.windowEnd, right.row.resetAt ?? right.row.windowEnd) ||
    compare(right.row.observedAt, left.row.observedAt) || compare(a, b));
  return { rows: ranked.slice(0, displayLimit).map(([, { row }]) => row), more: ranked.length > displayLimit };
}

export async function loadDashboardResourceOutlook(db: D1Database, options: {
  now: Date; connections: readonly Connection[]; windows: readonly QuotaWindowView[];
}): Promise<DashboardResourceOutlook> {
  const { now, connections, windows } = options;
  const eligible = new Map(connections.filter(row => row.status !== 'paused' && snapshotGrace.has(row.providerId))
    .map(row => [row.id, row.providerId]));
  const wallets: string[] = [];
  const includedAllowances: string[] = [];
  const workersAllowances: string[] = [];
  for (const [id, providerId] of eligible) {
    if (balanceProviders.has(providerId)) wallets.push(id);
    if (allowanceProviders.has(providerId)) includedAllowances.push(id);
    if (providerId === 'cloudflare') workersAllowances.push(id);
  }
  const [balances, allowances] = await Promise.all([
    balancePreview(db, now, wallets), allowancePreview(db, now, includedAllowances, workersAllowances)
  ]);
  return { balances, allowances, freeQuotas: freeQuotaPreview(eligible, windows, allowances?.rows ?? [], now.getTime()) };
}
