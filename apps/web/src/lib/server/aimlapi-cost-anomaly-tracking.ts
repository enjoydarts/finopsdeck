import type { CollectionPage, CostRecord } from '../../../../../packages/plugin-sdk/src/index.ts';
import { evaluateDailyCostAnomaly, type DailyCostAnomaly, type DailyCostAnomalyThresholds } from '../../../../../packages/pricing/src/anomalies.ts';
import { aimlapiWalletCharge } from '../../../../../packages/providers/src/cost-mapping.ts';
import { aimlapiCostAnomalyDate, type AimlapiCostAnomalySeries } from './aimlapi-cost-anomalies.ts';
import { verifiedModelCharges } from './aimlapi-cost-evidence.ts';
import { aimlapiChargeLedger, aimlapiEvidenceCtes, aimlapiSourceAvailable, aimlapiWalletMetricMatch } from './aimlapi-cost-forecast.ts';
import { maxAimlapiModelAnomalyCandidates } from './aimlapi-model-anomaly-assessment.ts';
import { aimlapiModelWindowCtes, decodeAimlapiModelWindow, type AimlapiMonitoringDay } from './aimlapi-model-monitoring-evidence.ts';
import { aimlapiWalletBalanceSource, aimlapiWalletDebitSource } from './aimlapi-wallet-receipts.ts';
import type { CollectionJob } from './collector.ts';
import type { CostAnomalyPending } from './cost-anomaly-incidents.ts';
import { defaultCostAnomalyThresholds } from './cost-anomaly-thresholds.ts';
import { shiftForecastDate, storedAmount } from './forecast-sample-model.ts';

const selected=`c.provider_id='aimlapi' AND c.id=(SELECT aimlapi_connection_id FROM cost_anomaly_notification_settings WHERE id=1)`;
const unassessed=`NOT EXISTS (SELECT 1 FROM aimlapi_cost_anomaly_assessed_days done
  WHERE done.billing_account_key=p.pending_billing_account_key AND done.last_assessed_day>=p.pending_day)`;
const endOfDay="date(p.pending_day,'+1 day')||'T00:00:00.000Z'";

// The marker names the debit receipt. The later collection completion publishes the payer identity.
function anchor(published:boolean) {
  return `EXISTS (SELECT 1 FROM aimlapi_wallet_forecast_receipts r JOIN metric_current b ON ${aimlapiWalletMetricMatch}
    JOIN aimlapi_model_cost_days own ON own.connection_id=c.id AND own.generation=c.generation
      AND own.billing_account_key=r.billing_account_key AND own.posting_date=r.posting_date
      AND own.observed_at=r.debit_observed_at AND own.amount=p.pending_reported_cost
    JOIN cost_records m ON m.connection_id=c.id AND m.source_record_key=p.pending_source_record_key
      AND m.billing_account_key=r.billing_account_key AND m.reported_date=r.posting_date
      AND m.observed_at=r.debit_observed_at AND m.reported_cost=own.amount
    WHERE r.connection_id=c.id AND r.generation=c.generation AND r.billing_account_key=p.pending_billing_account_key
      AND r.posting_date=p.pending_day AND p.pending_day=date(p.pending_at,'-1 day') AND r.debit_observed_at=p.pending_at
      AND date(r.observed_at)=date(p.pending_at) AND r.observed_at<=r.collected_at AND p.pending_at<=r.collected_at
      AND ${aimlapiChargeLedger('m','r.billing_account_key','r.posting_date',endOfDay)}
      AND ${published ? `r.collected_at<=c.last_collected_at AND c.status IN ('connected','partial')
        AND (c.status='connected' OR c.last_attempt_at<=round(unixepoch(c.last_collected_at,'subsec')*1000))
        AND ${aimlapiSourceAvailable(aimlapiWalletBalanceSource)} AND ${aimlapiSourceAvailable(aimlapiWalletDebitSource)}`
        : 'r.collected_at=?9 AND r.observed_at=?10'})`;
}

export const aimlapiAnomalyEligible=`p.metric_id='${aimlapiWalletCharge}' AND p.currency='USD'
  AND p.connection_id=c.id AND p.pending_generation=c.generation AND length(p.pending_token)>0 AND ${selected}
  AND (p.last_assessed_day IS NULL OR p.last_assessed_day<p.pending_day) AND ${unassessed} AND ${anchor(true)}`;

