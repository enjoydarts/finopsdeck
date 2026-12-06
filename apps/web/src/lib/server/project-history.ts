import { activePosthogInvoiceMetric } from './posthog-invoice-voids.ts';
import { activeVercelTeamLedgerDay, activeVercelTeamObservation } from './vercel-billing-coverage.ts';
import { activeGitHubPersonalDay } from './github-cost-coverage.ts';
import { activeGitHubCostDay, verifiedGitHubOrganizationAmount } from './github-organization-cost-coverage.ts';
import { activeMoonshotBillObservation } from './moonshot-bill-coverage.ts';
import { activeOpenRouterObservation } from './openrouter-activity-evidence.ts';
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
type Page = {
  offset: number; limit: number; connectionId?: string; providerId?: string; currency?: string;
  metricIds?: readonly string[]; otherSection?: boolean; excludeMetrics?: readonly string[]; includeCurrentReports?: boolean;
};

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

// Expressions are internal SQL column references or bound parameters.
export function projectRulesAt(connection: string, cutoff: string, limit?: number, project?: string,
  history: 'project_allocation_history' | 'selected_project_rules' = 'project_allocation_history') {
  return `(SELECT json_group_array(json_object('projectId', project_id, 'projectName', project_name, 'weightBps', weight_bps))
    FROM (SELECT project_id, project_name, weight_bps FROM ${history} h
      WHERE h.connection_id = ${connection} ${project ? 'AND h.project_id = ' + project : ''} AND h.effective_from <= ${cutoff}
        AND (h.effective_until IS NULL OR h.effective_until > ${cutoff})
      ORDER BY project_name, project_id ${limit === undefined ? '' : 'LIMIT ' + limit}))`;
}

