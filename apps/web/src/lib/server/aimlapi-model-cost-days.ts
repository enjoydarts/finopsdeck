import { combineDecimals, type CollectionPage, type CostRecord } from '../../../../../packages/plugin-sdk/src/index.ts';
import { accountKey, aimlapiWalletCharge } from '../../../../../packages/providers/src/cost-mapping.ts';
import { aimlapiWalletDebitSource, aimlapiWalletTransactionsSourceRef } from './aimlapi-wallet-receipts.ts';

type Job = {connectionId:string; generation:number; leaseToken:string; observedAt:string; historyDate?:string};
const day = 86_400_000;
const dollars = /^(?:0|[1-9]\d*)(?:\.\d*[1-9])?$/;
const modelChargeMetric = 'aimlapi.daily_model_charge_amount';
const modelName = /^[A-Za-z0-9][A-Za-z0-9_.:@+-]*(?:\/[A-Za-z0-9][A-Za-z0-9_.:@+-]*)*$/;

function instant(value:unknown):value is string {
  if (typeof value!=='string' || value.length!==24) return false;
  const ms=Date.parse(value);
  return Number.isFinite(ms) && new Date(ms).toISOString()===value;
}

function canonicalModel(resource:string):boolean {
  if (!resource.startsWith('model/') || resource.length>606) return false;
  const encoded=resource.slice(6);
  try {
    const model=decodeURIComponent(encoded);
    return model.length<=200 && modelName.exec(model)?.[0]===model && !/^(?:sk[-_]|bearer|api[-_]?key)/i.test(model) &&
      encodeURIComponent(model)===encoded;
  } catch { return false; }
}

function modelCharges(page:CollectionPage,amount:string,date:string,start:string,end:string,observedAt:string) {
  const charges=page.observations.filter(p=>p.metricId===modelChargeMetric);
  if (charges.length>128) return null;
  const groups=new Map<string,string>();
  let sum='0';
  for (const p of charges) {
    if (!canonicalModel(p.resourceId) || groups.has(p.resourceId) || p.currency!=='USD' || p.kind!=='gauge' || p.unit!=='money' ||
      p.source!=='api' || p.quality!=='actual' || p.coverage!=='resource' || p.completeness!=='complete' ||
      p.periodStart!==start || p.periodEnd!==end || p.reportedDate!==date || p.observedAt!==observedAt ||
      p.value.length>228 || dollars.exec(p.value)?.[0]!==p.value) return null;
    groups.set(p.resourceId,p.value);
    sum=combineDecimals(sum,p.value,'add');
  }
  if (combineDecimals(amount,sum,'subtract').startsWith('-')) return null;
  const json=JSON.stringify(Array.from(groups).sort(([a],[b])=>a<b ? -1 : 1));
  return json.length<=16_384 ? json : null;
}

const lease = `c.id=?1 AND c.provider_id='aimlapi' AND c.generation=?2 AND c.lease_token=?3 AND c.status<>'paused'
  AND (?4 IS NULL OR EXISTS (SELECT 1 FROM connection_backfills h
    WHERE h.connection_id=c.id AND h.status='pending' AND h.next_date=?4))`;