export function aimlapiCostAnomalyPendingWrites(db:D1Database,job:CollectionJob,page:CollectionPage,records:readonly CostRecord[]) {
  const day=page.aimlapiModelCostDay,wallet=page.aimlapiWalletEvidence;
  if (job.historyDate!==undefined || day?.status!=='complete' || !wallet ||
    wallet.billingAccountId!==day.billingAccountId || wallet.postingDate!==day.postingDate || wallet.debitObservedAt!==day.observedAt) return [];
  const available=(id:string)=>{
    const matched=page.sources?.filter(s=>s.id===id);
    return matched?.length===1 && matched[0]?.status==='available' && !matched[0].error;
  };
  const ms=Date.parse(job.observedAt);
  if (!Number.isFinite(ms) || new Date(ms).toISOString()!==job.observedAt || day.postingDate!==aimlapiCostAnomalyDate(undefined,new Date(ms))
    || !available(aimlapiWalletBalanceSource) || !available(aimlapiWalletDebitSource)) return [];
  const charges=records.filter(r=>r.metricId===aimlapiWalletCharge);
  const [r]=charges;
  if (charges.length!==1 || !r || r.connectionId!==job.connectionId || !r.billingAccountKey ||
    r.observedAt!==day.observedAt || r.reportedDate!==day.postingDate || r.reportedCost===null || r.reportedCost.startsWith('-') ||
    r.reportedCost.length>228 || !storedAmount(r.reportedCost) ||
    r.sourceRecordKey!==JSON.stringify([aimlapiWalletCharge,r.billingAccountKey,day.postingDate])) return [];
  return [db.prepare(`WITH candidate AS (SELECT ?1 AS connection_id,?4 AS pending_day,?5 AS pending_at,
        ?6 AS pending_source_record_key,?7 AS pending_billing_account_key,?8 AS pending_reported_cost)
    INSERT INTO cost_anomaly_progress(connection_id,metric_id,currency,pending_day,pending_generation,pending_token,
      pending_at,pending_source_record_key,pending_billing_account_key,pending_reported_cost)
    SELECT c.id,'${aimlapiWalletCharge}','USD',p.pending_day,c.generation,hex(randomblob(16)),p.pending_at,
      p.pending_source_record_key,p.pending_billing_account_key,p.pending_reported_cost FROM candidate p JOIN connections c ON c.id=p.connection_id
    WHERE c.generation=?2 AND c.lease_token=?3 AND c.status<>'paused' AND c.collection_cursor IS NULL
      AND ${selected} AND ${unassessed} AND ${anchor(false)}
    ON CONFLICT(connection_id,metric_id,currency) DO UPDATE SET pending_day=excluded.pending_day,pending_generation=excluded.pending_generation,
      pending_token=excluded.pending_token,pending_at=excluded.pending_at,pending_source_record_key=excluded.pending_source_record_key,
      pending_billing_account_key=excluded.pending_billing_account_key,pending_source_revision=NULL,pending_reported_cost=excluded.pending_reported_cost
    WHERE (last_assessed_day IS NULL OR last_assessed_day<excluded.pending_day) AND (pending_day IS NULL OR pending_day<excluded.pending_day
      OR (pending_day=excluded.pending_day AND (pending_generation<>excluded.pending_generation OR pending_at<excluded.pending_at)))`)
    .bind(job.connectionId,job.generation,job.leaseToken,day.postingDate,r.observedAt,r.sourceRecordKey,r.billingAccountKey,r.reportedCost,
      job.observedAt,wallet.observedAt)];
}

// An already-persisted contradiction vetoes a decision even if its clock is ahead of the worker.
const conflictsThrough="'9999-12-31T23:59:59.999Z'";

