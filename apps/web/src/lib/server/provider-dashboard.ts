import { activePosthogInvoice, activePosthogInvoiceMetric, activePosthogInvoiceResource } from './posthog-invoice-voids.ts';
import { activeVercelTeamObservation } from './vercel-billing-coverage.ts';
import { activeGitHubCostDay } from './github-organization-cost-coverage.ts';
import { activeMoonshotBillObservation } from './moonshot-bill-coverage.ts';
import { activeMoonshotWalletChartPoint } from './moonshot-wallet-visibility.ts';
import { activeOpenRouterObservation } from './openrouter-activity-evidence.ts';
import type { DashboardSectionDefinition } from '../../../../../packages/plugin-sdk/src/dashboard.ts';
import { activeCloudflareDailyObservation, activeCloudflareLedger, cloudflareReceiptJoin, activeLeasewebAmounts, activeNovitaAmounts, activeNovitaInvoice, auditedCostObservations, currentNorthflankDailyCurrency, latestFastlyInvoice } from './cost-records.ts';
import { openaiSnapshotDays } from '../../../../../packages/providers/openai/collection.ts';
import { cloudflareDailyMetric, dashboardReportingDay } from './dashboard-reporting-day.ts';
import { noNewerReplacement, replacementCostMetricIds } from './replacement-cost-partitions.ts';
import { providerResourceKey } from './provider-resource.ts';
import { visibleCloudflareAllowanceMetric, visibleCloudflareAllowanceWindow } from './cloudflare-allowance-evidence.ts';
import { activeCloudflareDailyMeterObservation } from './cloudflare-meter-revisions.ts';

export function providerDashboardDates(provider: string, monthly: boolean, filters: {from?:string;to?:string},
  timeZone: string, now: Date) {
  const localDate = new Intl.DateTimeFormat('en-CA',{timeZone,year:'numeric',month:'2-digit',day:'2-digit'});
  const today = localDate.format(now);
  const toDate = filters.to ?? (filters.from && filters.from > today ? filters.from : today);
  if (filters.from) return {fromDate:filters.from,toDate};
  const day = 86_400_000;
  const end = Date.parse(toDate);
  // OpenAI snapshots cover closed UTC days, while the chart controls use local calendar dates.
  const rollingFrom = provider === 'openai'
    ? localDate.format(new Date((filters.to ? end : Math.floor(now.getTime() / day) * day) - openaiSnapshotDays * day))
    : new Date(end - 29 * day).toISOString().slice(0,10);
  const priorMonth = new Date(toDate.slice(0,7) + '-01T00:00:00.000Z');
  priorMonth.setUTCMonth(priorMonth.getUTCMonth() - 1);
  const previousMonthStart = priorMonth.toISOString().slice(0,10);
  const fromDate = monthly && previousMonthStart < rollingFrom ? previousMonthStart : rollingFrom;
  return {fromDate,toDate};
}

export interface DashboardInterval {
  from: string;
  to: string;
  fromDate: string;
  toDate: string;
}

export interface DashboardResource {
  connectionIds: string[];
  connectionId: string;
  resourceId: string;
  resourceName: string;
  scope: 'account' | 'resource';
}

const chartPagedResourceProviders = new Set(['aircloud','apify','atlas_cloud','betterstack','brightdata','dataforseo','dnsimple','hanzo','heroku',
  'hyperstack','ionos_cloud','leaseweb','matmul_cloud','mistral','nanogpt','northflank','novita','railway','runpod','upcloud','venice']);

export function usesChartPagedResources(providerId: string) {
  return chartPagedResourceProviders.has(providerId);
}

const fastlyResourceFilters: Readonly<Record<string,string>> = {
  collection_resources:"AND m.resource_id NOT GLOB 'invoice-product-region/*'",
  metric_current:`AND ${latestFastlyInvoice}`,
  observations:`AND ${latestFastlyInvoice}`,
  cost_records:"AND m.metric_id <> 'fastly.invoiced_amount'"
};

