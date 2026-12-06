import type { CollectionPage, CostRecord } from '../../../../../packages/plugin-sdk/src/index.ts';
import { previousPacificDay } from '../../../../../packages/plugin-sdk/src/time.ts';
import type { DailyCostAnomaly } from '../../../../../packages/pricing/src/anomalies.ts';
import type { CollectionJob } from './collector.ts';
import type { CostAnomalyPending } from './cost-anomaly-incidents.ts';
import { activeVercelTeamLedgerDay, vercelBilledMetric, vercelChargeDocs } from './vercel-billing-coverage.ts';
import { assessVercelCostEvidence, vercelAnomalyWindow, vercelCostAnomalyDate } from './vercel-cost-anomalies.ts';
import { resolveVercelEvidenceReceipts, vercelChargeDays, vercelReceiptSnapshotCtes, type VercelEvidenceReceipt } from './vercel-cost-evidence.ts';
import { loadVercelScheduledProducts, type VercelScheduledProducts } from './vercel-product-incident-evidence.ts';
import { vercelProductPendingEligible } from './vercel-product-incidents.ts';

const selected = `c.provider_id='vercel' AND c.status<>'paused' AND c.id=(
  SELECT vercel_connection_id FROM cost_anomaly_notification_settings WHERE id=1)`;
const unassessed = `NOT EXISTS (SELECT 1 FROM vercel_cost_anomaly_assessed_days done
  WHERE done.billing_account_key=p.pending_billing_account_key AND done.last_assessed_day>=p.pending_day)`;

// The pending marker names a newly classified local ledger revision, including its payer and exact decimal.
const currentAnchor = `EXISTS (SELECT 1 FROM cost_records m JOIN vercel_daily_charge_provenance v
    ON v.connection_id=m.connection_id AND v.source_record_key=m.source_record_key
    AND (v.observed_at,v.billing_account_key,v.billed_cost,v.charge_kind)=(m.observed_at,m.billing_account_key,m.billed_cost,'usage')
  WHERE m.connection_id=p.connection_id AND m.source_record_key=p.pending_source_record_key
    AND (m.observed_at,m.billing_account_key,m.billed_cost,m.reported_date)=
      (p.pending_at,p.pending_billing_account_key,p.pending_reported_cost,p.pending_day)
    AND (m.metric_id,m.mapping_version,m.source_type,m.source_ref,m.focus_input_version,m.billing_currency,m.grain,m.scope,m.completeness)=
      ('${vercelBilledMetric}','vercel/2','native_focus','${vercelChargeDocs}','1.3','USD','daily','account','complete')
    AND coalesce(m.source_revision,m.resource_id,m.reported_cost,m.estimated_cost,m.manual_cost) IS NULL
    AND ${activeVercelTeamLedgerDay(undefined,'m')})`;

export const vercelAnomalyEligible = `p.metric_id='${vercelBilledMetric}' AND p.currency='USD'
  AND p.connection_id=c.id AND p.pending_generation=c.generation AND length(p.pending_token)>0 AND ${selected}
  AND (p.last_assessed_day IS NULL OR p.last_assessed_day<p.pending_day)
  AND ${unassessed} AND ${currentAnchor}`;

