import { activePosthogInvoiceMetric, activePosthogInvoiceResource } from './posthog-invoice-voids.ts';
import { activeVercelTeamObservation } from './vercel-billing-coverage.ts';
import { activeGitHubCostDay } from './github-organization-cost-coverage.ts';
import { activeMoonshotBillObservation } from './moonshot-bill-coverage.ts';
import { activeMoonshotWalletObservation } from './moonshot-wallet-visibility.ts';
import { activeOpenRouterObservation } from './openrouter-activity-evidence.ts';
import { fastlyProductRegionCost } from '../../../../../packages/providers/src/cost-mapping.ts';
import { noNewerReplacement, replacementCostMetricIds } from './replacement-cost-partitions.ts';
import { dashboardReportingDay } from './dashboard-reporting-day.ts';
import { connectionLimit } from './connection-limit.ts';
import { activeLeasewebAmounts, activeNovitaAmounts, auditedCostObservations, currentLeasewebInvoiceRows, currentNorthflankDailyCurrency, currentNovitaInvoiceRows,
  fastlyInvoiceResource, latestFastlyInvoice, leasewebInvoiceAmounts, novitaInvoiceMetrics } from './cost-records.ts';
import { northflankCategoryCostKeys } from '../../../../../packages/providers/northflank/adapter.ts';
import { visibleCloudflareAllowanceMetric, visibleCurrentCloudflareAllowanceMetric } from './cloudflare-allowance-evidence.ts';
import { activeCloudflareDailyMeterObservation } from './cloudflare-meter-revisions.ts';

export interface Connection {
  id: string;
  providerId: string;
  label: string;
  status: 'pending' | 'connected' | 'partial' | 'paused';
  lastCollectedAt: string | null;
  lastError: string | null;
  createdAt: string;
}

export interface Metric {
  connectionId: string;
  connectionLabel: string;
  providerId: string;
  metricId: string;
  resourceId: string;
  resourceName?: string | null;
  kind: string;
  value: string;
  unit: string;
  currency: string | null;
  source: 'api' | 'fixture';
  quality: string;
  observedAt: string;
  coverage: string;
  completeness: string;
  periodStart: string | null;
  periodEnd: string | null;
  reportedDate?: string | null;
  providerUpdatedAt: string | null;
  resetAt: string | null;
}

export const financialMetricKind = `CASE WHEN m.metric_id IN (
  'getblock.compute_units_remaining','getblock.plan_compute_units_remaining','getblock.extra_compute_units_remaining') THEN 'balance'
  WHEN m.metric_id IN ('datadog.projected_cost', 'vercel.daily_effective_cost',
  'posthog.invoice_amount_due', 'posthog.invoice_amount_paid', 'posthog.current_period_spend_after_discount', 'posthog.product_spend',
  'ionos_cloud.invoice_meter_amount', 'ionos_cloud.invoice_datacenter_rebate',
  'leaseweb.invoice_subtotal', 'leaseweb.invoice_tax', 'leaseweb.invoice_open_amount', 'leaseweb.monthly_invoice_subtotal', 'leaseweb.monthly_invoice_tax',
  'apify.monthly_usage_cost', 'apify.cycle_usage_before_discount', 'apify.cycle_usage_after_discount',
  'apify.daily_service_cost', 'apify.daily_service_base_cost', 'apify.daily_tier_price',
  'apify.cycle_service_cost', 'apify.cycle_service_base_cost', 'apify.cycle_tier_price',
  'dnsimple.daily_issued_charges', 'dnsimple.daily_collected_charges', 'dnsimple.daily_product_charges', 'dnsimple.invoice_wallet_paid',
  'venice.daily_model_usd', 'venice.daily_model_breakdown_usd', 'venice.daily_key_usd', 'venice.daily_ledger_usd_debits',
  'linode.current_invoice_estimate', 'linode.invoice_subtotal', 'linode.invoice_tax', 'northflank.team_daily_cost', 'northflank.invoice_total',
  ${northflankCategoryCostKeys.map(key => `'northflank.${key}'`).join(',')},
  'hyperstack.previous_day_vm_cost', 'hyperstack.previous_day_volume_cost', 'hyperstack.previous_day_cluster_cost',
  'hyperstack.active_resource_total_cost', 'hyperstack.inactive_resource_total_cost',
  'runpod.daily_pod_resource_cost', 'runpod.daily_serverless_resource_cost', 'runpod.daily_network_volume_resource_cost', 'runpod.daily_cluster_resource_cost',
  'turso.upcoming_invoice_amount', 'twilio.daily_category_price', 'twilio.daily_group_product_price',
  'moonshot.daily_recharge_deduction', 'moonshot.daily_voucher_deduction', 'moonshot.cumulative_consumption',
  'moonshot.daily_product_fee', 'moonshot.daily_product_recharge_deduction', 'moonshot.daily_product_voucher_deduction',
  'moonshot.cumulative_recharges', 'moonshot.cumulative_vouchers',
  'vultr.pending_charges', 'upcloud.current_month_usage_cost')
  THEN 'cost' ELSE m.kind END`;

