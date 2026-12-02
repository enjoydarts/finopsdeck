import { accountUsageDays, calendarMonthSnapshotMetrics } from '../../../../../packages/providers/src/cost-mapping.ts';

// These account reports replace the full currency partition for a reporting period.
export const replacementCostMetricIds: readonly string[] = [
  ...accountUsageDays,...calendarMonthSnapshotMetrics,'upcloud.monthly_usage_cost'
];

export function noNewerReplacement(table: 'observations' | 'metric_current') {
  return `NOT EXISTS (SELECT 1 FROM ${table} recent
    WHERE recent.connection_id = m.connection_id AND recent.resource_id = m.resource_id
      AND recent.metric_id = m.metric_id AND recent.source = m.source AND recent.quality = m.quality
      AND recent.coverage = m.coverage AND recent.unit = m.unit
      AND recent.period_start IS m.period_start AND recent.period_end IS m.period_end AND recent.reported_date IS m.reported_date
      AND (COALESCE(recent.provider_updated_at,recent.observed_at),recent.observed_at) >
          (COALESCE(m.provider_updated_at,m.observed_at),m.observed_at))`;
}
