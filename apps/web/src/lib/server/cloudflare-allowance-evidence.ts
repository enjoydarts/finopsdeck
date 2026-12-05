import { cloudflareWorkersPaidMeters } from '../../../../../packages/providers/cloudflare/workers-paid-meters.ts';

const paidMeters = cloudflareWorkersPaidMeters.map(meter => ({
  ...meter, limitId: 'cloudflare.' + meter.includedKey, meterId: 'cloudflare.' + meter.meteredKey
}));

const r2MeterIds = [
  'cloudflare.r2_standard_metered_class_a', 'cloudflare.r2_standard_metered_class_b', 'cloudflare.r2_standard_metered_storage'
];

// Hide earlier inferred allowances while preserving explicit raw exports.
const allowanceLimitIds = [
  ...paidMeters.map(meter => meter.limitId),
  'cloudflare.r2_standard_included_class_a', 'cloudflare.r2_standard_included_class_b', 'cloudflare.r2_standard_included_storage'
].map(id => `'${id}'`).join(',');
const allowanceMeterIds = [
  ...paidMeters.map(meter => meter.meterId),
  ...r2MeterIds
].map(id => `'${id}'`).join(',');

function cloudflareAllowanceMetric(currentOnly: boolean) {
  const now = "strftime('%Y-%m-%dT%H:%M:%fZ','now')";
  const metrics = paidMeters.map(({ product, limitId, unit, allowance }) => `(
    m.metric_id = '${limitId}' AND m.unit = '${unit}'${product === 'workers' ? '' : ` AND m.value = '${allowance}'`})`).join(' OR ');
  return `((m.metric_id NOT IN (${r2MeterIds.map(id => `'${id}'`).join(',')}) OR (
    m.kind = 'period_total' AND m.source = 'api' AND m.quality = 'actual' AND m.coverage = 'account'
    AND m.period_start < m.period_end AND m.period_end <= m.observed_at
    AND m.resource_id = 'account/billing-period/' || m.period_start AND m.reset_at IS NULL
  )) AND (m.metric_id NOT IN (${allowanceLimitIds}) OR (
    (${metrics})
    AND m.kind = 'limit' AND m.source = 'api' AND m.quality = 'actual' AND m.coverage = 'account'
    AND m.completeness = 'complete' AND m.currency = ''
    AND m.resource_id = 'account/billing-period/' || m.period_start
    AND m.period_start <= m.observed_at AND m.observed_at < m.period_end AND m.reset_at = m.period_end
    ${currentOnly ? `AND m.observed_at <= ${now} AND ${now} < m.period_end` : ''}
  )))`;
}

export const visibleCloudflareAllowanceMetric = cloudflareAllowanceMetric(false);
export const visibleCurrentCloudflareAllowanceMetric = cloudflareAllowanceMetric(true);

function verifiedCloudflareQuotaWindow(q: 'm' | 'q', meters: readonly typeof paidMeters[number][]) {
  const sources = meters.map(({ product, meterId, unit, allowance, sourceRef }) => `(${q}.metric_key = '${meterId}'
    AND ${q}.source_ref = '${sourceRef}' AND ${q}.unit = '${unit}'${product === 'workers' ? '' :
      ` AND ${q}.quota_limit = '${allowance}' AND ${q}.coverage = 'complete'`})`).join(' OR ');
  return `(${q}.origin = 'provider' AND ${q}.scope = 'account' AND ${q}.scope_id = 'account'
    AND ${q}.kind = 'included' AND ${q}.limit_kind = 'finite' AND ${q}.quality = 'actual'
    AND ${q}.window_type = 'billing' AND ${q}.window_cadence = 'month'
    AND ${q}.window_start <= ${q}.observed_at AND ${q}.observed_at < ${q}.window_end
    AND ${q}.reset_at = ${q}.window_end AND (${sources}))`;
}

const workersMeters = paidMeters.filter(meter => meter.product === 'workers');

export function verifiedCloudflareWorkersQuotaWindow(q: 'm' | 'q') {
  return verifiedCloudflareQuotaWindow(q, workersMeters);
}

export function verifiedCloudflareWorkersPaidQuotaWindow(q: 'm' | 'q') {
  return verifiedCloudflareQuotaWindow(q, paidMeters);
}

export function visibleCloudflareAllowanceWindow(alias: 'm' | 'q') {
  return `(${alias}.origin <> 'provider' OR ${alias}.metric_key NOT IN (${allowanceMeterIds})
    OR ${verifiedCloudflareWorkersPaidQuotaWindow(alias)})`;
}