export function vercelCostAnomalyPendingWrites(db:D1Database,job:CollectionJob,records:readonly CostRecord[],
  page:CollectionPage):D1PreparedStatement[] {
  if (job.historyDate!==undefined || records.length!==1 || page.error || page.nextCursor ||
      page.teamBillingScopeChange || page.vercelEmptyBillingDay ||
      page.sources?.some(source=>source.status!=='available' || source.error)) return [];
  const [record]=records;
  const points=page.observations.filter(point=>point.metricId===vercelBilledMetric);
  const [point]=points;
  if (!record || !point || points.length!==1 || point.costEvidence?.vercelChargeKind!=='usage' ||
      record.connectionId!==job.connectionId || record.metricId!==vercelBilledMetric || record.billedCost===null ||
      record.billedCost.length>128 || !/^(?:0|[1-9]\d*)(?:\.\d*[1-9])?$/.test(record.billedCost) ||
      record.billedCost!==point.value || record.billedCost!==point.costEvidence.billedCost || record.observedAt!==point.observedAt ||
      !record.billingAccountKey || !/^[a-f0-9]{64}$/.test(record.billingAccountKey) ||
      record.mappingVersion!=='vercel/2' || record.focusInputVersion!=='1.3' || record.sourceRef!==vercelChargeDocs ||
      record.sourceType!=='native_focus' || record.billingCurrency!=='USD' || record.scope!=='account' || record.grain!=='daily' ||
      record.completeness!=='complete' || record.resourceId!==null || record.sourceRevision!==null ||
      record.reportedCost!==null || record.estimatedCost!==null || record.manualCost!==null) return [];

  const epoch=Date.parse(record.observedAt);
  if (!Number.isFinite(epoch) || new Date(epoch).toISOString()!==record.observedAt || record.observedAt<job.observedAt) return [];
  const {date,periodStart,periodEnd}=previousPacificDay(record.observedAt);
  if (job.observedAt<periodEnd || record.reportedDate!==date || record.chargePeriodStart!==periodStart ||
      record.chargePeriodEnd!==periodEnd || point.periodStart!==periodStart || point.periodEnd!==periodEnd ||
      record.sourceRecordKey!==JSON.stringify([vercelBilledMetric,point.resourceId,'USD',periodStart,periodEnd])) return [];

  return [db.prepare(`WITH candidate AS (SELECT ?1 AS connection_id,?4 AS pending_day,?5 AS pending_at,
      ?6 AS pending_source_record_key,?7 AS pending_billing_account_key,?8 AS pending_reported_cost)
    INSERT INTO cost_anomaly_progress(connection_id,metric_id,currency,pending_day,pending_generation,pending_token,
      pending_at,pending_source_record_key,pending_billing_account_key,pending_reported_cost)
    SELECT c.id,'${vercelBilledMetric}','USD',p.pending_day,c.generation,hex(randomblob(16)),p.pending_at,
      p.pending_source_record_key,p.pending_billing_account_key,p.pending_reported_cost
    FROM candidate p JOIN connections c ON c.id=p.connection_id
    WHERE c.generation=?2 AND c.lease_token=?3 AND ${selected} AND ${unassessed} AND ${currentAnchor}
    ON CONFLICT(connection_id,metric_id,currency) DO UPDATE SET pending_day=excluded.pending_day,
      pending_generation=excluded.pending_generation,pending_token=excluded.pending_token,pending_at=excluded.pending_at,
      pending_source_record_key=excluded.pending_source_record_key,pending_billing_account_key=excluded.pending_billing_account_key,
      pending_source_revision=NULL,pending_reported_cost=excluded.pending_reported_cost
    WHERE (last_assessed_day IS NULL OR last_assessed_day<excluded.pending_day)
      AND (pending_day IS NULL OR pending_day<excluded.pending_day OR (pending_day=excluded.pending_day
        AND (pending_generation<>excluded.pending_generation OR pending_at<excluded.pending_at)))`)
    .bind(job.connectionId,job.generation,job.leaseToken,date,record.observedAt,record.sourceRecordKey,
      record.billingAccountKey,record.billedCost)];
}

export function vercelAnomalySnapshotCtes(connection:string,days:string,through:string) {
  return vercelReceiptSnapshotCtes(connection,days,through,true);
}

// Recompute every input, including prior healthy days and same-payer peers, inside the write.
// Include any later persisted correction or withdrawal, even if its timestamp is after the initial read.
function currentSnapshotCtes(proof:'?5'|'?14') {
  return vercelAnomalySnapshotCtes('?1',`json_extract(${proof},'$.days')`,"'9999-12-31T23:59:59.999Z'");
}

function matchesSnapshot(proof:'?5'|'?14') {
  return `(json_array_length(${proof},'$.days')=29 AND json_extract(${proof},'$.days[28].date')=p.pending_day
    AND json_extract(${proof},'$.signature')=(SELECT signature FROM vercel_snapshot))`;
}

export const vercelAnomalyProofCtes=currentSnapshotCtes('?14');
export const vercelAnomalyProof=matchesSnapshot('?14');

// A history receipt or linked credential can restore a missing baseline after the negative read.
// Clear only the exact pending marker whose evidence still supports that decision.
export async function discardVercelCostAnomalyPending(db:D1Database,pending:CostAnomalyPending,proof:string):Promise<void> {
  if (pending.provider!=='vercel' || pending.metricId!==vercelBilledMetric || pending.currency!=='USD') return;
  await db.prepare(`WITH ${currentSnapshotCtes('?5')}
    UPDATE cost_anomaly_progress AS p SET pending_day=NULL,pending_generation=NULL,pending_token=NULL,pending_at=NULL,
      pending_billing_account_key=NULL,pending_source_record_key=NULL,pending_source_revision=NULL,pending_reported_cost=NULL
    FROM connections c WHERE (p.connection_id,p.pending_day,p.pending_generation,p.pending_token)=(?1,?2,?3,?4)
      AND (p.pending_at,p.pending_billing_account_key,p.pending_source_record_key,p.pending_reported_cost)=(?6,?7,?8,?9)
      AND json_extract(?5,'$.monitorProducts')=${vercelProductPendingEligible}
      AND ${vercelAnomalyEligible} AND ${matchesSnapshot('?5')}`)
    .bind(pending.connectionId,pending.date,pending.generation,pending.token,proof,pending.observedThrough,
      pending.billingAccountKey,pending.sourceRecordKey,pending.reportedCost??null).run();
}