const leasewebResourceFilters: Readonly<Record<string,string>> = {
  collection_resources:`AND NOT EXISTS (SELECT 1 FROM cost_records cancelled
    WHERE cancelled.connection_id = m.connection_id AND cancelled.resource_id = m.resource_id
      AND cancelled.mapping_version = 'leaseweb/cancelled_invoice')`,
  metric_current:`AND ${activeLeasewebAmounts}`,
  observations:`AND ${activeLeasewebAmounts}`,
  cost_records:"AND m.mapping_version <> 'leaseweb/cancelled_invoice'"
};
const novitaResourceFilters: Readonly<Record<string,string>> = {
  metric_current:`AND ${activeNovitaAmounts}`,
  observations:`AND ${activeNovitaAmounts}`,
  cost_records:`AND ${activeNovitaInvoice('m')}`
};
const posthogResourceFilters: Readonly<Record<string,string>> = {
  collection_resources:`AND ${activePosthogInvoiceResource('m')}`,
  metric_current:`AND ${activePosthogInvoiceMetric('m')}`,
  observations:`AND ${activePosthogInvoiceMetric('m')}`,
  cost_records:`AND ${activePosthogInvoice('m')}`
};
const auditedResourceFilters: Readonly<Record<string,string>> = {
  metric_current:`AND ${auditedCostObservations}`,
  observations:`AND ${auditedCostObservations}`,
  cost_records:"AND m.mapping_version NOT IN ('aircloud/legacy_daily','atlas_cloud/legacy_daily','brightdata/legacy_daily','heroku/legacy_invoice')"
};
const cloudflareResourceFilters: Readonly<Record<string,string>> = {
  metric_current:`AND ${visibleCloudflareAllowanceMetric} AND ${activeCloudflareDailyMeterObservation}`,
  observations:`AND ${visibleCloudflareAllowanceMetric} AND ${activeCloudflareDailyMeterObservation}`,
  quota_windows:`AND ${visibleCloudflareAllowanceWindow('m')}`
};

