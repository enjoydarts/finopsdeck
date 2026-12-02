import { allocateMoney, type Weight } from '../../../../../packages/pricing/src/index.ts';
import { providerCatalog } from '../../../../../packages/providers/src/catalog.ts';
import { accountUsageDays, aimlapiWalletCharge, calendarMonthSnapshotMetrics, datedCostMetrics, invoiceDocumentMetrics, nonAdditiveSpendMetrics } from '../../../../../packages/providers/src/cost-mapping.ts';
import { measurementWindow } from './measurement-window.ts';
import { auditedCostObservations } from './cost-records.ts';
import type { Metric } from './data.ts';

interface CostSnapshot extends Metric {
  currency: string;
  cutoff: string;
}

interface SnapshotWithRules extends CostSnapshot {
  rules: string;
}

type CostWindow = { from: string; to: string };
type Page = { offset: number; limit: number; connectionId?: string };

const pageSize = 50;
const day = 86_400_000;
const liveProviders = JSON.stringify(providerCatalog.filter(provider => !provider.synthetic).map(provider => provider.id));
const nonAllocatableCosts = JSON.stringify([...nonAdditiveSpendMetrics,...invoiceDocumentMetrics,...datedCostMetrics]);
const monthlyAccountReports = JSON.stringify([...calendarMonthSnapshotMetrics,'upcloud.monthly_usage_cost']);
const dailyAccountReports = JSON.stringify([...accountUsageDays]);

// A late report uses the last millisecond of its closed, end-exclusive billing period.
// For an active period or missing end, the observed cost can only speak for its collection instant.
const cutoff = `CASE WHEN period_end <= observed_at THEN strftime('%Y-%m-%dT%H:%M:%fZ', period_end, '-0.001 seconds')
  ELSE observed_at END`;

// Expressions are internal SQL column references for the candidate charge and its cutoff.
export function projectRulesAt(connection: string, cutoff: string, limit?: number) {
  return `(SELECT json_group_array(json_object('projectId', project_id, 'projectName', project_name, 'weightBps', weight_bps))
    FROM (SELECT project_id, project_name, weight_bps FROM project_allocation_history h
      WHERE h.connection_id = ${connection} AND h.effective_from <= ${cutoff}
        AND (h.effective_until IS NULL OR h.effective_until > ${cutoff})
      ORDER BY project_name, project_id ${limit === undefined ? '' : 'LIMIT ' + limit}))`;
}