export interface Alert {
  id: string;
  connectionId: string;
  connectionLabel: string;
  kind: 'connection_failed' | 'low_balance' | 'no_data' | 'quota_threshold' | 'budget_threshold';
  createdAt: string;
  resolvedAt: string | null;
  details?: {
    providerId: string;
    resourceId: string;
    metricId: string;
    currency: string | null;
    unit: string;
    amount: string;
    limit: string;
    threshold: string;
    periodStart: string | null;
    periodEnd: string;
  };
}

const connectionColumns = `id, provider_id AS providerId, label, status, last_collected_at AS lastCollectedAt,
  last_error AS lastError, created_at AS createdAt`;
const metricColumns = (reportedDay: string) => `m.connection_id AS connectionId, c.label AS connectionLabel, c.provider_id AS providerId,
  m.metric_id AS metricId, m.resource_id AS resourceId, r.name AS resourceName, m.kind, m.value, m.unit, NULLIF(m.currency, '') AS currency,
  m.source, m.quality, m.observed_at AS observedAt, m.coverage, m.completeness,
  m.period_start AS periodStart, m.period_end AS periodEnd, ${reportedDay} AS reportedDate,
  m.provider_updated_at AS providerUpdatedAt, m.reset_at AS resetAt`;
const storageColumns = `m.connection_id,m.resource_id,m.metric_id,m.kind,m.value,m.unit,m.currency,m.source,m.quality,
  m.coverage,m.completeness,m.observed_at,m.period_start,m.period_end,m.provider_updated_at,m.reset_at,m.reported_date`;
const fastlyInvoiceMetrics = `'fastly.invoiced_amount','${fastlyProductRegionCost}'`;
const replacementCostPartitions = JSON.stringify(replacementCostMetricIds);
// Backfill can revise a current invoice. Only invoice IDs tracked by the latest snapshot are current.
const currentMetricRows = `(
  SELECT ${storageColumns} FROM metric_current m WHERE m.metric_id NOT IN (${fastlyInvoiceMetrics},${leasewebInvoiceAmounts})
    AND NOT (${novitaInvoiceMetrics})
  UNION ALL
  SELECT ${storageColumns}
  FROM (SELECT DISTINCT connection_id,resource_id FROM metric_current WHERE metric_id = 'fastly.invoiced_amount') tracked
  JOIN cost_records invoice ON invoice.connection_id = tracked.connection_id AND invoice.resource_id = tracked.resource_id
    AND invoice.metric_id = 'fastly.invoiced_amount'
  JOIN observations m ON m.connection_id = invoice.connection_id AND m.observed_at = invoice.observed_at
    AND m.currency = invoice.billing_currency AND ${fastlyInvoiceResource} = invoice.resource_id
  WHERE m.metric_id IN (${fastlyInvoiceMetrics})
  UNION ALL
  SELECT ${storageColumns} ${currentLeasewebInvoiceRows}
  UNION ALL
  SELECT ${storageColumns} ${currentNovitaInvoiceRows}
)`;