export async function loadProviderDashboardResources(db: D1Database, providerId: string,
  connections: readonly {id:string}[], resourceId?: string): Promise<DashboardResource[]> {
  if (!connections.length) return [];
  // Each source uses the same provider-checked connection allowlist. Keep historical
  // resources visible even after they disappear from the current inventory.
  const sources = [
    ['collection_resources',"'resource'",'resource_id','seen_at'],
    ['metric_current','coverage','resource_id','observed_at'],
    ['observations','coverage','resource_id','observed_at'],
    ['cost_records','scope','resource_id','observed_at'],
    ['quota_windows','scope','scope_id','observed_at']
  ] as const;
  const filters = providerId === 'fastly' ? fastlyResourceFilters : providerId === 'leaseweb' ? leasewebResourceFilters :
    providerId === 'novita' ? novitaResourceFilters : providerId === 'cloudflare' ? cloudflareResourceFilters :
      providerId === 'posthog' ? posthogResourceFilters :
      ['aircloud','atlas_cloud','brightdata','heroku'].includes(providerId)
      ? auditedResourceFilters : undefined;
  const explicitResource = resourceId !== undefined;
  const candidates = sources.map(([table,scope,id,time]) => `
    SELECT m.connection_id, ${scope} AS scope,
      CASE WHEN ${scope} = 'account' THEN '' ELSE ${id} END AS resource_id, MAX(${time}) AS latest
    FROM allowed a JOIN ${table} m ON m.connection_id = a.id
    WHERE ${scope} IN ('account','resource') AND (${scope} = 'account' OR ${id} IS NOT NULL)
      ${explicitResource ? `AND ${scope} = 'resource' AND m.${id} = ?` : ''}
      ${filters?.[table] ?? ''}
    GROUP BY 1,2,3`).join(' UNION ALL ');
  const inventory = db.prepare(`
    WITH allowed AS (
      SELECT id,label FROM connections WHERE provider_id = ? AND id IN (SELECT value FROM json_each(?))
    ), candidates AS (${candidates})
    SELECT c.connection_id AS connectionId,c.resource_id AS resourceId,c.scope,
      CASE WHEN c.scope = 'account' THEN a.label ELSE COALESCE(r.name,c.resource_id) END AS resourceName
    FROM candidates c JOIN allowed a ON a.id = c.connection_id
    LEFT JOIN collection_resources r ON r.connection_id = c.connection_id AND r.resource_id = c.resource_id
    GROUP BY c.connection_id,c.scope,c.resource_id
    ORDER BY MAX(c.latest) DESC,c.connection_id,c.scope,c.resource_id LIMIT ? OFFSET ?
  `);
  const results: Omit<DashboardResource,'connectionIds'>[] = [];
  const inventoryPageSize = 256;
  const allowedIds = JSON.stringify(connections.map(row => row.id));
  const requestedIds = explicitResource ? sources.map(() => resourceId) : [];
  for (let offset = 0; ; offset += inventoryPageSize) {
    const page = await inventory.bind(providerId,allowedIds,...requestedIds,inventoryPageSize,offset)
      .all<Omit<DashboardResource,'connectionIds'>>();
    results.push(...page.results);
    if (page.results.length < inventoryPageSize) break;
  }
  const unique = new Map<string,DashboardResource>();
  for (const row of results) {
    const key = row.scope === 'account' ? row.connectionId : providerResourceKey(providerId,row.connectionId,row.resourceId);
    const existing = unique.get(key);
    if (existing) {
      existing.connectionIds.push(row.connectionId);
      if (existing.resourceName === row.resourceId) existing.resourceName = row.resourceName;
    } else {
      unique.set(key,{...row,connectionIds:[row.connectionId]});
    }
  }
  return [...unique.values()].sort((a,b) => a.scope.localeCompare(b.scope) || a.resourceName.localeCompare(b.resourceName) ||
    a.connectionId.localeCompare(b.connectionId) || a.resourceId.localeCompare(b.resourceId));
}

type SeriesScope =
  {connectionId:string;resourceId?:string;resources?:never;providerId?:never;connections?:never;includeCloudflareDailyCosts?:never} |
  {resources:readonly DashboardResource[];connectionId?:never;resourceId?:never;providerId?:never;connections?:never;includeCloudflareDailyCosts?:boolean} |
  {providerId:string;connections:readonly {id:string}[];connectionId?:never;resourceId?:never;resources?:never;includeCloudflareDailyCosts?:never};

type Query = SeriesScope & {
  sections: readonly DashboardSectionDefinition[];
  currentMoonshotWallet?: boolean;
  section?: string;
  currency?: string;
  interval: DashboardInterval;
  page: number;
  resourcePageOnly?: boolean;
}

interface Series {
  connectionId: string;
  groupOrder: number;
  slot: number;
  totalPages: number;
  metricId: string;
  resourceId: string;
  resourceName: string | null;
  kind: string;
  unit: string;
  currency: string;
  quality: string;
  coverage: DashboardResource['scope'];
  source: string;
  section: string;
}

interface Sample {
  at: string;
  calendarDate: boolean;
  value: string;
  observedAt: string;
  completeness: string;
  resetAt: string | null;
  periodStart: string | null;
  periodEnd: string | null;
}

const cardsPerPage = 12;
const cardsPerResource = 24;
const sampleLimit = 120;
const dimensions = ['metric_id','resource_id','kind','unit','currency','quality','coverage','source'] as const;

