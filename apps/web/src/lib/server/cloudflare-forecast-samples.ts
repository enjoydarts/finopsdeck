import { previousUtcDay } from '../../../../../packages/plugin-sdk/src/time.ts';
import { cloudflareBudgetProofCurrent, type CloudflareBudgetReceipt } from './cloudflare-budget-evidence.ts';
import { loadCloudflareCostEvidence } from './cloudflare-cost-evidence.ts';
import { makeUtcForecastSample, utcForecastWrite } from './utc-forecast-samples.ts';

export function loadCloudflareForecastEvidence(db:D1Database,start:string,end:string,asOf:string,connectionId?:string) {
  return loadCloudflareCostEvidence(db,{start,end,observedThrough:asOf,connectionId,rejectConflictingPeers:true,
    requireAdjustmentProvenance:true,expectedBillingAnchor:start+'T00:00:00.000Z'});
}

export function cloudflareForecastOutcomes(evidence:Awaited<ReturnType<typeof loadCloudflareForecastEvidence>>,start:string) {
  const anchor = start+'T00:00:00.000Z';
  // A proven adjustment can settle a forecast, including a net positive bill with a credit.
  // Each outcome must belong to this billing month on its own date.
  return evidence.rows.filter(row=>row.billingPeriodStart===anchor &&
    row.receiptState!=='unverified' && row.amount.length<=228);
}

export async function captureCloudflareForecast(db:D1Database,job:{connectionId:string;generation:number},
  receipt:CloudflareBudgetReceipt|null,clock?:()=>string) {
  const asOf = clock?.() ?? new Date().toISOString();
  const date = asOf.slice(0,10);
  if (!receipt?.account || !receipt.charges || receipt.date!==previousUtcDay(asOf).periodStart.slice(0,10) ||
      receipt.observedAt>asOf || Number(date.slice(8))<=3) return;
  const start = date.slice(0,7)+'-01';
  const evidence = await loadCloudflareForecastEvidence(db,start,date,asOf,job.connectionId);
  if (evidence.state!=='ready' || evidence.billingAccountKey!==receipt.account) return;
  const training = cloudflareForecastOutcomes(evidence,start).filter(row=>row.receiptState==='comparable');
  const writes:D1PreparedStatement[] = [];
  for (const [currency,rows] of Map.groupBy(training,row=>row.currency)) {
    if (evidence.misalignedCurrencies.includes(currency)) continue;
    const last = rows.at(-1)!;
    if (last.date!==receipt.date || last.observedAt!==receipt.observedAt) continue;
    const sample = makeUtcForecastSample(new Date(asOf),'cloudflare_metered',receipt.account,currency,rows);
    if (!sample) continue;
    const proof = {account:receipt.account,closedBefore:date,days:rows.map(row=>[row.date,row.observedAt])};
    writes.push(utcForecastWrite(db,{...job,providerId:'cloudflare'},sample,asOf,clock,{
      current:cloudflareBudgetProofCurrent('?14','?1','?5')+`
        AND EXISTS (SELECT 1 FROM cloudflare_daily_billing_receipts winner WHERE winner.connection_id=?1
          AND winner.charge_date=?15 AND winner.observed_at=?16 AND winner.billing_account_key=?7 AND winner.charges=?17)`,
      args:[JSON.stringify(proof),receipt.date,receipt.observedAt,receipt.charges]
    }));
  }
  if (writes.length) await db.batch(writes);
}
