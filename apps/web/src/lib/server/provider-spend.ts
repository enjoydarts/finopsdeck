import { utcCalendarMonth } from '../../../../../packages/plugin-sdk/src/index.ts';
import { loadBillingCycleCosts, monthlyCostQuery, selectMonthlyCostRows, sumCurrency, type BillingCycleSpend } from './cost-records.ts';
import { providerResourceKey } from './provider-resource.ts';

const monthReportedCosts = new Set(['anthropic','openai','openrouter','github','digitalocean','oci','posthog','aircloud','apify','atlas_cloud','dnsimple','northflank','qdrant','runpod','scaleway','venice']);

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
}

export async function loadProviderSpend(db: D1Database, providerId: string, connectionIds: readonly string[],
  options: {resourceId?:string; now?:Date} = {}): Promise<ProviderSpend> {
  const asOf = (options.now ?? new Date()).toISOString();
  const {periodStart,periodEnd} = utcCalendarMonth(asOf);
  const spend:ProviderSpend = {periodStart,periodEnd,latest:null,totals:[],reportedTotals:[],billingCycles:[],resources:[],reported:[],partial:false};
  if (!connectionIds.length) return spend;

  const ids = [...new Set(connectionIds)];
  const {resourceId} = options;
  const redisStats = providerId === 'upstash';
  const reportedMonth = redisStats || (monthReportedCosts.has(providerId) && resourceId === undefined);
  const [points,billingCycles] = await Promise.all([
    monthlyCostQuery(db,periodStart,asOf,reportedMonth ? 'reportedCost' : 'billedCost',{providerId,connectionIds:ids,resourceId}),
    resourceId === undefined ? loadBillingCycleCosts(db,asOf,{providerId,connectionIds:ids}) : []
  ]);
  spend.billingCycles = billingCycles;
  if (points.results.length > 5000) return {...spend,partial:true};
  const {selected,billable,ambiguous} = selectMonthlyCostRows(points.results,ids.map(id => ({id,providerId})));
  spend.partial = ambiguous || selected.some(row => row.completeness === 'partial' || row.grain === 'daily');
  if (reportedMonth && selected.length) {
    spend.reportedTotals = sumCurrency(billable,'reportedCost');
    spend.latest = billable.reduce<string | null>((latest,row) => !latest || row.observedAt > latest ? row.observedAt : latest,null);
  }
  if (selected.length && (!reportedMonth || redisStats)) {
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
  if (billingCycles.length || providerId === 'openrouter') return spend;

  const byResource = resourceId !== undefined;
  const reportedLimit = reportedMonth ? 5000 : 50;
  const reported = await db.prepare(`WITH ranked AS (
    SELECT m.connection_id AS connectionId,CASE WHEN m.coverage = 'account' THEN 'account' ELSE m.resource_id END AS resourceId,
    m.coverage,m.reported_date AS reportedDate,
    m.metric_id AS metricId,m.currency,m.value AS amount,m.period_start AS periodStart,m.period_end AS periodEnd,
    m.observed_at AS observedAt,ROW_NUMBER() OVER (
      PARTITION BY CASE WHEN c.provider_id = 'upstash' AND m.coverage = 'resource' THEN '' ELSE m.connection_id END,
        m.resource_id,m.metric_id,m.currency ORDER BY COALESCE(m.provider_updated_at,m.observed_at) DESC,m.observed_at DESC,m.connection_id
    ) AS revision FROM metric_current m JOIN connections c ON c.id = m.connection_id
    WHERE c.provider_id = ? AND m.connection_id IN (SELECT value FROM json_each(?))
      AND m.kind = 'cost' AND m.unit = 'money' AND m.source = 'api' AND m.quality = 'actual'
      AND length(m.currency) = 3 AND trim(m.value) <> '' AND m.observed_at <= ?
      ${byResource ? "AND m.coverage = 'resource' AND m.resource_id = ?" : ''}
  ) SELECT connectionId,resourceId,coverage,reportedDate,metricId,currency,amount,periodStart,periodEnd,observedAt
    FROM ranked WHERE revision = 1 ORDER BY observedAt DESC,connectionId,resourceId,metricId,currency LIMIT ?`)
    .bind(providerId,JSON.stringify(ids),asOf,...(byResource ? [resourceId] : []),reportedLimit + 1).all<ReportedReading>();
  spend.reported = reported.results.slice(0,reportedLimit);
  spend.latest ??= spend.reported[0]?.observedAt ?? null;
  spend.partial ||= reported.results.length > reportedLimit;
  return spend;
}
