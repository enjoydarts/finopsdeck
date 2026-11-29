import { allocateMoney, type Weight } from '../../../../../packages/pricing/src/index.ts';
import { providerCatalog } from '../../../../../packages/providers/src/catalog.ts';
import { measurementWindow } from './measurement-window.ts';
import type { Metric } from './data.ts';

interface CostSnapshot extends Metric {
  currency: string;
  cutoff: string;
}

interface SnapshotWithRules extends CostSnapshot {
  rules: string;
}

const pageSize = 50;
const day = 86_400_000;
const liveProviders = JSON.stringify(providerCatalog.filter(provider => !provider.synthetic).map(provider => provider.id));

// A late report uses the last millisecond of its closed, end-exclusive billing period.
// For an active period or missing end, the observed cost can only speak for its collection instant.
const cutoff = `CASE WHEN period_end <= observed_at THEN strftime('%Y-%m-%dT%H:%M:%fZ', period_end, '-0.001 seconds')
  ELSE observed_at END`;

function attribute({ rules, ...point }: SnapshotWithRules) {
  const weights: (Weight & { projectName: string })[] = JSON.parse(rules);
  const { projects, unallocated } = allocateMoney({ amount: point.value, currency: point.currency }, weights);
  return {
    point, unallocated,
    projects: projects.map((share, index) => ({ ...share, projectName: weights[index]!.projectName }))
  };
}

export async function loadProjectHistory(db: D1Database, params: URLSearchParams, now = new Date()) {
  const from = params.get('from') ?? new Date(now.getTime() - 29 * day).toISOString().slice(0, 10);
  const to = params.get('to') ?? now.toISOString().slice(0, 10);
  const pageText = params.get('page') ?? '1';
  const page = /^[1-9]\d{0,7}$/.test(pageText) ? Number(pageText) : 1;
  const bounds = measurementWindow(from, to, 'UTC');
  if (!bounds?.from || !bounds.to || Date.parse(bounds.to) - Date.parse(bounds.from) > 366 * day) {
    return { from, to, page, hasNext: false, invalidRange: true, costs: [] };
  }

  const result = await db.prepare(`
    WITH ranked AS (
      SELECT m.*, c.label, c.provider_id, ${cutoff} AS cutoff,
        ROW_NUMBER() OVER (PARTITION BY connection_id, resource_id, metric_id, currency, period_start, period_end
          ORDER BY COALESCE(provider_updated_at, observed_at) DESC, observed_at DESC) AS revision
      FROM observations m INDEXED BY project_cost_cutoff JOIN connections c ON c.id = m.connection_id
      WHERE kind = 'cost' AND source = 'api' AND quality = 'actual' AND currency <> ''
        AND ${cutoff} >= ? AND ${cutoff} < ? AND c.provider_id IN (SELECT value FROM json_each(?))
    ), page AS (
      SELECT * FROM ranked WHERE revision = 1
      ORDER BY cutoff DESC, connection_id, resource_id, metric_id, currency, period_start, period_end
      LIMIT ? OFFSET ?
    )
    SELECT connection_id AS connectionId, label AS connectionLabel, provider_id AS providerId,
      resource_id AS resourceId, metric_id AS metricId, kind, value, unit, currency, source, quality,
      observed_at AS observedAt, coverage, completeness, period_start AS periodStart, period_end AS periodEnd,
      provider_updated_at AS providerUpdatedAt, reset_at AS resetAt, cutoff,
      (SELECT json_group_array(json_object('projectId', project_id, 'projectName', project_name, 'weightBps', weight_bps))
       FROM (SELECT project_id, project_name, weight_bps FROM project_allocation_history h
         WHERE h.connection_id = page.connection_id AND h.effective_from <= page.cutoff
           AND (h.effective_until IS NULL OR h.effective_until > page.cutoff)
         ORDER BY project_name, project_id)) AS rules
    FROM page ORDER BY cutoff DESC, connection_id, resource_id, metric_id, currency, period_start, period_end`)
    .bind(bounds.from, bounds.to, liveProviders, pageSize + 1, (page - 1) * pageSize).all<SnapshotWithRules>();

  return {
    from, to, page, invalidRange: false, hasNext: result.results.length > pageSize,
    costs: result.results.slice(0, pageSize).map(attribute)
  };
}