// Snapshot collection already persists these dates in the cost ledger. Each account/day/currency
// uses the latest report partition, with its account aggregate taking precedence over product rows.
function cloudflareDailyCosts(allowedIds: string, byCurrency = false) {
  return `ranked_daily_bills AS (
    SELECT m.connection_id,m.metric_id,m.billing_currency,m.observed_at,m.completeness,m.source_revision,
      m.billed_cost,m.contracted_cost,m.charge_period_start,m.charge_period_end,
      DENSE_RANK() OVER (PARTITION BY m.connection_id,m.billing_currency,m.charge_period_start
      ORDER BY COALESCE(m.source_revision,m.observed_at) DESC,m.observed_at DESC,
        (m.metric_id = 'cloudflare.daily_billed_usage_cost') DESC) AS snapshot_rank
    FROM cost_records m ${cloudflareReceiptJoin}
    WHERE ${activeCloudflareLedger} AND m.connection_id IN (${allowedIds}) AND m.resource_id IS NULL AND m.billing_account_key IS NOT NULL
      AND m.source_type = 'provider_api' AND m.mapping_version = 'cloudflare/1'
      AND m.scope = 'account' AND m.grain = 'daily' AND ${cloudflareDailyMetric}
      AND m.charge_period_start >= ? || 'T00:00:00.000Z' AND m.charge_period_start <= ? || 'T00:00:00.000Z'
      AND substr(m.charge_period_start,11) = 'T00:00:00.000Z'
      AND m.charge_period_end = strftime('%Y-%m-%dT%H:%M:%fZ',m.charge_period_start,'+1 day')
      AND m.charge_period_end <= m.observed_at
      AND (m.billed_cost IS NOT NULL OR m.reported_cost = m.contracted_cost)
      ${byCurrency ? 'AND m.billing_currency = ?' : ''}
  ), daily_bills AS (
    SELECT connection_id,metric_id,'account' AS resource_id,'cost' AS kind,'money' AS unit,billing_currency AS currency,
      'actual' AS quality,'account' AS coverage,'api' AS source,observed_at,completeness,
      COALESCE(billed_cost,contracted_cost) AS value,source_revision AS provider_updated_at,
      substr(charge_period_start,1,10) AS reported_date,charge_period_start AS period_start,charge_period_end AS period_end,
      NULL AS reset_at
    FROM ranked_daily_bills WHERE snapshot_rank = 1
  ), `;
}

// Manual history can have an observation for the same day. Keep legacy dates where no ledger
// report exists and replace duplicates or obsolete product partitions for authoritative days.
const withoutDailyBills = `AND ${activeCloudflareDailyObservation} AND NOT (${cloudflareDailyMetric} AND m.kind = 'cost' AND m.coverage = 'account'
  AND m.quality = 'actual' AND m.source = 'api' AND EXISTS (
    SELECT 1 FROM daily_bills d WHERE d.connection_id = m.connection_id AND d.currency = m.currency
      AND (d.reported_date = m.reported_date OR (m.reported_date IS NULL
        AND d.period_start = m.period_start AND d.period_end = m.period_end))
  ))`;

function chartClock(includeCloudflareDailyCosts: boolean) {
  const date = dashboardReportingDay(includeCloudflareDailyCosts);
  // Revisable reports retain their reporting date. Active counters, gauges and allowances use snapshots.
  const timestamp = `CASE WHEN ${date} IS NOT NULL THEN ${date} || 'T00:00:00.000Z'
    WHEN m.period_start < m.period_end AND m.period_end <= m.observed_at THEN m.period_start
    ELSE COALESCE(m.provider_updated_at,m.observed_at) END`;
  const inWindow = `((${date} IS NOT NULL AND ${date} >= ? AND ${date} <= ?)
    OR (${date} IS NULL AND ${timestamp} >= ? AND ${timestamp} < ?))`;
  return {date,timestamp,inWindow};
}
// A revision can live in history or current storage. Compare receipt identities
// before selecting a currency so obsolete partitions never become chart points.
const replacementMetrics = replacementCostMetricIds.map(id => `'${id}'`).join(',');
const latestReplacement = `(m.metric_id NOT IN (${replacementMetrics}) OR m.coverage <> 'account' OR m.source <> 'api'
  OR (m.period_start IS NULL AND m.reported_date IS NULL)
  OR (${noNewerReplacement('observations')} AND ${noNewerReplacement('metric_current')}))`;