export async function aimlapiModelCostDayWrites(db:D1Database,job:Job,page:CollectionPage,records:readonly CostRecord[]) {
  const receipt=page.aimlapiModelCostDay;
  if (!receipt || !instant(job.observedAt)) return [];
  const {billingAccountId,postingDate,observedAt,status}=receipt;
  const start=postingDate+'T00:00:00.000Z';
  if (typeof billingAccountId!=='string' || !/^[1-9]\d{0,19}$/.test(billingAccountId) || !instant(start) || !instant(observedAt) || observedAt>job.observedAt ||
      (page.aimlapiWalletEvidence && page.aimlapiWalletEvidence.billingAccountId!==billingAccountId)) return [];
  const end=new Date(Date.parse(start)+day).toISOString();
  if (observedAt<end || (job.historyDate!==undefined ? job.historyDate!==postingDate : Date.parse(observedAt.slice(0,10))-Date.parse(end)>day)) return [];
  const sources=page.sources?.filter(s=>s.id===aimlapiWalletDebitSource);
  if (sources?.length!==1) return [];
  const source=sources[0]!;
  const charges=page.observations.filter(p=>p.metricId===aimlapiWalletCharge);
  const mapped=records.filter(r=>r.metricId===aimlapiWalletCharge);
  const payer=await accountKey('aimlapi',billingAccountId), key=JSON.stringify([aimlapiWalletCharge,payer,postingDate]);
  let amount:string|null=null;
  if (status==='complete') {
    const [p]=charges,[r]=mapped;
    if (source.status!=='available' || source.error || charges.length!==1 || !p || p.costEvidence?.billingAccountId!==billingAccountId ||
      p.source!=='api' || p.quality!=='actual' || p.kind!=='cost' || p.unit!=='money' || p.currency!=='USD' || p.resourceId!=='account' ||
      p.coverage!=='account' || p.completeness!=='complete' || p.periodStart!==start || p.periodEnd!==end || p.reportedDate!==postingDate ||
      p.observedAt!==observedAt || p.value.length>228 || !dollars.test(p.value) || mapped.length!==1 || !r ||
      r.connectionId!==job.connectionId || r.sourceRecordKey!==key || r.billingAccountKey!==payer || r.reportedCost!==p.value ||
      r.observedAt!==observedAt || r.mappingVersion!=='aimlapi/2' || r.sourceType!=='provider_api' || r.sourceRef!==aimlapiWalletTransactionsSourceRef ||
      r.completeness!=='complete' || r.scope!=='account' || r.resourceId!==null || r.billingCurrency!=='USD' || r.grain!=='daily' ||
      r.chargePeriodStart!==start || r.chargePeriodEnd!==end || r.reportedDate!==postingDate || r.sourceRevision!==null ||
      r.focusInputVersion!==null || r.billingPeriodStart!==null || r.billingPeriodEnd!==null || r.billedCost!==null || r.effectiveCost!==null ||
      r.listCost!==null || r.contractedCost!==null || r.estimatedCost!==null || r.manualCost!==null) return [];
    amount=p.value;
  } else if (status!=='invalid' || source.status!=='unavailable' || source.error!=='invalid_response' || charges.length || mapped.length) return [];

  const args=[job.connectionId,job.generation,job.leaseToken,job.historyDate??null,job.observedAt] as const;
  const monthFloor="date(?5,'start of month','-1 month')";
  // Cost changes can compare both complete preceding UTC months.
  const dayFloor="date(?5,'start of month','-2 months')";
  const prune=(table:string,column:string,floor:string)=>db.prepare(`DELETE FROM ${table} WHERE connection_id=?1 AND ${column}<${floor}
    AND EXISTS (SELECT 1 FROM connections c WHERE ${lease})`).bind(...args);
  // A tied but different complete response cannot replace the cost record. Mark that day's proof unknown.
  const write=db.prepare(`INSERT INTO aimlapi_model_cost_days(connection_id,generation,billing_account_key,posting_date,observed_at,amount,model_charges)
    SELECT c.id,c.generation,?6,?7,?8,CASE WHEN m.reported_cost=?9 THEN ?9 END,CASE WHEN m.reported_cost=?9 THEN ?13 END
    FROM connections c LEFT JOIN cost_records m ON m.connection_id=c.id AND m.source_record_key=?10
    WHERE ${lease} AND ?7>=${dayFloor}
      AND ((?9 IS NULL AND (m.observed_at IS NULL OR m.observed_at<=?8)) OR
        (?9 IS NOT NULL AND m.observed_at=?8 AND m.metric_id='${aimlapiWalletCharge}' AND m.billing_account_key=?6
          AND m.mapping_version='aimlapi/2' AND m.source_type='provider_api' AND m.source_ref='${aimlapiWalletTransactionsSourceRef}'
          AND m.grain='daily' AND m.scope='account' AND m.completeness='complete' AND m.resource_id IS NULL AND m.billing_currency='USD'
          AND m.reported_date=?7 AND m.charge_period_start=?11 AND m.charge_period_end=?12 AND m.source_revision IS NULL
          AND m.billing_period_start IS NULL AND m.billing_period_end IS NULL AND m.focus_input_version IS NULL
          AND m.billed_cost IS NULL AND m.effective_cost IS NULL AND m.list_cost IS NULL AND m.contracted_cost IS NULL
          AND m.estimated_cost IS NULL AND m.manual_cost IS NULL AND m.reported_cost IS NOT NULL))
    ON CONFLICT(connection_id,billing_account_key,posting_date) DO UPDATE SET generation=excluded.generation,
      amount=CASE WHEN excluded.generation=aimlapi_model_cost_days.generation AND excluded.observed_at=aimlapi_model_cost_days.observed_at
        AND excluded.amount IS NOT aimlapi_model_cost_days.amount THEN NULL ELSE excluded.amount END,
      model_charges=CASE WHEN excluded.generation=aimlapi_model_cost_days.generation AND excluded.observed_at=aimlapi_model_cost_days.observed_at
        AND (excluded.amount IS NOT aimlapi_model_cost_days.amount OR excluded.model_charges IS NOT aimlapi_model_cost_days.model_charges)
        THEN NULL ELSE excluded.model_charges END,
      observed_at=excluded.observed_at
    WHERE excluded.generation>aimlapi_model_cost_days.generation OR
      (excluded.generation=aimlapi_model_cost_days.generation AND excluded.observed_at>=aimlapi_model_cost_days.observed_at)`)
    .bind(...args,payer,postingDate,observedAt,amount,key,start,end,
      amount===null ? null : modelCharges(page,amount,postingDate,start,end,observedAt));
  return [prune('aimlapi_model_cost_days','posting_date',dayFloor),prune('aimlapi_month_end_forecasts','forecast_date',monthFloor),write];
}
