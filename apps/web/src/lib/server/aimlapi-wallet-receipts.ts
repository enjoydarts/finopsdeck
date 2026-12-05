import type { CollectionPage, CostRecord } from '../../../../../packages/plugin-sdk/src/index.ts';
import { accountKey, aimlapiWalletCharge } from '../../../../../packages/providers/src/cost-mapping.ts';

export const aimlapiWalletMetric='aimlapi.wallet_balance';
export const aimlapiWalletBalanceSource='aimlapi-wallet';
export const aimlapiWalletDebitSource='aimlapi-model-charges';
export const aimlapiWalletTransactionsSourceRef='https://docs.aimlapi.com/api-references/service-endpoints/account-balance#get-account-transactions';

type WalletJob={connectionId:string;generation:number;leaseToken:string;observedAt:string;historyDate?:string};
const day=86_400_000;
const dollars=/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/;
const lease=`c.id=?1 AND c.provider_id='aimlapi' AND c.generation=?2 AND c.lease_token=?3 AND c.status<>'paused'`;

function canonicalInstant(value:string) {
  const time=Date.parse(value);
  return value.length===24 && Number.isFinite(time) && new Date(time).toISOString()===value;
}

function available(page:CollectionPage,id:string) {
  const sources=page.sources?.filter(source=>source.id===id);
  return sources?.length===1 && sources[0]?.status==='available' && !sources[0].error;
}

function dollarsText(value:string|null):value is string {
  return value!==null && value.length<=228 && dollars.test(value);
}

export async function aimlapiWalletForecastWrites(db:D1Database,job:WalletJob,page:CollectionPage,
  records:readonly CostRecord[]) {
  if (job.historyDate!==undefined || !canonicalInstant(job.observedAt) || !available(page,aimlapiWalletBalanceSource)) return [];
  const guardArgs=[job.connectionId,job.generation,job.leaseToken,job.observedAt] as const;
  const evidence=page.aimlapiWalletEvidence;
  if (!evidence) {
    // The fallback can update the same balance metric without confirming who owns the wallet.
    return [db.prepare(`DELETE FROM aimlapi_wallet_forecast_receipts WHERE connection_id=?1
      AND generation<=?2 AND collected_at<=?4 AND EXISTS (SELECT 1 FROM connections c WHERE ${lease})`).bind(...guardArgs)];
  }

  const {billingAccountId,observedAt,postingDate,debitObservedAt,autoTopUpEnabled}=evidence;
  if (!/^[1-9]\d{0,19}$/.test(billingAccountId) || !/^\d{4}-\d{2}-\d{2}$/.test(postingDate) ||
    !canonicalInstant(observedAt) || observedAt>job.observedAt) return [];
  const start=postingDate+'T00:00:00.000Z';
  if (!canonicalInstant(start)) return [];
  const end=new Date(Date.parse(start)+day).toISOString();
  if (end>observedAt || Date.parse(observedAt.slice(0,10))-Date.parse(end)>day) return [];
  const confirmed=page.observations.filter(point=>point.metricId===aimlapiWalletMetric);
  const [wallet]=confirmed;
  if (confirmed.length!==1 || !wallet || wallet.resourceId!=='account' || wallet.kind!=='balance' || wallet.unit!=='money' ||
    wallet.currency!=='USD' || wallet.source!=='api' || wallet.quality!=='actual' || wallet.coverage!=='account' ||
    wallet.completeness!=='complete' || wallet.observedAt!==observedAt || wallet.periodStart!==undefined ||
    wallet.periodEnd!==undefined || wallet.reportedDate!==undefined || !dollarsText(wallet.value)) return [];

  const payer=await accountKey('aimlapi',billingAccountId);
  const ledgerKey=JSON.stringify([aimlapiWalletCharge,payer,postingDate]);
  const validDebits=debitObservedAt && canonicalInstant(debitObservedAt) && debitObservedAt>=end && debitObservedAt<=job.observedAt &&
    available(page,aimlapiWalletDebitSource) ? records.filter(r=>r.connectionId===job.connectionId && r.metricId===aimlapiWalletCharge &&
      r.sourceRecordKey===ledgerKey && r.billingAccountKey===payer && r.billingCurrency==='USD' && r.scope==='account' &&
      r.grain==='daily' && r.resourceId===null && r.mappingVersion==='aimlapi/2' && r.sourceType==='provider_api' &&
      r.sourceRef===aimlapiWalletTransactionsSourceRef && r.reportedDate===postingDate && r.chargePeriodStart===start &&
      r.chargePeriodEnd===end && r.observedAt===debitObservedAt && r.completeness==='complete' && r.sourceRevision===null &&
      r.billedCost===null && dollarsText(r.reportedCost) && !r.reportedCost.startsWith('-')) : [];
  const confirmedDebit=validDebits.length===1 ? validDebits[0] : undefined;
  const confirmedTopUp=typeof autoTopUpEnabled==='boolean' && available(page,'aimlapi-billing-detail') &&
    page.observations.some(point=>point.metricId==='aimlapi.auto_topup_enabled' && point.resourceId==='account' &&
      point.kind==='gauge' && point.value===String(Number(autoTopUpEnabled))) ? Number(autoTopUpEnabled) : null;

  return [db.prepare(`INSERT INTO aimlapi_wallet_forecast_receipts(connection_id,generation,billing_account_key,observed_at,
      collected_at,posting_date,debit_observed_at,auto_top_up_enabled)
    SELECT c.id,c.generation,?5,?6,?4,?7,m.observed_at,?12
    FROM connections c JOIN metric_current w ON w.connection_id=c.id AND w.resource_id='account'
      AND w.metric_id='${aimlapiWalletMetric}' AND w.currency='USD' AND w.value=?8 AND w.observed_at=?6
      AND w.kind='balance' AND w.unit='money' AND w.source='api' AND w.quality='actual' AND w.coverage='account'
      AND w.completeness='complete' AND w.period_start IS NULL AND w.period_end IS NULL AND w.reported_date IS NULL
    LEFT JOIN cost_records m ON m.connection_id=c.id AND m.source_record_key=?9 AND m.observed_at=?10 AND m.reported_cost=?11
      AND m.metric_id='${aimlapiWalletCharge}' AND m.mapping_version='aimlapi/2' AND m.source_type='provider_api'
      AND m.source_ref='${aimlapiWalletTransactionsSourceRef}' AND m.scope='account' AND m.grain='daily'
      AND m.resource_id IS NULL AND m.billing_account_key=?5 AND m.billing_currency='USD' AND m.reported_date=?7
      AND m.charge_period_start=?13 AND m.charge_period_end=?14 AND m.source_revision IS NULL
      AND m.completeness='complete' AND m.billed_cost IS NULL
    WHERE ${lease}
    ON CONFLICT(connection_id) DO UPDATE SET generation=excluded.generation,billing_account_key=excluded.billing_account_key,
      observed_at=excluded.observed_at,collected_at=excluded.collected_at,posting_date=excluded.posting_date,
      debit_observed_at=excluded.debit_observed_at,auto_top_up_enabled=excluded.auto_top_up_enabled
    WHERE excluded.generation>aimlapi_wallet_forecast_receipts.generation OR
      (excluded.generation=aimlapi_wallet_forecast_receipts.generation AND excluded.collected_at>=aimlapi_wallet_forecast_receipts.collected_at)`)
    .bind(...guardArgs,payer,observedAt,postingDate,wallet.value,ledgerKey,confirmedDebit?.observedAt ?? null,
      confirmedDebit?.reportedCost ?? null,confirmedTopUp,start,end)];
}