const hasReading = `m.quality <> 'unavailable' AND trim(m.value) <> ''
  AND (m.unit NOT IN ('money','money_per_hour','money_per_minute','money_per_unit') OR length(m.currency) = 3)
  AND m.metric_id <> 'dnsimple.daily_outstanding' AND ${visibleCloudflareAllowanceMetric} AND ${activeCloudflareDailyMeterObservation}
  AND ${latestFastlyInvoice} AND ${activeLeasewebAmounts} AND ${activeNovitaAmounts} AND ${activePosthogInvoiceMetric('m')}
  AND ${auditedCostObservations} AND ${activeGitHubCostDay()} AND ${activeVercelTeamObservation()}
  AND ${activeMoonshotBillObservation()} AND ${activeOpenRouterObservation} AND ${currentNorthflankDailyCurrency} AND ${latestReplacement}`;

export async function loadDashboardSeries(db: D1Database, options: Query) {
  const { connectionId, resourceId, sections, section, interval, page, includeCloudflareDailyCosts } = options;
  const walletPolicy = options.currentMoonshotWallet ? `AND ${activeMoonshotWalletChartPoint()}` : '';
  const layout = sections.flatMap(group => group.metrics.map(metric => ({...metric,section:group.id})));
  if (options.resources?.length === 0 || options.connections?.length === 0) {
    return {series:[],page:1,totalPages:0,hasNext:false};
  }
  const fromInventory = options.resources !== undefined;
  const byProvider = options.providerId !== undefined;
  const resourcePageOnly = byProvider && options.resourcePageOnly === true;
  const pageSize = fromInventory || byProvider ? cardsPerResource : cardsPerPage;
  const dates = [interval.fromDate,interval.toDate,interval.from,interval.to];
  const explicitResource = resourceId !== undefined;
  const matching = explicitResource ? "m.connection_id = ? AND m.resource_id = ? AND m.coverage = 'resource'" : 'm.connection_id = ?';
  const scope = explicitResource ? [connectionId!,resourceId] : [connectionId!];
  const allowlist = byProvider ? `SELECT id AS connection_id,label FROM connections
      WHERE provider_id = ? AND id IN (SELECT value FROM json_each(?))` : `
      SELECT ids.value AS connection_id,r.value ->> '$.connectionId' AS preferred_id,r.value ->> '$.resourceId' AS resource_id,
        r.value ->> '$.scope' AS scope,CAST(r.key AS INTEGER) AS priority
      FROM json_each(?) r JOIN json_each(r.value,'$.connectionIds') ids`;
  const allowlistArgs = byProvider ? [options.providerId!,JSON.stringify(options.connections!.map(({id}) => id))] :
    [JSON.stringify(options.resources ?? [])];
  const matchScope = byProvider ? '' : fromInventory
    ? " AND m.coverage = a.scope AND (a.scope = 'account' OR m.resource_id = a.resource_id)" : '';
  const {inWindow} = chartClock(Boolean(includeCloudflareDailyCosts));
  const measured = (table:string) => `
    SELECT ${fromInventory ? 'a.preferred_id' : 'm.connection_id'} AS connection_id,${dimensions.map(key => 'm.' + key).join(', ')},
      ${fromInventory ? 'a.priority' : '0'} AS inventory_order
    FROM ${fromInventory || byProvider ? `allowed a JOIN ${table} m ON m.connection_id = a.connection_id${matchScope}` : table + ' m'}
    WHERE ${fromInventory || byProvider ? '' : matching + ' AND '}${inWindow} AND ${hasReading} ${walletPolicy}
      ${resourcePageOnly ? "AND m.coverage = 'resource'" : ''}
      ${includeCloudflareDailyCosts && table !== 'daily_bills' ? withoutDailyBills : ''}`;
  const args = fromInventory || byProvider ? dates : [...scope,...dates];
  const ledgerArgs = includeCloudflareDailyCosts ? dates.slice(0,2) : [];
  const order = "CASE WHEN s.kind = 'cost' THEN 0 ELSE 1 END, COALESCE(d.priority,2147483647), " +
    dimensions.map(key => 's.' + key).join(', ');
  // Each of these providers scopes resource IDs to the connection. Rank matching
  // groups in SQL so page size does not depend on the retained inventory size.
  const groupOrder = byProvider ? `DENSE_RANK() OVER (ORDER BY s.coverage,
      CASE WHEN s.coverage = 'account' THEN a.label ELSE COALESCE(r.name,s.resource_id) END COLLATE NOCASE,
      s.connection_id,CASE WHEN s.coverage = 'resource' THEN s.resource_id ELSE '' END)` : 's.inventory_order';
  const slots = resourcePageOnly
    ? `SELECT *,1 + (ROW_NUMBER() OVER (ORDER BY groupOrder) - 1) / ${cardsPerResource} AS slot FROM cards WHERE position = 1`
    : `SELECT *,DENSE_RANK() OVER (ORDER BY groupOrder,(position - 1) / ${pageSize}) AS slot FROM cards`;
  // Rank only chart-bearing groups so filtered resources never add empty pages.
  // Keep scopes together and split a scope only when it exceeds the page size.
  const results = await db.prepare(`
    WITH definitions AS (
      SELECT value ->> '$.id' AS metric, value ->> '$.section' AS section, CAST(key AS INTEGER) AS priority
      FROM json_each(?)
    ), allowed AS (${allowlist}),
    ${includeCloudflareDailyCosts ? cloudflareDailyCosts("SELECT connection_id FROM allowed WHERE scope = 'account'") : ''}
    measured AS (
      ${measured('metric_current')} UNION ${measured('observations')}
      ${includeCloudflareDailyCosts ? 'UNION ' + measured('daily_bills') : ''}
    ), labeled AS (
      SELECT s.*,${groupOrder} AS group_order,r.name AS resource_name
      FROM measured s
      ${byProvider ? 'JOIN allowed a ON a.connection_id = s.connection_id' : ''}
      LEFT JOIN collection_resources r ON r.connection_id = s.connection_id AND r.resource_id = s.resource_id
      ${options.currency ? 'WHERE s.currency = ?' : ''}
    ), cards AS (
      SELECT ROW_NUMBER() OVER (PARTITION BY s.group_order ORDER BY ${order}) AS position,
        s.connection_id AS connectionId,s.group_order AS groupOrder,s.metric_id AS metricId,s.resource_id AS resourceId,
        s.resource_name AS resourceName,s.kind,s.unit,s.currency,s.quality,s.coverage,s.source,COALESCE(d.section,'other') AS section
      FROM labeled s LEFT JOIN definitions d ON d.metric = s.metric_id
      WHERE (? IS NULL OR COALESCE(d.section,'other') = ?)
    ), chunks AS (
      ${slots}
    ), counted AS (
      SELECT *,MAX(slot) OVER () AS totalPages FROM chunks
    )
    SELECT * FROM counted WHERE slot = min(?,totalPages) ORDER BY ${resourcePageOnly ? 'groupOrder' : 'position'} LIMIT ${pageSize}
  `).bind(JSON.stringify(layout),...allowlistArgs,...ledgerArgs,...args,...args,...(includeCloudflareDailyCosts ? args : []),...(options.currency ? [options.currency] : []),section ?? null,section ?? null,
    page).all<Series>();
  const selected = results.results;
  const current = selected[0];
  if (!current) return {series:[],page:1,totalPages:0,hasNext:false};

  // The resource spending panel uses group names and page counts without chart histories.
  const definition = new Map(layout.map(metric => [metric.id,metric]));
  const slice = resourcePageOnly ? null : dbPrepareSamples(db,walletPolicy);
  const billSlice = includeCloudflareDailyCosts ? dbPrepareSamples(db,walletPolicy,true) : undefined;
  const rows = slice ? await db.batch<Sample>(selected.map(series => {
    const ids = options.resources?.[series.groupOrder]?.connectionIds ?? [series.connectionId];
    const args = sampleArguments(series,dates);
    if (billSlice && series.coverage === 'account' && series.kind === 'cost' && series.quality === 'actual' &&
        /^cloudflare\.daily_.*billed_usage_cost$/.test(series.metricId)) {
      return billSlice.bind(JSON.stringify(ids),...ledgerArgs,series.currency,...args,...args,...args,series.connectionId,sampleLimit + 1);
    }
    return slice.bind(JSON.stringify(ids),...args,...args,series.connectionId,sampleLimit + 1);
  })) : [];
  return {page:current.slot,totalPages:current.totalPages,hasNext:current.slot < current.totalPages,series:selected.map((series,index) => {
    const points = rows[index]?.results ?? [];
    const chart = definition.get(series.metricId);
    return {...series,id:JSON.stringify([series.connectionId,series.metricId,series.resourceId,series.kind,series.unit,series.currency,series.quality,series.coverage,series.source]),
      currency:series.currency || null,mode:chart?.chart ?? 'point' as const,grain:chart?.grain ?? 'unknown' as const,
      capped:points.length > sampleLimit,
      samples:points.slice(0,sampleLimit).reverse().map(point => ({...point,calendarDate:Boolean(point.calendarDate)}))};
  })};
}

