import type { CollectionPage, CostRecord } from '../../../../../packages/plugin-sdk/src/index.ts';
import type { DailyCostAnomaly } from '../../../../../packages/pricing/src/anomalies.ts';
import { openaiSnapshotDays } from '../../../../../packages/providers/openai/collection.ts';
import { openaiOrganizationCostRef } from '../../../../../packages/providers/src/cost-mapping.ts';
import type { CollectionJob } from './collector.ts';
import type { CostAnomalyPending } from './cost-anomaly-incidents.ts';
import { defaultCostAnomalyThresholds, loadCostAnomalyThresholds } from './cost-anomaly-thresholds.ts';
import { dailyCostLedgerCtes, dailyCostReportLimit } from './daily-cost-evidence.ts';
import { historyDate } from './history.ts';
import { assessOpenAICurrency, openAIAnomalyCurrencyLimit, openAIAnomalyLookbackDays, openAICostAnomalyDate,
  type OpenAIAnomalyReading } from './openai-cost-anomalies.ts';

export const openAIAnomalyMetric = 'openai.daily_cost';
const dayMs = 86_400_000;
const latest = "'9999-12-31T23:59:59.999Z'";
const selected = `c.provider_id='openai' AND c.status<>'paused' AND c.id=(
  SELECT openai_connection_id FROM cost_anomaly_notification_settings WHERE id=1)`;
// OpenAI publishes one account amount per UTC day. A later currency correction cannot
// reassess an already consumed day, including one that never opened an incident.
const unassessed = `NOT EXISTS (SELECT 1 FROM cost_anomaly_progress done WHERE done.connection_id=p.connection_id
  AND done.metric_id='${openAIAnomalyMetric}' AND done.last_assessed_day>=p.pending_day)`;
const midnight = (date:string) => date + 'T00:00:00.000Z';
const sqlMidnight = (date:string,offset:number) => `strftime('%Y-%m-%dT00:00:00.000Z',${date},'${offset} days')`;
function ledger(connection:string,start:string,end:string,through:string) {
  return `scope AS (SELECT 1 AS count,${connection} AS id), ${dailyCostLedgerCtes('openai',{
    metric:"'"+openAIAnomalyMetric+"'",mapping:"'openai/1'",ref:"'"+openaiOrganizationCostRef+"'",
    start,end,through
  })}`;
}

// A receipt can change currencies. Resolve the latest revision across the whole day before looking
// for the pending currency, and require the exact source key and amount under the current lease.
const currentCandidate = `EXISTS (WITH ${ledger('p.connection_id',sqlMidnight('p.pending_day',0),sqlMidnight('p.pending_day',1),latest)}
  SELECT 1 FROM ranked r WHERE r.revision=1 AND r.amount=p.pending_reported_cost
    AND r.observed_at=p.pending_at AND r.billing_currency=p.currency AND r.billing_account_key IS NULL
    AND r.source_record_key=p.pending_source_record_key AND (SELECT count(*) FROM inputs)<=${dailyCostReportLimit})`;
export const openAIAnomalyEligible = `(p.metric_id='${openAIAnomalyMetric}' AND p.currency GLOB '[A-Z][A-Z][A-Z]'
  AND p.connection_id=c.id AND p.pending_generation=c.generation AND length(p.pending_token)>0 AND ${selected}
  AND p.pending_billing_account_key IS NULL AND p.pending_day=date(p.pending_at,'-2 days')
  AND ${unassessed}
  AND p.pending_source_record_key=json_array(p.metric_id,'account',p.currency,${sqlMidnight('p.pending_day',0)},${sqlMidnight('p.pending_day',1)})
  AND length(p.pending_reported_cost) BETWEEN 1 AND 228 AND json_valid(p.pending_reported_cost)
  AND p.pending_reported_cost NOT GLOB '*[^0-9.]*' AND ${currentCandidate})`;

function snapshotCtes(through:string) {
  const start=sqlMidnight('?4',-openAIAnomalyLookbackDays),end=sqlMidnight('?4',1);
  // ranked.amount is non-null for at most one current currency per date. Include every such
  // receipt in the selected series, including early and signed adjustments, in chronological order.
  return `${ledger('?1',start,end,through)}, openai_snapshot AS MATERIALIZED (
    SELECT json_group_array(json_object('date',substr(charge_period_start,1,10),'chargeEnd',charge_period_end,
      'observedAt',observed_at,'receipt',receipt,'amount',amount)
      ORDER BY charge_period_start) AS proof
    FROM ranked WHERE revision=1 AND billing_currency=?3 AND amount IS NOT NULL AND length(amount)<=228
    HAVING (SELECT count(*) FROM inputs)<=${dailyCostReportLimit}
      AND (SELECT count(DISTINCT billing_currency) FROM inputs)<=${openAIAnomalyCurrencyLimit})`;
}

export const openAIAnomalyProofCtes = snapshotCtes(latest);
export const openAIAnomalyProof = `(p.pending_day=date(?7,'-2 days') AND ?14=(SELECT proof FROM openai_snapshot))`;

