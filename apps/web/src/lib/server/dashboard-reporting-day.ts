export const cloudflareDailyMetric = "m.metric_id GLOB 'cloudflare.daily_*billed_usage_cost'";

export function dashboardReportingDay(includeCloudflareDailyCosts: boolean) {
  // These account cost reports supply exact UTC bounds in place of a date label.
  const utcAccountMetric = "m.metric_id IN ('anthropic.daily_cost','oci.daily_cost','openrouter.daily_inference_cost')" +
    (includeCloudflareDailyCosts ? ' OR ' + cloudflareDailyMetric : '');
  const utcDayMetric = `((m.coverage = 'account' AND (${utcAccountMetric}))
    OR (m.coverage = 'resource' AND m.metric_id IN ('oci.daily_service_cost','oci.daily_resource_cost')))`;
  return `COALESCE(m.reported_date,CASE
    WHEN ${utcDayMetric} AND m.kind = 'cost' AND m.source = 'api' AND m.quality = 'actual'
      AND substr(m.period_start,11) = 'T00:00:00.000Z'
      AND m.period_end = strftime('%Y-%m-%dT%H:%M:%fZ',m.period_start,'+1 day') AND m.period_end <= m.observed_at
    THEN substr(m.period_start,1,10) END)`;
}