function sampleArguments(series: Series, dates: string[]) {
  return [series.metricId,series.resourceId,series.kind,series.unit,series.currency,series.quality,series.coverage,series.source,...dates];
}

function dbPrepareSamples(db: D1Database, walletPolicy: string, includeCloudflareDailyCosts = false) {
  const {date,timestamp,inWindow} = chartClock(includeCloudflareDailyCosts);
  const match = `m.connection_id IN (SELECT value FROM allowed) AND ${dimensions.map(key => `m.${key} = ?`).join(' AND ')}
    AND ${inWindow} AND ${hasReading} ${walletPolicy}`;
  const fields = `m.connection_id,${timestamp} AS at,${date} IS NOT NULL AS calendarDate,m.value,m.observed_at AS observedAt,
    COALESCE(m.provider_updated_at,m.observed_at) AS providerRevision,m.completeness,m.reset_at AS resetAt,
    m.period_start AS periodStart,m.period_end AS periodEnd,
    CASE WHEN m.kind = 'cost' AND ${date} IS NULL AND m.period_start < m.period_end AND m.period_end <= m.observed_at
      THEN m.period_end END AS closedPeriodEnd`;
  return db.prepare(`
    WITH allowed AS (SELECT value FROM json_each(?)),
    ${includeCloudflareDailyCosts ? cloudflareDailyCosts('SELECT value FROM allowed',true) : ''}
    candidates AS (
      SELECT ${fields} FROM observations m WHERE ${match} ${includeCloudflareDailyCosts ? withoutDailyBills : ''}
      UNION ALL
      SELECT ${fields} FROM metric_current m WHERE ${match} ${includeCloudflareDailyCosts ? withoutDailyBills : ''}
      ${includeCloudflareDailyCosts ? `UNION ALL SELECT ${fields} FROM daily_bills m WHERE ${match}` : ''}
    ), ranked AS (
      SELECT *,ROW_NUMBER() OVER (PARTITION BY at,closedPeriodEnd
        ORDER BY providerRevision DESC,observedAt DESC,(connection_id = ?) DESC,connection_id) AS revision FROM candidates
    )
    SELECT at,calendarDate,value,observedAt,completeness,resetAt,periodStart,periodEnd FROM ranked WHERE revision = 1
    ORDER BY at DESC,closedPeriodEnd DESC LIMIT ?
  `);
}
