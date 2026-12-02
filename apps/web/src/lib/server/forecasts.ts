import { forecastCost, type Forecast } from '../../../../../packages/pricing/src/index.ts';
import { utcDailyVariableCostMetrics } from '../../../../../packages/providers/src/forecast-sources.ts';

interface Series {
  connectionId: string;
  connectionLabel: string;
  providerId: string;
  resourceId: string;
  metricId: string;
  currency: string;
  coverage: string;
}

interface DailyCost extends Series {
  periodStart: string;
  periodEnd: string;
  observedAt: string;
  amount: string;
  completeness: string;
}

type Projection = Series & Omit<Forecast, 'reason'> & {
  reason: Forecast['reason'] | 'stale_history';
  observedThrough: string;
  lastObservedAt: string;
  method: 'utc_daily_usage_run_rate';
};

const day = 86_400_000;
const seriesLimit = 100;
const sampleLimit = 31 * seriesLimit;
const eligibleProviders = [...new Set(utcDailyVariableCostMetrics.map(metric => metric.split('.')[0]))];
const isoDate = (date: Date | string) => (typeof date === 'string' ? date : date.toISOString()).slice(0, 10);

export async function loadCurrentForecasts(db: D1Database, options: { now?: Date; connectionId?: string } = {}) {
  const now = options.now ?? new Date();
  const today = isoDate(now);
  const periodStart = today.slice(0, 7) + '-01';
  const periodEnd = isoDate(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)));
  const report = { periodStart, periodEnd, rows: [] as Projection[], truncated: false };
  const midnight = (date: string) => date + 'T00:00:00.000Z';
  const connectionFilter = options.connectionId ? 'AND m.connection_id = ?' : '';
  const result = await db.prepare(`
    WITH ranked AS (
      SELECT m.*, c.label, c.provider_id, ROW_NUMBER() OVER (PARTITION BY connection_id, resource_id, metric_id, currency, period_start
        ORDER BY COALESCE(provider_updated_at, observed_at) DESC, observed_at DESC) AS revision
      FROM connections c CROSS JOIN observations m INDEXED BY observations_by_connection_time
      WHERE c.provider_id IN (SELECT value FROM json_each(?)) AND m.connection_id = c.id
        AND kind = 'cost' AND source = 'api' AND quality = 'actual' AND currency <> ''
        AND observed_at >= ? AND observed_at <= ? AND metric_id IN (SELECT value FROM json_each(?))
        AND period_start >= ? AND period_end <= ? AND observed_at >= period_end
        AND substr(period_start, 11) = 'T00:00:00.000Z' AND substr(period_end, 11) = 'T00:00:00.000Z'
        AND julianday(period_end) - julianday(period_start) = 1 ${connectionFilter}
    )
    SELECT connection_id AS connectionId, label AS connectionLabel, provider_id AS providerId,
      resource_id AS resourceId, metric_id AS metricId, currency, coverage, completeness,
      period_start AS periodStart, period_end AS periodEnd, observed_at AS observedAt, value AS amount
    FROM ranked WHERE revision = 1
    ORDER BY connection_id, resource_id, metric_id, currency, period_start LIMIT ?`)
    .bind(JSON.stringify(eligibleProviders), midnight(periodStart), now.toISOString(), JSON.stringify(utcDailyVariableCostMetrics),
      midnight(periodStart), midnight(today), ...(options.connectionId ? [options.connectionId] : []), sampleLimit + 1)
    .all<DailyCost>();

  const groups = Map.groupBy(result.results, row => JSON.stringify([row.connectionId, row.resourceId, row.metricId, row.currency]));
  if (groups.size > seriesLimit || result.results.length > sampleLimit) return { ...report, truncated: true };

  for (const group of groups.values()) {
    const last = group.at(-1)!;
    const { connectionId, connectionLabel, providerId, resourceId, metricId, currency, coverage } = last;
    const observedThrough = isoDate(last.periodEnd);
    const lastObservedAt = group.reduce((latest,row) => row.observedAt > latest ? row.observedAt : latest, last.observedAt);
    const days = group.filter(row => row.completeness === 'complete' && row.coverage === coverage)
      .map(row => ({ date: isoDate(row.periodStart), variable: { amount: row.amount, currency } }));
    // Tolerate a day of upstream reporting lag and expose the last included UTC day.
    const calculated = forecastCost({ periodStart, periodEnd, observedThrough, days, fixed: { amount: '0', currency } });
    const projection = Date.parse(today) - Date.parse(observedThrough) > day
      ? { ...calculated, forecast: null, quality: 'unavailable' as const, reason: 'stale_history' as const,
          scenarioRange: null, backtest: null }
      : calculated;
    report.rows.push({
      connectionId, connectionLabel, providerId, resourceId, metricId, currency, coverage,
      observedThrough, lastObservedAt, method: 'utc_daily_usage_run_rate', ...projection
    });
  }
  return report;
}
