import { activePosthogInvoiceMetric } from './posthog-invoice-voids.ts';
import { activeVercelTeamObservation } from './vercel-billing-coverage.ts';
import { activeGitHubCostDay } from './github-organization-cost-coverage.ts';
import { activeMoonshotBillObservation } from './moonshot-bill-coverage.ts';
import { activeOpenRouterObservation } from './openrouter-activity-evidence.ts';
import { utcCalendarMonth } from '../../../../../packages/plugin-sdk/src/index.ts';
import { invoiceDocumentMetrics, nonAdditiveSpendMetrics } from '../../../../../packages/providers/src/cost-mapping.ts';
import { activeLeasewebAmounts, auditedCostObservations, currentLeasewebInvoiceRows, currentNorthflankDailyCurrency, currentNovitaInvoiceRows,
  loadBillingCycleCosts, monthlyCostQuery, novitaInvoiceMetrics, selectMonthlyCostRows, sumCurrency, type BillingCycleSpend } from './cost-records.ts';
import { providerResourceKey } from './provider-resource.ts';

const monthReportedCosts = new Set(['aimlapi','anthropic','openai','openrouter','github','digitalocean','oci','posthog','aircloud','apify',
  'atlas_cloud','betterstack','hanzo','matmul_cloud','moonshot','nanogpt','northflank','plivo','qdrant','runpod','scaleway','twilio','venice']);
const invoiceMetricIds = JSON.stringify([...invoiceDocumentMetrics]);
const readingOrder = 'readingAt DESC,observedAt DESC';

// Fastly invoice history can revise a document after the last snapshot. The ledger holds its selected revision.
const costReadings = `SELECT c.provider_id AS providerId,m.connection_id AS connectionId,m.resource_id AS resourceId,
  m.coverage,m.reported_date AS reportedDate,m.metric_id AS metricId,m.currency,m.value AS amount,
  m.period_start AS periodStart,m.period_end AS periodEnd,m.observed_at AS observedAt,m.provider_updated_at AS providerUpdatedAt,
  CASE WHEN m.metric_id IN (SELECT value FROM json_each('${invoiceMetricIds}'))
    THEN COALESCE(m.provider_updated_at,m.reported_date || 'T00:00:00.000Z',m.period_start,m.observed_at)
    ELSE m.observed_at END AS readingAt
  FROM metric_current m JOIN connections c ON c.id = m.connection_id
  WHERE c.provider_id <> 'fastly' AND (m.kind = 'cost' OR m.metric_id = 'northflank.team_daily_cost')
    AND m.unit = 'money' AND m.source = 'api'
    AND m.quality = 'actual' AND length(m.currency) = 3 AND trim(m.value) <> ''
    AND m.metric_id NOT IN ('leaseweb.invoice_total','mistral.current_spend_against_limit') AND NOT (${novitaInvoiceMetrics})
    AND ${activeLeasewebAmounts} AND ${activePosthogInvoiceMetric('m')} AND ${auditedCostObservations} AND ${activeGitHubCostDay()} AND ${activeVercelTeamObservation()}
    AND ${activeMoonshotBillObservation()} AND ${activeOpenRouterObservation} AND ${currentNorthflankDailyCurrency}
    AND (c.provider_id NOT IN ('apify','dnsimple','ionos_cloud','leaseweb','upcloud')
      OR m.metric_id NOT IN (SELECT value FROM json_each('${JSON.stringify(nonAdditiveSpendMetrics)}')))
  UNION ALL
  SELECT 'leaseweb',m.connection_id,m.resource_id,m.coverage,m.reported_date,m.metric_id,m.currency,m.value,
    m.period_start,m.period_end,m.observed_at,m.provider_updated_at,COALESCE(m.provider_updated_at,m.observed_at)
    ${currentLeasewebInvoiceRows} AND m.metric_id = 'leaseweb.invoice_total'
  UNION ALL
  SELECT 'novita',m.connection_id,m.resource_id,m.coverage,m.reported_date,m.metric_id,m.currency,m.value,
    m.period_start,m.period_end,m.observed_at,m.provider_updated_at,m.reported_date || 'T00:00:00.000Z'
    ${currentNovitaInvoiceRows} AND m.metric_id = 'novita.invoice_gross'
  UNION ALL
  SELECT c.provider_id,m.connection_id,m.resource_id,m.scope,NULL,m.metric_id,m.billing_currency,m.billed_cost,
    CASE WHEN m.mapping_version = 'fastly/2' THEN m.billing_period_start END,
    CASE WHEN m.mapping_version = 'fastly/2' THEN m.billing_period_end END,
    m.observed_at,m.source_revision,COALESCE(m.source_revision,m.observed_at)
  FROM cost_records m JOIN connections c ON c.id = m.connection_id
  WHERE c.provider_id = 'fastly' AND m.metric_id = 'fastly.invoiced_amount'
    AND m.scope = 'resource' AND m.resource_id GLOB 'invoice/[0-9]*' AND substr(m.resource_id,9) NOT GLOB '*[^0-9]*'
    AND m.source_type = 'provider_api' AND length(m.billing_currency) = 3 AND trim(m.billed_cost) <> ''
    AND (m.mapping_version = 'fastly/legacy_invoice' OR (m.mapping_version = 'fastly/2'
      AND m.source_revision IS NOT NULL AND m.billing_period_start < m.billing_period_end))`;