export async function connections(db: D1Database, limit = connectionLimit, offset = 0): Promise<Connection[]> {
  return (await db.prepare(`SELECT ${connectionColumns} FROM connections ORDER BY created_at DESC, id LIMIT ? OFFSET ?`)
    .bind(limit,offset).all<Connection>()).results;
}

export async function countLiveConnections(db: D1Database): Promise<number> {
  return await db.prepare("SELECT COUNT(*) AS total FROM connections WHERE provider_id <> 'fixture'").first<number>('total') ?? 0;
}

export async function providerConnections(db: D1Database, providerId?: string): Promise<Connection[]> {
  return (await db.prepare(`SELECT ${connectionColumns} FROM connections ${providerId ? 'WHERE provider_id = ?' : ''}
    ORDER BY label COLLATE NOCASE,id`).bind(...(providerId ? [providerId] : [])).all<Connection>()).results;
}

export async function connectionResourceCounts(db: D1Database): Promise<Record<string,number>> {
  const rows = await db.prepare(`SELECT m.connection_id AS id,COUNT(*) AS count
    FROM collection_resources m WHERE ${activePosthogInvoiceResource('m')} GROUP BY m.connection_id`)
    .all<{id:string;count:number}>();
  return Object.fromEntries(rows.results.map(({id,count}) => [id,count]));
}

export function connection(db: D1Database, id: string): Promise<Connection | null> {
  return db.prepare(`SELECT ${connectionColumns} FROM connections WHERE id = ?`).bind(id).first<Connection>();
}

export async function collectionInventory(db: D1Database, connectionId: string, metricId: string, page: number) {
  const pageSize = 50;
  const { results } = await db.prepare(`
    WITH inventory_page AS (
      SELECT resource_id, name, seen_at FROM collection_resources WHERE connection_id = ?
      ORDER BY name COLLATE NOCASE, resource_id LIMIT ? OFFSET ?
    )
    SELECT c.resource_inventory_at AS completedAt, r.resource_id AS id, r.name, m.value
    FROM connections c LEFT JOIN inventory_page r ON TRUE
    LEFT JOIN metric_current m ON m.connection_id = c.id AND m.resource_id = r.resource_id
      AND m.metric_id = ? AND m.currency = '' AND m.observed_at >= r.seen_at
    WHERE c.id = ? ORDER BY r.name COLLATE NOCASE, r.resource_id
  `).bind(connectionId, pageSize + 1, (page - 1) * pageSize, metricId, connectionId)
    .all<{ completedAt: string | null; value: string | null } & (
      { id: string; name: string } | { id: null; name: null }
    )>();
  const rows = results.flatMap(({ id, name, value }) => id === null ? [] : [{ id, name, value }]);
  return {
    available: Boolean(results[0]?.completedAt || results[0]?.id),
    rows: rows.slice(0, pageSize),
    page,
    hasNext: results.length > pageSize
  };
}

interface MetricQuery {
  connectionId?: string;
  providerId?: string;
  excludeFixture?: boolean;
  currency?: string;
  sectionMetrics?: { ids: readonly string[]; other: boolean };
  resourceId?: string;
  resourceScoped?: boolean;
  kinds?: readonly string[];
  financialKinds?: boolean;
  metricId?: string;
  excludeMetricId?: string;
  window?: { from?: string; to?: string };
  history?: boolean;
  includeSupersededEvidence?: boolean;
  reportingWindow?: boolean;
  reportedDays?: { from?: string; to?: string };
  limit: number;
  offset?: number;
  sort?: 'oldest' | 'newest';
}

