import type { QuotaWindow } from '../../../../../packages/plugin-sdk/src/quota.ts';
import { utcCalendarMonth } from '../../../../../packages/plugin-sdk/src/index.ts';
import { allowanceForecastRuleForMetric, allowanceInteger, currentAllowanceWindow,
  hasNewerAllowanceWindow } from './allowance-forecast-sources.ts';

interface Lease {
  connectionId:string;
  generation:number;
  leaseToken:string;
}

/** Sample only the indivisible monthly email counter and limit from the same provider response. */
export function scopedAllowanceSampleWrites(db:D1Database,lease:Lease,quotas:readonly QuotaWindow[]):D1PreparedStatement[] {
  const samples = quotas.flatMap(quota=>{
    const rule = allowanceForecastRuleForMetric(quota.metricKey);
    if (!rule || rule.providerId === 'turso' || quota.connectionId !== lease.connectionId ||
      quota.scope !== rule.scope || !rule.scopePattern.test(quota.scopeId) || quota.sourceRef !== rule.source ||
      quota.kind !== 'included' || quota.unit !== rule.unit || quota.currency !== null ||
      quota.quality !== 'actual' || quota.coverage !== 'complete' || quota.limitKind !== 'finite' ||
      quota.limit === null || quota.used === null || !allowanceInteger.test(quota.limit) || !allowanceInteger.test(quota.used) ||
      quota.windowType !== 'calendar' || quota.windowCadence !== 'month' || quota.timezone !== 'UTC') return [];
    const {periodStart,periodEnd} = utcCalendarMonth(quota.observedAt);
    if (quota.windowStart !== periodStart || quota.windowEnd !== periodEnd || quota.resetAt !== periodEnd) return [];
    return [[rule.providerId,quota.metricKey,quota.scopeId,rule.scope,rule.source,periodStart,periodEnd,
      quota.observedAt,quota.used,quota.limit,JSON.stringify([quota.scopeId,quota.limit])]];
  });
  if (!samples.length) return [];

  return [db.prepare(`WITH incoming AS (
    SELECT value ->> '$[0]' AS provider_id,value ->> '$[1]' AS metric_id,value ->> '$[2]' AS scope_id,value ->> '$[3]' AS scope,
      value ->> '$[4]' AS source_ref,value ->> '$[5]' AS window_start,value ->> '$[6]' AS reset_at,
      value ->> '$[7]' AS observed_at,value ->> '$[8]' AS used,value ->> '$[9]' AS quota_limit,value ->> '$[10]' AS signature
    FROM json_each(?1)
  )
  INSERT INTO scoped_allowance_forecast_samples(connection_id,metric_id,scope_id,sample_day,observed_at,plan_signature,
    generation,window_start,sequence_start,used)
  SELECT c.id,i.metric_id,i.scope_id,substr(i.observed_at,1,10),i.observed_at,i.signature,c.generation,i.window_start,
    CASE WHEN p.plan_signature=i.signature AND p.generation=c.generation AND p.window_start=i.window_start
      AND q.quota_limit=i.quota_limit AND NOT ${hasNewerAllowanceWindow('i.observed_at')}
      AND (length(q.used)<length(i.used) OR (length(q.used)=length(i.used) AND q.used<=i.used))
      THEN p.sequence_start ELSE i.observed_at END,i.used
  FROM connections c CROSS JOIN incoming i
  LEFT JOIN scoped_allowance_forecast_samples p ON p.connection_id=c.id AND p.metric_id=i.metric_id AND p.scope_id=i.scope_id
    AND p.sample_day=(SELECT max(sample_day) FROM scoped_allowance_forecast_samples previous
      WHERE previous.connection_id=c.id AND previous.metric_id=i.metric_id AND previous.scope_id=i.scope_id)
  LEFT JOIN quota_windows q ON q.connection_id=c.id AND q.scope=i.scope AND q.scope_id=i.scope_id AND q.metric_key=i.metric_id
    AND q.source_ref=i.source_ref AND q.unit='emails' AND q.window_id='start:' || i.window_start
    AND q.window_start=i.window_start AND q.window_end=i.reset_at AND q.reset_at=i.reset_at AND ${currentAllowanceWindow}
  WHERE c.id=?2 AND c.generation=?3 AND c.lease_token=?4 AND c.status<>'paused' AND c.provider_id=i.provider_id
    AND (p.observed_at IS NULL OR p.observed_at<i.observed_at) AND (q.observed_at IS NULL OR q.observed_at<i.observed_at)
  ON CONFLICT(connection_id,metric_id,scope_id,sample_day) DO UPDATE SET
    observed_at=excluded.observed_at,plan_signature=excluded.plan_signature,generation=excluded.generation,
    window_start=excluded.window_start,sequence_start=excluded.sequence_start,used=excluded.used
  WHERE excluded.sequence_start<>scoped_allowance_forecast_samples.sequence_start
  `).bind(JSON.stringify(samples),lease.connectionId,lease.generation,lease.leaseToken)];
}