export function loadRecentCostSamples(db: D1Database) {
  return db.prepare(`WITH readings AS (${costReadings}), ranked AS (
    SELECT *,ROW_NUMBER() OVER (PARTITION BY providerId ORDER BY ${readingOrder},metricId,connectionId,resourceId,currency) AS rank
    FROM readings WHERE providerId <> 'openrouter'
      AND metricId NOT IN (SELECT value FROM json_each(?))
      AND (metricId <> 'digitalocean.month_to_date_usage' OR providerUpdatedAt IS NOT NULL)
  ) SELECT providerId,metricId,currency,amount AS value,periodStart,periodEnd,observedAt FROM ranked WHERE rank = 1`)
    .bind(JSON.stringify(nonAdditiveSpendMetrics)).all<{
      providerId:string;metricId:string;currency:string;value:string;periodStart:string|null;periodEnd:string|null;observedAt:string;
    }>();
}

type Amount = {currency:string; amount:string};
interface ReportedReading {
  connectionId:string;
  resourceId:string;
  coverage:'account' | 'resource';
  reportedDate:string | null;
  metricId:string;
  currency:string;
  amount:string;
  periodStart:string | null;
  periodEnd:string | null;
  observedAt:string;
}

export interface ProviderSpend {
  periodStart:string;
  periodEnd:string;
  latest:string | null;
  totals:Amount[];
  reportedTotals:Amount[];
  billingCycles:BillingCycleSpend[];
  resources:{resourceId:string;connectionId:string;latest:string;totals:Amount[]}[];
  reported:ReportedReading[];
  partial:boolean;
  providerDates?:true;
}