function metricQueryScope(options: Omit<MetricQuery,'limit'|'offset'|'sort'>) {
  const table = options.history ? 'observations' : currentMetricRows;
  const conditions: string[] = [activeLeasewebAmounts,activeNovitaAmounts,activePosthogInvoiceMetric('m'),auditedCostObservations,currentNorthflankDailyCurrency,
    "m.metric_id <> 'dnsimple.daily_outstanding'"];
  if (!options.includeSupersededEvidence) {
    conditions.push(activeGitHubCostDay(),activeVercelTeamObservation(),activeMoonshotBillObservation(),activeOpenRouterObservation,
      options.history ? visibleCloudflareAllowanceMetric : visibleCurrentCloudflareAllowanceMetric,activeCloudflareDailyMeterObservation);
  }
  if (options.history) conditions.push(latestFastlyInvoice);
  else conditions.push(activeMoonshotWalletObservation());
  const args: Array<string | number> = [];
  const reportedDay = options.reportingWindow || options.excludeFixture ? dashboardReportingDay(true) : 'm.reported_date';
  const timestamp = 'COALESCE(m.period_start,m.observed_at)';
  const dateColumn = options.reportingWindow ? `COALESCE(${reportedDay} || 'T00:00:00.000Z', ${timestamp})` : 'm.observed_at';
  if (options.connectionId) {
    conditions.push('m.connection_id = ?');
    args.push(options.connectionId);
  }
  if (options.providerId) {
    conditions.push('m.connection_id IN (SELECT id FROM connections WHERE provider_id = ?)');
    args.push(options.providerId);
  }
  if (options.excludeFixture) conditions.push("m.connection_id NOT IN (SELECT id FROM connections WHERE provider_id = 'fixture')");
  if (options.currency) {
    conditions.push('m.currency = ?');
    args.push(options.currency);
  }
  if (options.sectionMetrics) {
    const { ids, other } = options.sectionMetrics;
    conditions.push(`m.metric_id ${other ? 'NOT IN' : 'IN'} (SELECT value FROM json_each(?))`);
    args.push(JSON.stringify(ids));
  }
  if (options.resourceId !== undefined) {
    conditions.push('m.resource_id = ?');
    args.push(options.resourceId);
  }
  if (options.resourceScoped) conditions.push("m.coverage = 'resource'");
  if (options.window?.from) {
    if (options.reportedDays?.from) {
      conditions.push(`((${reportedDay} IS NULL AND ${timestamp} >= ?) OR ${reportedDay} >= ?)`);
      args.push(options.window.from,options.reportedDays.from);
    } else {
      conditions.push(dateColumn + ' >= ?');
      args.push(options.window.from);
    }
  }
  if (options.window?.to) {
    if (options.reportedDays?.to) {
      conditions.push(`((${reportedDay} IS NULL AND ${timestamp} < ?) OR ${reportedDay} <= ?)`);
      args.push(options.window.to,options.reportedDays.to);
    } else {
      conditions.push(dateColumn + ' < ?');
      args.push(options.window.to);
    }
  }
  if (options.metricId) {
    conditions.push('m.metric_id = ?');
    args.push(options.metricId);
  }
  if (options.excludeMetricId) {
    conditions.push('m.metric_id <> ?');
    args.push(options.excludeMetricId);
  }
  if (options.kinds?.length) {
    const kind = options.financialKinds ? financialMetricKind : 'm.kind';
    conditions.push(`${kind} IN (${options.kinds.map(() => '?').join(', ')})`);
    args.push(...options.kinds);
  }
  if (options.history && options.reportingWindow) {
    // These reports replace the entire currency partition for the period.
    // Keep every currency in the newest receipt, including exact zeroes.
    conditions.push(`((m.period_start IS NULL AND m.reported_date IS NULL) OR m.observed_at = (
      SELECT recent.observed_at FROM observations recent
      WHERE recent.connection_id = m.connection_id AND recent.resource_id = m.resource_id
        AND recent.metric_id = m.metric_id AND (recent.currency = m.currency OR
          (m.coverage = 'account' AND m.source = 'api' AND m.metric_id IN (SELECT value FROM json_each(?))))
        AND recent.unit = m.unit AND recent.quality = m.quality AND recent.coverage = m.coverage AND recent.source = m.source
        AND recent.period_start IS m.period_start AND recent.period_end IS m.period_end AND recent.reported_date IS m.reported_date
      ORDER BY COALESCE(recent.provider_updated_at,recent.observed_at) DESC, recent.observed_at DESC LIMIT 1
    ))`);
    args.push(replacementCostPartitions);
  }
  if (options.reportingWindow || options.excludeFixture) {
    conditions.push(`(m.coverage <> 'account' OR m.source <> 'api'
      OR m.metric_id NOT IN (SELECT value FROM json_each(?)) OR
      (${noNewerReplacement('metric_current')} ${options.history ? '' : 'AND ' + noNewerReplacement('observations')}))`);
    args.push(replacementCostPartitions);
  }
  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  return {table,where,args,dateColumn,reportedDay};
}