export function aimlapiOpeningSnapshotCtes(connection:string,start:string,end:string,asOf:string,through:string,includeModels=false) {
  const {minimumAbsoluteIncrease,minimumRelativeIncreaseBps}=defaultCostAnomalyThresholds;
  return `${aimlapiEvidenceCtes(true,false,through,{connection,start,end,asOf,positiveThrough:through,
    modelCharges:includeModels ? verifiedModelCharges(through) : undefined})},
    aimlapi_day AS (SELECT d.date,
      CASE WHEN e.observedAt<=${asOf} THEN e.amount END AS amount,
      CASE WHEN e.observedAt<=${asOf} THEN e.observedAt END AS observedAt,
      CASE WHEN e.observedAt>${asOf} THEN json_array(e.observedAt,e.amount) END AS later
      FROM days d LEFT JOIN evidence e ON e.date=d.date AND d.date>=min(date(${asOf},'start of month','-1 month'),date(${asOf},'-29 days'))),
    aimlapi_window AS (SELECT
      json_group_array(json_array(date,amount,observedAt) ORDER BY date) AS readings,
      json_group_array(json_array(date,amount) ORDER BY date) AS amounts,
      json_group_array(json_array(date,json(later)) ORDER BY date) FILTER (WHERE later IS NOT NULL) AS later
      FROM aimlapi_day),
    aimlapi_thresholds AS (SELECT coalesce(t.minimum_absolute_increase,'${minimumAbsoluteIncrease}') AS absolute,
      coalesce(t.minimum_relative_increase_bps,${minimumRelativeIncreaseBps}) AS relative
      FROM (SELECT 1) LEFT JOIN cost_anomaly_thresholds t ON t.currency='USD'),
    aimlapi_snapshot AS (SELECT w.payer,w.generation,a.readings,t.absolute,t.relative,
      json_array(w.payer,w.generation,w.walletObservedAt,w.debitAt,w.collectedAt,t.absolute,t.relative,json(a.readings),json(a.later)) AS signature,
      json_array(w.payer,w.generation,json(a.amounts)) AS semantic
      FROM wallet w CROSS JOIN aimlapi_window a CROSS JOIN aimlapi_thresholds t)
    ${includeModels ? ', '+aimlapiModelWindowCtes(asOf) : ''}`;
}

function proofCtes(proof:string,asOf:string,includeModels=false) {
  return aimlapiOpeningSnapshotCtes('?1',`json_extract(${proof},'$.start')`,`json_extract(${proof},'$.end')`,asOf,conflictsThrough,includeModels);
}
function matches(proof:string,asOf:string) {
  return `(p.pending_day=date(${asOf},'-1 day') AND json_extract(${proof},'$.start')=date(p.pending_day,'-28 days')
    AND json_extract(${proof},'$.end')=date(p.pending_day,'+1 day') AND EXISTS (SELECT 1 FROM aimlapi_snapshot s
      WHERE s.payer=p.pending_billing_account_key AND s.generation=p.pending_generation
        AND s.signature=json_extract(${proof},'$.signature') AND s.semantic=json_extract(${proof},'$.semantic')))`;
}
export const aimlapiAnomalyProofCtes=proofCtes('?14','?7');
export const aimlapiAnomalyProof=matches('?14','?7');
export const aimlapiModelAnomalyProofCtes=proofCtes('?14','?7',true);
export const aimlapiModelAnomalyProof=`${aimlapiAnomalyProof} AND EXISTS (
  SELECT 1 FROM aimlapi_model_window w WHERE w.modelSignature=json_extract(?14,'$.modelSignature'))
  AND EXISTS (SELECT 1 FROM cost_anomaly_notification_settings s WHERE s.id=1
    AND s.aimlapi_connection_id=p.connection_id AND s.aimlapi_model_connection_id=p.connection_id)`;

type Snapshot={payer:string;readings:string;signature:string;semantic:string;absolute:string;relative:number;modelSignature?:string};

function assess(snapshot:Snapshot,start:string,end:string,date:string,asOf:string) {
  const rows:[string,string|null,string|null][]=JSON.parse(snapshot.readings);
  const candidate=rows.at(-1);
  const assessment=evaluateDailyCostAnomaly({date,currency:'USD',samples:rows.map(([date,amount])=>({date,amount})),
    minimumAbsoluteIncrease:snapshot.absolute,minimumRelativeIncreaseBps:snapshot.relative});
  const series:Omit<AimlapiCostAnomalySeries,'modelAnomalies'>|null=candidate?.[1]!=null
    ? {receiptState:'comparable',observedAt:candidate[2],assessment} : null;
  return {proof:JSON.stringify({start,end,asOf,signature:snapshot.signature,semantic:snapshot.semantic,modelSignature:snapshot.modelSignature}),series,
    billingAccountKey:snapshot.payer,previousComparableAmount:rows.at(-2)?.[1]??null};
}

const exactPending=`(p.connection_id,p.pending_day,p.pending_generation,p.pending_token,p.pending_at,
  p.pending_billing_account_key,p.pending_source_record_key,p.pending_reported_cost)=(?1,?2,?3,?4,?5,?6,?7,?8)`;
const pendingArgs=(p:CostAnomalyPending)=>[p.connectionId,p.date,p.generation,p.token,p.observedThrough,p.billingAccountKey,p.sourceRecordKey,p.reportedCost??null] as const;