export async function loadProviderSpend(db: D1Database, providerId: string, connectionIds: readonly string[],
  options: {resourceId?:string; currency?:string; now?:Date} = {}): Promise<ProviderSpend> {
  const asOf = (options.now ?? new Date()).toISOString();
  const {periodStart,periodEnd} = utcCalendarMonth(asOf);
  const spend:ProviderSpend = {periodStart,periodEnd,latest:null,totals:[],reportedTotals:[],billingCycles:[],resources:[],reported:[],partial:false};
  if (!connectionIds.length) return spend;

  const ids = [...new Set(connectionIds)];
  const {resourceId,currency} = options;
  const redisStats = providerId === 'upstash';
  const reportsByKey = providerId === 'nanogpt';
  const reportedMonth = redisStats || reportsByKey || (monthReportedCosts.has(providerId) && resourceId === undefined);
  const [points,billingCycles] = await Promise.all([
    monthlyCostQuery(db,periodStart,asOf,reportedMonth ? 'reportedCost' : 'billedCost',{providerId,connectionIds:ids,resourceId}),
    resourceId === undefined ? loadBillingCycleCosts(db,asOf,{providerId,connectionIds:ids}) : []
  ]);
  spend.billingCycles = currency ? billingCycles.flatMap(cycle => {
    const totals = cycle.totals.filter(total => total.currency === currency);
    const unavailableCurrencies = cycle.unavailableCurrencies?.filter(value=>value === currency);
    return totals.length || unavailableCurrencies?.length ? [{...cycle,totals,
      ...(unavailableCurrencies && {unavailableCurrencies}),products:cycle.products.filter(product=>product.currency === currency)}] : [];
  }) : billingCycles;
  if (points.results.length > 5000) return {...spend,partial:true};
  // Account revisions can replace the entire set of currencies. Apply the selected
  // currency only after reconciling the complete source partition.
  const monthly = selectMonthlyCostRows(points.results,ids.map(id => ({id,providerId})));
  const selected = currency ? monthly.selected.filter(row=>row.billingCurrency === currency) : monthly.selected;
  const billable = currency ? monthly.billable.filter(row=>row.billingCurrency === currency) : monthly.billable;
  const {ambiguous} = monthly;
  spend.partial = ambiguous || selected.some(row => row.completeness === 'partial' || row.grain === 'daily');
  if (reportedMonth && selected.length) {
    spend.reportedTotals = sumCurrency(billable,'reportedCost');
    if (billable.some(row => row.reportedDate)) spend.providerDates = true;
    spend.latest = billable.reduce<string | null>((latest,row) => !latest || row.observedAt > latest ? row.observedAt : latest,null);
  }
  if (selected.length && (!reportedMonth || redisStats || reportsByKey)) {
    if (!reportedMonth) spend.totals = sumCurrency(billable);
    const ordered = selected.toSorted((a,b) => b.observedAt.localeCompare(a.observedAt) || a.connectionId.localeCompare(b.connectionId));
    spend.latest = ordered[0]!.observedAt;
    const byResource = Map.groupBy(ordered.filter(row => row.scope === 'resource' && row.resourceId),
      row => providerResourceKey(providerId,row.connectionId,row.resourceId!));
    for (const rows of byResource.values()) {
      const {resourceId,connectionId,observedAt} = rows[0]!;
      spend.resources.push({resourceId:resourceId!,connectionId,latest:observedAt,totals:sumCurrency(rows,reportedMonth ? 'reportedCost' : 'billedCost')});
    }
    spend.resources.sort((a,b) => a.resourceId.localeCompare(b.resourceId));
    return spend;
  }
  if (billingCycles.length || providerId === 'openrouter' || (currency && monthly.selected.length && !selected.length)) return spend;

  const byResource = resourceId !== undefined;
  const reportedLimit = reportedMonth ? 5000 : 50;
  const reported = await db.prepare(`WITH readings AS (${costReadings}), ranked AS (
    SELECT *,ROW_NUMBER() OVER (
      PARTITION BY CASE WHEN providerId = 'upstash' AND coverage = 'resource' THEN '' ELSE connectionId END,
        resourceId,metricId,currency ORDER BY COALESCE(providerUpdatedAt,observedAt) DESC,observedAt DESC,connectionId
    ) AS revision FROM readings WHERE providerId = ? AND connectionId IN (SELECT value FROM json_each(?)) AND observedAt <= ?
      ${byResource ? "AND coverage = 'resource' AND resourceId = ?" : ''}
  ) SELECT connectionId,CASE WHEN coverage = 'account' THEN 'account' ELSE resourceId END AS resourceId,
    coverage,reportedDate,metricId,currency,amount,periodStart,periodEnd,observedAt
    FROM ranked WHERE revision = 1 ${currency ? 'AND currency = ?' : ''}
    ORDER BY ${readingOrder},connectionId,resourceId,metricId,currency LIMIT ?`)
    .bind(providerId,JSON.stringify(ids),asOf,...(byResource ? [resourceId] : []),...(currency ? [currency] : []),reportedLimit + 1)
    .all<ReportedReading>();
  spend.reported = reported.results.slice(0,reportedLimit);
  spend.latest ??= spend.reported[0]?.observedAt ?? null;
  spend.partial ||= reported.results.length > reportedLimit;
  return spend;
}