export async function countMetrics(db: D1Database, options: Omit<MetricQuery,'limit'|'offset'|'sort'>) {
  const {table,where,args} = metricQueryScope(options);
  return await db.prepare(`SELECT COUNT(*) AS total FROM ${table} m ${where}`).bind(...args).first<number>('total') ?? 0;
}

export async function queryMetrics(db: D1Database, options: MetricQuery): Promise<Metric[]> {
  const {table,where,args,dateColumn,reportedDay} = metricQueryScope(options);
  const direction = options.sort === 'oldest' ? 'ASC' : 'DESC';
  const orderBy = options.sort ? 'm.observed_at' : dateColumn;
  const result = await db.prepare(`SELECT ${metricColumns(reportedDay)} FROM ${table} m
    JOIN connections c ON c.id = m.connection_id
    LEFT JOIN collection_resources r ON r.connection_id = m.connection_id AND r.resource_id = m.resource_id ${where}
    ORDER BY ${orderBy} ${direction}, m.connection_id, m.resource_id, m.metric_id, m.currency LIMIT ? OFFSET ?`)
    .bind(...args, options.limit, options.offset ?? 0).all<Metric>();
  return result.results;
}

/** Read the selected connection's current balances, including providers without a depletion forecast. */
export async function loadScopedResourceBalances(db: D1Database, options: {
  connectionId: string;
  providerId: string;
  now: Date;
  currency?: string;
  sectionMetrics?: MetricQuery['sectionMetrics'];
  observedFrom?: string;
  observedTo?: string;
  resourceId?: string;
  limit?: number;
}): Promise<Metric[]> {
  const limit = Math.min(options.limit ?? 8,13);
  if (!Number.isSafeInteger(limit) || limit < 1) return [];
  const filters = ["m.connection_id = ?", "c.provider_id = ?", "c.provider_id <> 'fixture'", "c.status <> 'paused'",
    "m.kind = 'balance'", "m.source = 'api'", 'm.observed_at <= ?', activeMoonshotWalletObservation()];
  const args: Array<string | number> = [options.connectionId,options.providerId,options.now.toISOString()];
  if (options.currency !== undefined) {
    filters.push('m.currency = ?');
    args.push(options.currency);
  }
  if (options.resourceId !== undefined) {
    filters.push('m.resource_id = ?');
    args.push(options.resourceId);
  }
  if (options.sectionMetrics !== undefined) {
    const {ids,other} = options.sectionMetrics;
    filters.push(`m.metric_id ${other ? 'NOT IN' : 'IN'} (SELECT value FROM json_each(?))`);
    args.push(JSON.stringify(ids));
  }
  if (options.observedFrom !== undefined) {
    filters.push('m.observed_at >= ?');
    args.push(options.observedFrom);
  }
  if (options.observedTo !== undefined) {
    filters.push('m.observed_at < ?');
    args.push(options.observedTo);
  }
  const {results} = await db.prepare(`SELECT ${metricColumns('m.reported_date')} FROM metric_current m
    JOIN connections c ON c.id = m.connection_id
    LEFT JOIN collection_resources r ON r.connection_id = m.connection_id AND r.resource_id = m.resource_id
    WHERE ${filters.join(' AND ')}
    ORDER BY m.observed_at DESC, m.resource_id, m.metric_id, m.currency LIMIT ?`)
    .bind(...args,limit).all<Metric>();
  return results;
}