export interface AimlapiCostIncidentEvidence {
  account:DailyCostAnomaly|null;
  proof:string;
  previousComparableAmount:string|null;
  thresholds:DailyCostAnomalyThresholds;
  models?:readonly AimlapiMonitoringDay[];
}

export async function loadAimlapiCostIncidentAssessment(db:D1Database,pending:CostAnomalyPending,now:Date):
Promise<AimlapiCostIncidentEvidence|null> {
  if (pending.provider!=='aimlapi' || pending.metricId!==aimlapiWalletCharge || pending.currency!=='USD' ||
    pending.date!==aimlapiCostAnomalyDate(undefined,now) || pending.observedThrough>now.toISOString()) return null;
  const start=shiftForecastDate(pending.date,-28),end=shiftForecastDate(pending.date,1);
  const includeModels=await db.prepare(`SELECT 1 FROM cost_anomaly_notification_settings s WHERE s.id=1
    AND s.aimlapi_connection_id=?1 AND s.aimlapi_model_connection_id=?1
    AND NOT EXISTS (SELECT 1 FROM aimlapi_model_anomaly_assessed_days d WHERE d.billing_account_key=?2 AND d.last_assessed_day>=?3)`)
    .bind(pending.connectionId,pending.billingAccountKey,pending.date).first()!==null;
  const row=await db.prepare(`WITH RECURSIVE ${aimlapiOpeningSnapshotCtes('?1','?9','?10','?11',conflictsThrough,includeModels)}
    SELECT s.*${includeModels ? ',w.modelSignature' : ''} FROM aimlapi_snapshot s
    ${includeModels ? 'CROSS JOIN aimlapi_model_window w' : ''}
    CROSS JOIN cost_anomaly_progress p JOIN connections c ON c.id=p.connection_id
    WHERE ${exactPending} AND ${aimlapiAnomalyEligible} AND s.payer=p.pending_billing_account_key AND s.generation=p.pending_generation`)
    .bind(...pendingArgs(pending),start,end,now.toISOString()).first<Snapshot>();
  if (!row) return null;
  const {series,proof,previousComparableAmount}=assess(row,start,end,pending.date,now.toISOString());
  const anchored=series?.observedAt===pending.observedThrough && series.assessment.observed===pending.reportedCost;
  const account=anchored && series.assessment.kind!=='unavailable' ? series.assessment : null;
  const models=anchored && row.modelSignature ? decodeAimlapiModelWindow(row.modelSignature,now.toISOString()) : null;
  const modelCandidate=models?.at(-1);
  const modelCount=modelCandidate?.resources?.length;
  return {account,proof,previousComparableAmount:account ? previousComparableAmount : null,
    thresholds:{minimumAbsoluteIncrease:row.absolute,minimumRelativeIncreaseBps:row.relative},
    ...(models && modelCandidate?.date===pending.date && modelCount!==undefined && modelCount<=maxAimlapiModelAnomalyCandidates && {models})};
}

export async function loadAimlapiOpeningEvidence(db:D1Database,connectionId:string,date:string,now:Date) {
  if (!aimlapiCostAnomalyDate(date,now)) return null;
  const start=shiftForecastDate(date,-28),end=shiftForecastDate(date,1);
  const row=await db.prepare(`WITH RECURSIVE ${aimlapiOpeningSnapshotCtes('?1','?2','?3','?4',conflictsThrough)}
    SELECT * FROM aimlapi_snapshot`).bind(connectionId,start,end,now.toISOString()).first<Snapshot>();
  if (!row) return null;
  const {series,proof,billingAccountKey}=assess(row,start,end,date,now.toISOString());
  return {series,proof,billingAccountKey};
}

export async function discardAimlapiCostAnomalyPending(db:D1Database,pending:CostAnomalyPending,proof:string) {
  if (pending.provider!=='aimlapi' || pending.metricId!==aimlapiWalletCharge || pending.currency!=='USD') return;
  // Use the original assessment cutoff. Receipt or threshold revisions still invalidate the signature.
  const asOf="json_extract(?9,'$.asOf')";
  await db.prepare(`WITH RECURSIVE ${proofCtes('?9',asOf)}
    UPDATE cost_anomaly_progress AS p SET pending_day=NULL,pending_generation=NULL,pending_token=NULL,pending_at=NULL,
      pending_billing_account_key=NULL,pending_source_record_key=NULL,pending_source_revision=NULL,pending_reported_cost=NULL
    FROM connections c WHERE ${exactPending} AND ${aimlapiAnomalyEligible} AND ${matches('?9',asOf)}`)
    .bind(...pendingArgs(pending),proof).run();
}
