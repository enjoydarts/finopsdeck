import { forecastCost, type Forecast } from '../../../../../packages/pricing/src/index.ts';
import { utcDailyVariableCostSources } from '../../../../../packages/providers/src/forecast-sources.ts';

interface Series {
  connectionId: string;
  connectionLabel: string;
  providerId: string;
  metricId: string;
  currency: string;
  sourceRef: string;
}

interface DailyCost extends Series {
  periodStart: string;
  periodEnd: string;
  observedAt: string;
  amount: string | null;
}

type Projection = Series & Omit<Forecast, 'reason'> & {
  reason: Forecast['reason'] | 'stale_history';
  observedThrough: string;
  lastObservedAt: string;
  method: 'utc_daily_usage_run_rate';
  resourceId: 'account';
  coverage: 'account';
};

const day = 86_400_000;
const seriesLimit = 100;
const sampleLimit = 31 * seriesLimit;
const isoDate = (date: Date | string) => (typeof date === 'string' ? date : date.toISOString()).slice(0, 10);

export async function loadCurrentForecasts(db: D1Database, options: { now?: Date; connectionId?: string } = {}) {
  const now = options.now ?? new Date();
  const today = isoDate(now);
  const periodStart = today.slice(0, 7) + '-01';
  const periodEnd = isoDate(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)));
  const report = { periodStart, periodEnd, rows: [] as Projection[], truncated: false };
  const midnight = (date: string) => date + 'T00:00:00.000Z';
  const connectionFilter = options.connectionId ? 'AND c.id = ?' : '';
  // Rank the full provider revision stream before checking its provenance.
  // An older complete report cannot fill a day with a newer incompatible report.
  const result = await db.prepare(`
    WITH sources AS (
      SELECT value ->> '$.providerId' AS providerId, value ->> '$.metricId' AS metricId,
        value ->> '$.currency' AS currency, value ->> '$.mappingVersion' AS mappingVersion, value ->> '$.sourceRef' AS sourceRef
      FROM json_each(?)
    ), ranked AS (
      SELECT c.id AS connectionId, c.label AS connectionLabel, s.providerId, s.metricId, s.currency, s.sourceRef,
        m.charge_period_start AS periodStart, m.charge_period_end AS periodEnd, m.observed_at AS observedAt,
        CASE WHEN m.source_ref = s.sourceRef AND m.mapping_version = s.mappingVersion AND m.completeness = 'complete'
          AND m.billed_cost IS NULL AND m.source_revision BETWEEN m.charge_period_end AND m.observed_at
          THEN m.reported_cost END AS amount,
        DENSE_RANK() OVER (PARTITION BY c.id, s.metricId, s.currency, m.charge_period_start
          ORDER BY COALESCE(m.source_revision, m.observed_at) DESC, m.observed_at DESC) AS revision
      FROM sources s JOIN connections c ON c.provider_id = s.providerId
      CROSS JOIN cost_records m INDEXED BY cost_records_scope
      WHERE m.connection_id = c.id AND m.resource_id IS NULL AND m.scope = 'account' AND m.grain = 'daily'
        AND m.metric_id = s.metricId AND m.billing_currency = s.currency AND m.source_type = 'provider_api'
        AND m.observed_at BETWEEN ? AND ? AND m.charge_period_start >= ? AND m.charge_period_end <= ?
        AND m.charge_period_end <= m.observed_at AND substr(m.charge_period_start, 11) = 'T00:00:00.000Z'
        AND m.charge_period_end = strftime('%Y-%m-%dT%H:%M:%fZ', m.charge_period_start, '+1 day') ${connectionFilter}
    )
    SELECT connectionId, connectionLabel, providerId, metricId, currency, sourceRef, periodStart, periodEnd, observedAt,
      CASE WHEN COUNT(*) = 1 THEN MAX(amount) END AS amount
    FROM ranked WHERE revision = 1
    GROUP BY connectionId, connectionLabel, providerId, metricId, currency, sourceRef, periodStart, periodEnd, observedAt
    ORDER BY connectionId, metricId, currency, periodStart LIMIT ?`)
    .bind(JSON.stringify(utcDailyVariableCostSources), midnight(periodStart), now.toISOString(),
      midnight(periodStart), midnight(today), ...(options.connectionId ? [options.connectionId] : []), sampleLimit + 1)
    .all<DailyCost>();

  const groups = Map.groupBy(result.results, row => JSON.stringify([row.connectionId, row.metricId, row.currency]));
  if (groups.size > seriesLimit || result.results.length > sampleLimit) return { ...report, truncated: true };

  for (const group of groups.values()) {
    const last = group.at(-1)!;
    const { connectionId, connectionLabel, providerId, metricId, currency, sourceRef } = last;
    const observedThrough = isoDate(last.periodEnd);
    const lastObservedAt = group.reduce((latest,row) => row.observedAt > latest ? row.observedAt : latest, last.observedAt);
    const days = group.flatMap(({periodStart, amount}) => amount === null ? []
      : [{ date: isoDate(periodStart), variable: { amount, currency } }]);
    // Tolerate a day of upstream reporting lag and expose the last included UTC day.
    const calculated = forecastCost({ periodStart, periodEnd, observedThrough, days, fixed: { amount: '0', currency } });
    const projection = Date.parse(today) - Date.parse(observedThrough) > day
      ? { ...calculated, forecast: null, quality: 'unavailable' as const, reason: 'stale_history' as const,
          scenarioRange: null, backtest: null }
      : calculated;
    report.rows.push({
      connectionId, connectionLabel, providerId, resourceId: 'account', metricId, currency, sourceRef, coverage: 'account',
      observedThrough, lastObservedAt, method: 'utc_daily_usage_run_rate', ...projection
    });
  }
  return report;
}