function attribute({ rules, ...point }: SnapshotWithRules) {
  const weights: (Weight & { projectName: string })[] = JSON.parse(rules);
  const { projects, unallocated } = allocateMoney({ amount: point.value, currency: point.currency }, weights);
  return {
    point, unallocated,
    projects: projects.map((share, index) => ({
      ...share, projectName: weights[index]!.projectName, weightBps: weights[index]!.weightBps
    }))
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

  const rows = await queryCostSnapshots(db, { from: bounds.from, to: bounds.to }, { offset: (page - 1) * pageSize, limit: pageSize + 1 });
  return {
    from, to, page, invalidRange: false, hasNext: rows.length > pageSize,
    costs: rows.slice(0, pageSize).map(attribute)
  };
}

export async function queryProjectCosts(db: D1Database, projectId: string, window: CostWindow, page: Page) {
  const rows = await queryCostSnapshots(db, window, page, projectId);
  return rows.flatMap(row => {
    const { point, projects } = attribute(row);
    const share = projects.find(project => project.projectId === projectId);
    return share ? [{ ...share, point }] : [];
  });
}

async function queryCostSnapshots(db: D1Database, window: CostWindow, page: Page, projectId?: string) {
  const projectFilter = projectId ? `
    AND EXISTS (SELECT 1 FROM project_allocation_history h
      WHERE h.connection_id = ranked.connection_id AND h.project_id = ?
        AND h.effective_from <= ranked.cutoff AND (h.effective_until IS NULL OR h.effective_until > ranked.cutoff))
  ` : '';
  const connectionFilter = page.connectionId ? 'AND m.connection_id = ?' : '';
  const upcloudSingleConnection = page.connectionId ? "OR m.metric_id = 'upcloud.monthly_usage_cost'" : '';
  const dailyScope = page.connectionId ? '' : `AND (m.metric_id NOT IN (SELECT metric_id FROM daily_reports) OR NOT EXISTS (
    SELECT 1 FROM connections other WHERE other.provider_id = c.provider_id AND other.id <> c.id))`;
  const result = await db.prepare(`
    WITH account_reports(metric_id) AS (SELECT value FROM json_each(?)), daily_reports(metric_id) AS (SELECT value FROM json_each(?)), ranked AS (
      SELECT m.*, c.label, c.provider_id, ${cutoff} AS cutoff,
        DENSE_RANK() OVER (PARTITION BY connection_id, resource_id, metric_id, period_start, period_end,
          CASE WHEN m.metric_id IN (SELECT metric_id FROM account_reports UNION ALL SELECT metric_id FROM daily_reports) THEN '' ELSE currency END
          ORDER BY COALESCE(provider_updated_at, observed_at) DESC, observed_at DESC,
            CASE WHEN m.metric_id NOT IN (SELECT metric_id FROM account_reports) THEN m.rowid END DESC) AS revision
      FROM observations m INDEXED BY project_cost_cutoff JOIN connections c ON c.id = m.connection_id
      WHERE kind = 'cost' AND source = 'api' AND quality = 'actual' AND currency <> ''
        AND ${cutoff} >= ? AND ${cutoff} < ? AND c.provider_id IN (SELECT value FROM json_each(?))
        AND m.metric_id NOT IN (SELECT value FROM json_each(?))
        AND m.metric_id <> 'novita.invoice_payable' AND ${auditedCostObservations}
        AND (m.metric_id <> 'openrouter.daily_inference_cost' OR m.completeness = 'complete')
        AND (m.metric_id <> '${aimlapiWalletCharge}' OR NOT EXISTS (
          SELECT 1 FROM cost_records own JOIN cost_records duplicate
            ON duplicate.source_record_key = own.source_record_key AND duplicate.connection_id <> own.connection_id
            AND duplicate.metric_id = own.metric_id AND duplicate.mapping_version = 'aimlapi/2'
          WHERE own.connection_id = m.connection_id AND own.metric_id = m.metric_id
            AND own.charge_period_start = m.period_start AND own.charge_period_end = m.period_end
        ))
        AND (m.metric_id NOT IN (SELECT metric_id FROM account_reports) ${upcloudSingleConnection} OR NOT EXISTS (
          SELECT 1 FROM connections q JOIN observations other ON other.connection_id = q.id
          WHERE q.provider_id = c.provider_id AND q.id <> m.connection_id
            AND other.metric_id = m.metric_id AND other.period_start = m.period_start
            AND (q.provider_id = 'qdrant' OR other.resource_id = m.resource_id)
            AND other.source = 'api' AND other.quality = 'actual' AND other.coverage = 'account'
        ))
        AND (m.metric_id <> 'digitalocean.month_to_date_usage' OR m.provider_updated_at IS NOT NULL) ${connectionFilter} ${dailyScope}
    ), page AS (
      SELECT * FROM ranked WHERE revision = 1 ${projectFilter}
      ORDER BY cutoff DESC, connection_id, resource_id, metric_id, currency, period_start, period_end
      LIMIT ? OFFSET ?
    )
    SELECT connection_id AS connectionId, label AS connectionLabel, provider_id AS providerId,
      resource_id AS resourceId, (SELECT r.name FROM collection_resources r
        WHERE r.connection_id = page.connection_id AND r.resource_id = page.resource_id) AS resourceName,
      metric_id AS metricId, kind, value, unit, currency, source, quality,
      observed_at AS observedAt, coverage, completeness, period_start AS periodStart, period_end AS periodEnd,
      provider_updated_at AS providerUpdatedAt, reset_at AS resetAt, cutoff,
      ${projectRulesAt('page.connection_id','page.cutoff')} AS rules
    FROM page ORDER BY cutoff DESC, connection_id, resource_id, metric_id, currency, period_start, period_end`)
    .bind(monthlyAccountReports, dailyAccountReports, window.from, window.to, liveProviders,
      nonAllocatableCosts, ...(page.connectionId ? [page.connectionId] : []),
      ...(projectId ? [projectId] : []), page.limit, page.offset)
    .all<SnapshotWithRules>();
  return result.results;
}