export function metrics(db: D1Database, connectionId?: string, history = false, limit = 500): Promise<Metric[]> {
  return queryMetrics(db, { connectionId, history, limit });
}

type AlertRecord = Alert & {detailsJson: string | null; resolved: number};

function selectAlertEvents(focused = false) {
  const filter = focused ? 'WHERE a.id = ?1' : '';
  return `
    SELECT a.id AS id, a.connection_id AS connectionId, c.label AS connectionLabel, a.kind,
      a.created_at AS createdAt, a.resolved_at AS resolvedAt, a.resolved_at IS NOT NULL AS resolved, NULL AS detailsJson
    FROM alerts a JOIN connections c ON c.id = a.connection_id ${filter}
    UNION ALL
    SELECT a.id AS id, a.connection_id, c.label, a.kind, a.created_at, a.resolved_at, a.resolved_at IS NOT NULL AS resolved,
      json_object('providerId', c.provider_id, 'resourceId', a.resource_id, 'metricId', a.metric_id,
        'currency', NULLIF(a.currency, ''), 'unit', a.unit, 'amount', a.amount, 'limit', a.limit_value,
        'threshold', a.threshold, 'periodStart', a.period_start, 'periodEnd', a.period_end)
    FROM threshold_alerts a JOIN connections c ON c.id = a.connection_id ${filter}`;
}

function alertDetails({ detailsJson, resolved: _resolved, ...event }: AlertRecord): Alert {
  return detailsJson ? { ...event, details: JSON.parse(detailsJson) as Alert['details'] } : event;
}

export async function alerts(db: D1Database, limit = 100, offset = 0): Promise<Alert[]> {
  const { results } = await db.prepare(selectAlertEvents() + ' ORDER BY resolved, createdAt DESC, id LIMIT ? OFFSET ?')
    .bind(limit, offset).all<AlertRecord>();
  return results.map(alertDetails);
}

export async function findAlert(db: D1Database, id: string): Promise<Alert | null> {
  const row = await db.prepare(selectAlertEvents(true) + ' LIMIT 1').bind(id).first<AlertRecord>();
  return row ? alertDetails(row) : null;
}

export async function resolveAlert(db: D1Database, id: string, resolvedAt: string): Promise<void> {
  await db.batch([
    db.prepare('UPDATE alerts SET resolved_at = ? WHERE id = ? AND resolved_at IS NULL').bind(resolvedAt, id),
    db.prepare('UPDATE threshold_alerts SET resolved_at = ? WHERE id = ? AND resolved_at IS NULL').bind(resolvedAt, id)
  ]);
}

export async function dashboard(db: D1Database, include: {
  metrics: boolean; history: boolean; connections: boolean; alerts: boolean; resourceCounts: boolean;
}) {
  const emptyCounts: Record<string,number> = {};
  const [current, history, connected, warnings, resourceCounts] = await Promise.all([
    include.metrics ? queryMetrics(db,{kinds:['cost','balance','counter','period_total','gauge'],limit:500}) : [],
    include.history ? queryMetrics(db,{kinds:['cost','balance'],history:true,limit:160}) : [],
    include.connections ? connections(db) : [],
    include.alerts ? alerts(db) : [],
    include.resourceCounts ? connectionResourceCounts(db) : emptyCounts
  ]);
  return { metrics: current, history, connections: connected, alerts: warnings, resourceCounts };
}