export async function loadVercelCostIncidentAssessment(db:D1Database,pending:CostAnomalyPending,now:Date):
Promise<{account:DailyCostAnomaly|null;proof:string;previousComparableAmount:string|null;
  monitorProducts:boolean;productProof:string|null;products:VercelScheduledProducts|null}|null> {
  const {date,billingAccountKey,sourceRecordKey,reportedCost,observedThrough}=pending;
  if (pending.provider!=='vercel' || pending.metricId!==vercelBilledMetric || pending.currency!=='USD' ||
      date!==vercelCostAnomalyDate(undefined,now) || !billingAccountKey || !sourceRecordKey || !reportedCost ||
      observedThrough>now.toISOString() || vercelCostAnomalyDate(undefined,new Date(observedThrough))!==date) return null;
  const days=vercelChargeDays(vercelAnomalyWindow(date));
  const snapshot=await db.prepare(`WITH ${vercelAnomalySnapshotCtes('?1','?9','?10')} SELECT json_object('days',json(?9),'signature',json(s.signature),
      'monitorProducts',${vercelProductPendingEligible}) AS proof,c.label FROM vercel_snapshot s
    CROSS JOIN cost_anomaly_progress p JOIN connections c ON c.id=p.connection_id
    WHERE (p.connection_id,p.pending_day,p.pending_generation,p.pending_token,p.pending_at,p.pending_billing_account_key,
      p.pending_source_record_key,p.pending_reported_cost)=(?1,?2,?3,?4,?5,?6,?7,?8) AND ${vercelAnomalyEligible}`)
    .bind(pending.connectionId,date,pending.generation,pending.token,observedThrough,billingAccountKey,sourceRecordKey,reportedCost,
      JSON.stringify(days),now.toISOString()).first<{proof:string;label:string}>();
  if (!snapshot) return null;
  const {signature:receipts,monitorProducts:enabled}:{signature:VercelEvidenceReceipt[];monitorProducts:number}=JSON.parse(snapshot.proof);
  const unavailable={account:null,proof:snapshot.proof,previousComparableAmount:null,monitorProducts:Boolean(enabled),productProof:null,products:null};
  const evidence=await resolveVercelEvidenceReceipts(receipts,{id:pending.connectionId,label:snapshot.label},true);
  const candidate=evidence.rows.find(row=>row.date===date);
  if (evidence.state!=='ready' || evidence.billingAccountKey!==billingAccountKey || evidence.chargeKinds?.get(date)!=='usage' ||
      candidate?.sourceRecordKey!==sourceRecordKey || candidate.observedAt!==observedThrough || candidate.amount!==reportedCost || candidate.amount.startsWith('-')) return unavailable;
  const [series,product]=await Promise.all([
    assessVercelCostEvidence(db,date,evidence),
    enabled ? loadVercelScheduledProducts(db,pending.connectionId,billingAccountKey,date,now.toISOString(),evidence) : null
  ]);
  if (!enabled && series.assessment.kind==='unavailable') return unavailable;
  const previous=series.readings.find(row=>row.date===days.at(-2)!.date);
  return {...unavailable,...product,account:series.assessment,previousComparableAmount:previous?.amount ?? null};
}

async function loadOpeningReceipts(db:D1Database,connectionId:string,date:string,now:Date,products=false) {
  if (!vercelCostAnomalyDate(date,now)) return null;
  const days=vercelChargeDays(vercelAnomalyWindow(date));
  const row=await db.prepare(`WITH ${vercelAnomalySnapshotCtes('?1','?2','?3')}
    SELECT json_object('days',json(?2),'signature',json(s.signature)) AS proof,c.label
    FROM vercel_snapshot s CROSS JOIN connections c WHERE c.id=?1 AND c.provider_id='vercel'
      ${products ? `AND c.status<>'paused' AND ${vercelProductPendingEligible}` : ''}`)
    .bind(connectionId,JSON.stringify(days),now.toISOString()).first<{proof:string;label:string}>();
  if (!row) return null;
  const {signature}:{signature:VercelEvidenceReceipt[]}=JSON.parse(row.proof);
  const evidence=await resolveVercelEvidenceReceipts(signature,{id:connectionId,label:row.label},true);
  return {proof:row.proof,evidence};
}

export async function loadVercelOpeningEvidence(db:D1Database,connectionId:string,date:string,now:Date) {
  const snapshot=await loadOpeningReceipts(db,connectionId,date,now);
  if (!snapshot) return null;
  const {proof,evidence}=snapshot;
  const series=evidence.state==='ready' ? await assessVercelCostEvidence(db,date,evidence) : null;
  return {proof,series};
}

export async function loadVercelProductOpeningEvidence(db:D1Database,connectionId:string,payer:string,date:string,now:Date) {
  const snapshot=await loadOpeningReceipts(db,connectionId,date,now,true);
  if (!snapshot) return null;
  const {proof,evidence}=snapshot;
  if (evidence.state!=='ready' || evidence.billingAccountKey!==payer || evidence.chargeKinds?.get(date)!=='usage' ||
      !evidence.rows.some(row=>row.date===date && !row.amount.startsWith('-'))) return null;
  const [series,product]=await Promise.all([
    assessVercelCostEvidence(db,date,evidence),
    loadVercelScheduledProducts(db,connectionId,payer,date,now.toISOString(),evidence)
  ]);
  return product.products.days.length ? {proof,series,...product} : null;
}
