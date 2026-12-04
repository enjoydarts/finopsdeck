// Earlier collectors inferred these five limits from metering. Only the
// Workers limits now carry bounds from a verified monthly subscription.
const workersMeters = [['requests', 'requests'], ['cpu_ms', 'ms']] as const;
const workersLimitId = (meter: string) => `cloudflare.workers_standard_included_${meter}`;
const workersMeterId = (meter: string) => `cloudflare.workers_standard_metered_${meter}`;
const allowanceLimitIds = [
  ...workersMeters.map(([meter]) => workersLimitId(meter)),
  'cloudflare.r2_standard_included_class_a', 'cloudflare.r2_standard_included_class_b', 'cloudflare.r2_standard_included_storage'
].map(id => `'${id}'`).join(',');
const allowanceMeterIds = [
  ...workersMeters.map(([meter]) => workersMeterId(meter)),
  'cloudflare.r2_standard_metered_class_a', 'cloudflare.r2_standard_metered_class_b', 'cloudflare.r2_standard_metered_storage'
].map(id => `'${id}'`).join(',');

function cloudflareAllowanceMetric(currentOnly: boolean) {
  const now = "strftime('%Y-%m-%dT%H:%M:%fZ','now')";
  return `(m.metric_id NOT IN (${allowanceLimitIds}) OR (
    (${workersMeters.map(([meter, unit]) => `(m.metric_id = '${workersLimitId(meter)}' AND m.unit = '${unit}')`).join(' OR ')})
    AND m.kind = 'limit' AND m.source = 'api' AND m.quality = 'actual' AND m.coverage = 'account'
    AND m.completeness = 'complete' AND m.currency = ''
    AND m.resource_id = 'account/billing-period/' || m.period_start
    AND m.period_start <= m.observed_at AND m.observed_at < m.period_end AND m.reset_at = m.period_end
    ${currentOnly ? `AND m.observed_at <= ${now} AND ${now} < m.period_end` : ''}
  ))`;
}

export const visibleCloudflareAllowanceMetric = cloudflareAllowanceMetric(false);
export const visibleCurrentCloudflareAllowanceMetric = cloudflareAllowanceMetric(true);

export function verifiedCloudflareWorkersQuotaWindow(q: 'm' | 'q') {
  const sources = workersMeters.map(([meter, unit]) => `(${q}.metric_key = '${workersMeterId(meter)}'
    AND ${q}.source_ref = 'cloudflare.workers-paid.${meter}' AND ${q}.unit = '${unit}')`).join(' OR ');
  return `(${q}.origin = 'provider' AND ${q}.scope = 'account' AND ${q}.scope_id = 'account'
    AND ${q}.kind = 'included' AND ${q}.limit_kind = 'finite' AND ${q}.quality = 'actual'
    AND ${q}.window_type = 'billing' AND ${q}.window_cadence = 'month'
    AND ${q}.window_start <= ${q}.observed_at AND ${q}.observed_at < ${q}.window_end
    AND ${q}.reset_at = ${q}.window_end AND (${sources}))`;
}

export function visibleCloudflareAllowanceWindow(alias: 'm' | 'q') {
  return `(${alias}.origin <> 'provider' OR ${alias}.metric_key NOT IN (${allowanceMeterIds})
    OR ${verifiedCloudflareWorkersQuotaWindow(alias)})`;
}