export function openAICostAnomalyPendingWrites(db:D1Database,job:CollectionJob,page:CollectionPage,
  records:readonly CostRecord[],receivedAt:string):D1PreparedStatement[] {
  const window=page.completedDailyCostWindow;
  const clock=new Date(receivedAt);
  const day=openAICostAnomalyDate(undefined,clock);
  if (job.historyDate!==undefined || !day || clock.toISOString()!==receivedAt || !window ||
      !historyDate(window.start) || !historyDate(window.end) || day<window.start || day>=window.end ||
      midnight(window.end)>receivedAt || Date.parse(window.end)-Date.parse(window.start)>openaiSnapshotDays*dayMs ||
      !page.sources?.some(row=>row.id==='/v1/organization/costs' && row.status==='available' && !row.error)) return [];
  const start=midnight(day),end=new Date(Date.parse(day)+dayMs).toISOString();
  const candidates=records.filter(r=>r.connectionId===job.connectionId && r.metricId===openAIAnomalyMetric && r.chargePeriodStart===start);
  const [r]=candidates;
  if (candidates.length!==1 || !r || r.mappingVersion!=='openai/1' || r.sourceRef!==openaiOrganizationCostRef ||
      r.sourceType!=='provider_api' || r.completeness!=='complete' || r.chargePeriodEnd!==end || r.observedAt!==receivedAt ||
      r.scope!=='account' || r.grain!=='daily' || r.resourceId!==null || r.billingAccountKey!==null || r.billedCost!==null ||
      !r.reportedCost || r.reportedCost.length>228 || !/^(?:0|[1-9]\d*)(?:\.\d*[1-9])?$/.test(r.reportedCost) ||
      !/^[A-Z]{3}$/.test(r.billingCurrency) ||
      r.sourceRecordKey!==JSON.stringify([openAIAnomalyMetric,'account',r.billingCurrency,start,end])) return [];

  return [db.prepare(`WITH candidate AS (SELECT ?1 AS connection_id,?4 AS pending_day,?5 AS pending_at,
      ?6 AS currency,?7 AS pending_source_record_key,?8 AS pending_reported_cost)
    INSERT INTO cost_anomaly_progress(connection_id,metric_id,currency,pending_day,pending_generation,pending_token,
      pending_at,pending_source_record_key,pending_reported_cost)
    SELECT c.id,'${openAIAnomalyMetric}',p.currency,p.pending_day,c.generation,hex(randomblob(16)),
      p.pending_at,p.pending_source_record_key,p.pending_reported_cost
    FROM candidate p JOIN connections c ON c.id=p.connection_id
    WHERE c.generation=?2 AND c.lease_token=?3 AND ${selected} AND ${unassessed} AND ${currentCandidate}
    ON CONFLICT(connection_id,metric_id,currency) DO UPDATE SET pending_day=excluded.pending_day,
      pending_generation=excluded.pending_generation,pending_token=excluded.pending_token,pending_at=excluded.pending_at,
      pending_billing_account_key=NULL,pending_source_record_key=excluded.pending_source_record_key,
      pending_reported_cost=excluded.pending_reported_cost
    WHERE (last_assessed_day IS NULL OR last_assessed_day<excluded.pending_day)
      AND (pending_day IS NULL OR pending_day<excluded.pending_day OR (pending_day=excluded.pending_day
        AND (pending_generation<>excluded.pending_generation OR pending_at<excluded.pending_at)))`)
    .bind(job.connectionId,job.generation,job.leaseToken,day,receivedAt,r.billingCurrency,r.sourceRecordKey,r.reportedCost)];
}

export async function loadOpenAICostIncidentAssessment(db:D1Database,pending:CostAnomalyPending,now:Date):
Promise<{account:DailyCostAnomaly;proof:string;previousComparableAmount:string|null}|null> {
  const {date,currency,observedThrough,sourceRecordKey,reportedCost}=pending;
  if (pending.provider!=='openai' || pending.metricId!==openAIAnomalyMetric || pending.billingAccountKey!==null ||
      date!==openAICostAnomalyDate(undefined,now) || observedThrough>now.toISOString() || !sourceRecordKey || !reportedCost) return null;
  const row=await db.prepare(`WITH ${snapshotCtes('?10')} SELECT s.proof FROM openai_snapshot s
    CROSS JOIN cost_anomaly_progress p JOIN connections c ON c.id=p.connection_id
    WHERE p.connection_id=?1 AND p.metric_id=?2 AND p.currency=?3 AND p.pending_day=?4 AND p.pending_generation=?5
      AND p.pending_token=?6 AND p.pending_at=?7 AND p.pending_source_record_key=?8 AND p.pending_reported_cost=?9
      AND ${openAIAnomalyEligible}`).bind(pending.connectionId,pending.metricId,currency,date,pending.generation,pending.token,
      observedThrough,sourceRecordKey,reportedCost,now.toISOString()).first<{proof:string}>();
  if (!row) return null;
  const receipts:OpenAIAnomalyReading[]=JSON.parse(row.proof);
  const candidate=receipts.at(-1);
  if (candidate?.date!==date || candidate.observedAt!==observedThrough || candidate.amount!==reportedCost) return null;
  const [rule]=await loadCostAnomalyThresholds(db,[currency]);
  const {assessment:account,readings}=assessOpenAICurrency(date,currency,receipts,rule ?? defaultCostAnomalyThresholds);
  if (account.kind==='unavailable') return null;
  const previousDay=new Date(Date.parse(date)-dayMs).toISOString().slice(0,10);
  const previous=readings.find(r=>r.date===previousDay);
  return {account,proof:row.proof,previousComparableAmount:previous && !previous.amount.startsWith('-') ? previous.amount : null};
}
