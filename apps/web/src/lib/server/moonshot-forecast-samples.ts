import type { CollectionPage, CostRecord } from '../../../../../packages/plugin-sdk/src/index.ts';
import { moonshotDailyPeriod, moonshotOrgId } from '../../../../../packages/plugin-sdk/src/ai-account-reads.ts';
import { accountKey, moonshotDailyCharge } from '../../../../../packages/providers/src/cost-mapping.ts';
import { issuedForecastWindow, issuedForecastWrite, makeIssuedForecastSample } from './issued-forecast-samples.ts';
import { moonshotEmptyDailyBillVersion, uncontradictedMoonshotBill, verifiedMoonshotBill } from './moonshot-bill-coverage.ts';
import { loadMoonshotCostEvidence } from './moonshot-cost-evidence.ts';

// Check the complete selected training window again at insertion, including other
// payer/currency receipts and withdrawals. Other keys can veto a selected bill.
const trainingCtes = `inputs AS MATERIALIZED (
    SELECT m.rowid AS receipt FROM cost_records m INDEXED BY moonshot_bill_observation
    WHERE m.connection_id=?1 AND m.metric_id='${moonshotDailyCharge}'
      AND m.mapping_version IN ('moonshot/1','${moonshotEmptyDailyBillVersion}')
      AND m.reported_date>=?12 AND m.reported_date<?13 LIMIT 513
  ), receipts AS MATERIALIZED (
    SELECT m.reported_date AS date,m.source_record_key AS key,m.observed_at AS observed,m.reported_cost AS amount,
      m.billing_account_key AS payer,m.billing_currency AS currency,
      CASE WHEN m.reported_cost IS NOT NULL THEN ${uncontradictedMoonshotBill('m',undefined,true)} END AS active
    FROM inputs i CROSS JOIN cost_records m ON m.rowid=i.receipt
    WHERE (SELECT count(*) FROM inputs)<=512 AND ${verifiedMoonshotBill('m')}
  )`;

export async function captureMoonshotForecast(db:D1Database,
  job:{connectionId:string;generation:number;observedAt:string;historyDate?:string},
  page:CollectionPage,records:readonly CostRecord[],clock?:()=>string) {
  const identity = page.moonshotBillingEvidence;
  const record = records.length===1 ? records[0] : undefined;
  if (job.historyDate!==undefined || !identity || !record || record.mappingVersion!=='moonshot/1' ||
      record.metricId!==moonshotDailyCharge || record.connectionId!==job.connectionId ||
      record.reportedCost===null || record.observedAt!==job.observedAt) return;
  for (const id of ['moonshot-admin-organization','moonshot-admin-daily-bills']) {
    const sources=page.sources?.filter(source=>source.id===id);
    if (sources?.length!==1 || sources[0]?.status!=='available' || sources[0].error || sources[0].restriction) return;
  }
  const asOf=clock?.() ?? new Date().toISOString();
  const now=new Date(asOf);
  const window=issuedForecastWindow('moonshot',now);
  const native=moonshotDailyPeriod(asOf);
  const {billingAccountId,currency,reportedDate}=identity;
  const [region,org,...extra]=billingAccountId.split('/');
  if (!org || !moonshotOrgId.test(org) || extra.length ||
      !(region==='china' && currency==='CNY' || region==='global' && currency==='USD') ||
      asOf<window.opensAt || asOf>=window.closesAt || Number(window.date.slice(8))<=3 ||
      reportedDate!==native.reportedDate || record.reportedDate!==reportedDate || record.billingCurrency!==currency ||
      record.chargePeriodStart!==native.periodStart || record.chargePeriodEnd!==native.periodEnd ||
      record.observedAt<window.opensAt || record.observedAt>asOf) return;
  const payer=await accountKey('moonshot',billingAccountId);
  if (record.billingAccountKey!==payer) return;
  const saved=await db.prepare('SELECT 1 FROM issued_forecast_samples WHERE connection_id=? AND forecast_date=? AND currency=?')
    .bind(job.connectionId,window.date,currency).first();
  if (saved) return;

  const evidence=await loadMoonshotCostEvidence(db,{forecastIdentity:true,connectionId:job.connectionId,start:window.periodStart,end:window.date,observedThrough:asOf});
  const last=evidence.rows.at(-1);
  if (evidence.state!=='ready' || evidence.billingAccountKey!==payer || last?.date!==reportedDate ||
      last.amount!==record.reportedCost || last.sourceRecordKey!==record.sourceRecordKey || last.observedAt!==record.observedAt) return;
  const sample=makeIssuedForecastSample('moonshot',now,payer,currency,evidence.rows);
  if (!sample) return;
  const proof=JSON.stringify(evidence.rows.map(row=>[row.date,row.sourceRecordKey,row.observedAt,row.amount,payer,row.currency,1]));
  // A newer regular collection may have verified a different organization even if
  // its optional wallet and billing sources failed.
  const current=`c.last_collected_at=?15 AND ?14=(SELECT json_group_array(json_array(date,key,observed,amount,payer,currency,active) ORDER BY date) FROM receipts)
    AND NOT EXISTS (SELECT 1 FROM moonshot_forecast_payers p WHERE p.connection_id=?1
      AND (p.billing_account_key<>?16 OR p.currency<>?17))
    AND NOT EXISTS (SELECT 1 FROM moonshot_wallet_receipts w WHERE w.connection_id=?1
      AND NOT EXISTS (SELECT 1 FROM moonshot_forecast_payers p WHERE p.connection_id=?1)
      AND w.observed_at>=?15 AND (w.billing_account_key<>?16 OR w.currency<>?17))`;
  await db.batch([issuedForecastWrite(db,{...job,providerId:'moonshot'},sample,asOf,clock,
    {ctes:trainingCtes,current,args:[window.periodStart,window.date,proof,record.observedAt,payer,currency]})]);
}