// An AI/ML API charge day can be collected through more than one key for the same payer.
export function uniqueAimlapiProjectCharge(connection:string, start:string, end:string, sourceKey?:string) {
  return `NOT EXISTS (
    SELECT 1 FROM cost_records own JOIN cost_records duplicate
      ON duplicate.source_record_key = own.source_record_key AND duplicate.connection_id <> own.connection_id
      AND duplicate.metric_id = '${aimlapiWalletCharge}' AND duplicate.mapping_version = 'aimlapi/2'
    WHERE own.connection_id = ${connection} AND own.metric_id = '${aimlapiWalletCharge}'
      AND own.charge_period_start = ${start} AND own.charge_period_end = ${end}
      ${sourceKey === undefined ? '' : 'AND own.source_record_key = ' + sourceKey}
  )`;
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
  const providerFilter = page.providerId ? 'AND c.provider_id = ?' : '';
  const sectionFilter = page.metricIds ? `AND m.metric_id ${page.otherSection ? 'NOT IN' : 'IN'} (SELECT value FROM json_each(?))` : '';
  const excluded = page.excludeMetrics ? 'AND m.metric_id NOT IN (SELECT value FROM json_each(?))' : '';
  const upcloudSingleConnection = page.connectionId ? "OR m.metric_id = 'upcloud.monthly_usage_cost'" : '';
  const dailyScope = page.connectionId ? '' : `AND (m.metric_id NOT IN (SELECT metric_id FROM daily_reports) OR NOT EXISTS (
    SELECT 1 FROM connections other WHERE other.provider_id = c.provider_id AND other.id <> c.id))`;
  const eligible = "kind = 'cost' AND source = 'api' AND quality = 'actual' AND currency <> ''";
  const currentReports = page.includeCurrentReports && projectId;
  // The collector can compact an identical daily capture or retain a later replacement
  // in current storage. Rank both sources together, once per stored capture.
  const sources = currentReports ? `
    project_accounts AS (SELECT DISTINCT h.connection_id FROM project_allocation_history h JOIN connections c ON c.id = h.connection_id
      WHERE h.project_id = ? AND h.effective_from < ? AND (h.effective_until IS NULL OR h.effective_until > ?)
      ${page.connectionId ? 'AND h.connection_id = ?' : ''} ${providerFilter}),
    sources AS (
      SELECT m.*,m.rowid AS sequence FROM observations m INDEXED BY project_cost_cutoff
      WHERE ${eligible} AND ${cutoff} >= ? AND ${cutoff} < ? AND m.connection_id IN (SELECT connection_id FROM project_accounts)
      UNION ALL
      SELECT m.*,m.rowid AS sequence FROM project_accounts a CROSS JOIN metric_current m ON m.connection_id = a.connection_id
      WHERE ${eligible} AND m.coverage = 'account' AND m.metric_id IN (SELECT metric_id FROM account_reports UNION ALL SELECT metric_id FROM daily_reports)
        AND ${cutoff} >= ? AND ${cutoff} < ?
        AND NOT EXISTS (SELECT 1 FROM observations seen WHERE seen.connection_id = m.connection_id AND seen.resource_id = m.resource_id
          AND seen.metric_id = m.metric_id AND seen.currency = m.currency AND seen.observed_at = m.observed_at
          AND COALESCE(seen.period_start,'') = COALESCE(m.period_start,'') AND COALESCE(seen.period_end,'') = COALESCE(m.period_end,'')
          AND COALESCE(seen.reported_date,'') = COALESCE(m.reported_date,''))
    ),` : '';
  const otherAccount = (table: 'observations' | 'metric_current') => `NOT EXISTS (
          SELECT 1 FROM connections q JOIN ${table} other ON other.connection_id = q.id
          WHERE q.provider_id = c.provider_id AND q.id <> m.connection_id
            AND other.metric_id = m.metric_id AND other.period_start = m.period_start
            AND (q.provider_id = 'qdrant' OR other.resource_id = m.resource_id)
            AND other.source = 'api' AND other.quality = 'actual' AND other.coverage = 'account' AND ${activeGitHubPersonalDay('other')})`;
  const result = await db.prepare(`
    WITH account_reports(metric_id) AS (SELECT value FROM json_each(?)), daily_reports(metric_id) AS (SELECT value FROM json_each(?)), ${sources} ranked AS (
      SELECT m.*, c.label, c.provider_id, ${cutoff} AS cutoff,
        DENSE_RANK() OVER (PARTITION BY connection_id, resource_id, metric_id, period_start, period_end,
          CASE WHEN m.metric_id IN (SELECT metric_id FROM account_reports UNION ALL SELECT metric_id FROM daily_reports) THEN '' ELSE currency END
          ORDER BY COALESCE(provider_updated_at, observed_at) DESC, observed_at DESC,
            CASE WHEN m.metric_id NOT IN (SELECT metric_id FROM account_reports
              ${currentReports ? 'UNION ALL SELECT metric_id FROM daily_reports' : ''}) THEN ${currentReports ? 'm.sequence' : 'm.rowid'} END DESC) AS revision
      FROM ${currentReports ? 'sources m' : 'observations m INDEXED BY project_cost_cutoff'} JOIN connections c ON c.id = m.connection_id
      WHERE ${eligible}
        AND ${cutoff} >= ? AND ${cutoff} < ? AND c.provider_id IN (SELECT value FROM json_each(?))
        AND m.metric_id NOT IN (SELECT value FROM json_each(?))
        AND m.metric_id <> 'novita.invoice_payable' AND ${auditedCostObservations} AND ${activeGitHubCostDay()}
        AND ${activeVercelTeamObservation()} AND ${activeMoonshotBillObservation()} AND ${activeOpenRouterObservation}
        AND ${activePosthogInvoiceMetric('m')}
        AND (m.metric_id <> 'openrouter.daily_inference_cost' OR m.completeness = 'complete')
        AND (m.metric_id <> '${aimlapiWalletCharge}' OR ${uniqueAimlapiProjectCharge('m.connection_id','m.period_start','m.period_end')})
        AND (m.metric_id NOT IN (SELECT metric_id FROM account_reports) ${upcloudSingleConnection}
          OR (${otherAccount('observations')} ${currentReports ? 'AND ' + otherAccount('metric_current') : ''}))
        -- A verified team day can have different project allocations on overlapping connections.
        AND (m.metric_id <> 'vercel.daily_billed_cost' OR m.resource_id NOT GLOB 'team/*' OR EXISTS (
          SELECT 1 FROM cost_records own WHERE own.connection_id = m.connection_id
            AND own.source_record_key = json_array(m.metric_id,m.resource_id,m.currency,m.period_start,m.period_end)
            AND own.mapping_version = 'vercel/2' AND own.source_type = 'native_focus' AND own.focus_input_version = '1.3'
            AND own.scope = 'account' AND own.billing_account_key IS NOT NULL AND own.billed_cost = m.value
            AND NOT EXISTS (SELECT 1 FROM connections q CROSS JOIN cost_records peer
              WHERE q.provider_id = 'vercel' AND q.id <> own.connection_id AND peer.connection_id = q.id
                AND peer.source_record_key = own.source_record_key AND peer.mapping_version = 'vercel/2'
                AND peer.billing_account_key = own.billing_account_key AND peer.billed_cost IS NOT NULL
                AND ${activeVercelTeamLedgerDay(undefined,'peer')})
        ))
        AND (m.metric_id <> 'github.daily_metered_cost' OR m.resource_id NOT LIKE 'user/%'
          OR (${otherAccount('observations')} ${currentReports ? 'AND ' + otherAccount('metric_current') : ''}))
        AND (m.metric_id <> 'github.daily_metered_cost' OR m.resource_id NOT GLOB 'organization*/*' OR NOT EXISTS (
          SELECT 1 FROM cost_records own CROSS JOIN cost_records peer
          WHERE own.connection_id=m.connection_id
            AND own.source_record_key=json_array(m.metric_id,m.resource_id,m.currency,m.period_start,m.period_end)
            AND ${verifiedGitHubOrganizationAmount('own')}
            AND peer.connection_id<>own.connection_id AND peer.billing_account_key=own.billing_account_key
            AND peer.charge_period_start=own.charge_period_start AND peer.charge_period_end=own.charge_period_end
            AND peer.observed_at=own.observed_at AND peer.reported_cost=own.reported_cost
            AND ${verifiedGitHubOrganizationAmount('peer')}
        ))
        AND (m.metric_id <> 'digitalocean.month_to_date_usage' OR m.provider_updated_at IS NOT NULL)
        ${connectionFilter} ${providerFilter} ${sectionFilter} ${excluded} ${dailyScope}
    ), page AS (
      SELECT * FROM ranked WHERE revision = 1 ${projectFilter} ${page.currency ? 'AND currency = ?' : ''}
      ORDER BY cutoff DESC, connection_id, resource_id, metric_id, currency, period_start, period_end
      LIMIT ? OFFSET ?
    )
    SELECT connection_id AS connectionId, label AS connectionLabel, provider_id AS providerId,
      resource_id AS resourceId, (SELECT r.name FROM collection_resources r
        WHERE r.connection_id = page.connection_id AND r.resource_id = page.resource_id) AS resourceName,
      metric_id AS metricId, kind, value, unit, currency, source, quality,
      observed_at AS observedAt, coverage, completeness, period_start AS periodStart, period_end AS periodEnd,
      provider_updated_at AS providerUpdatedAt, reset_at AS resetAt, cutoff,
      ${projectRulesAt('page.connection_id','page.cutoff',undefined,projectId ? '?' : undefined)} AS rules
    FROM page ORDER BY cutoff DESC, connection_id, resource_id, metric_id, currency, period_start, period_end`)
    .bind(monthlyAccountReports, dailyAccountReports, ...(currentReports ? [projectId!,window.to,window.from,
      ...(page.connectionId ? [page.connectionId] : []),...(page.providerId ? [page.providerId] : []),
      window.from,window.to,window.from,window.to] : []), window.from, window.to, liveProviders,
      nonAllocatableCosts, ...(page.connectionId ? [page.connectionId] : []),
      ...(page.providerId ? [page.providerId] : []), ...(page.metricIds ? [JSON.stringify(page.metricIds)] : []),
      ...(page.excludeMetrics ? [JSON.stringify(page.excludeMetrics)] : []),
      ...(projectId ? [projectId] : []), ...(page.currency ? [page.currency] : []), page.limit, page.offset,
      ...(projectId ? [projectId] : []))
    .all<SnapshotWithRules>();
  return result.results;
}
