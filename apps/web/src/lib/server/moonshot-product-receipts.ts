import type { CostRecord } from '../../../../../packages/plugin-sdk/src/cost.ts';
import { moonshotDailyCharge } from '../../../../../packages/providers/src/cost-mapping.ts';
import type { CollectionJob } from './collector.ts';
import type { DailyCostReading } from './daily-cost-evidence.ts';
import { moonshotEmptyDailyBillVersion, verifiedMoonshotBill } from './moonshot-bill-coverage.ts';
import { readMoonshotProductProof, type MoonshotProductProof } from './moonshot-product-proof.ts';

const maxDays = 64;
const maxPeers = 256;
const maxWindowBytes = 512 * 1024;
const maxWindowProducts = 2500;

export function moonshotProductReceiptWrite(db:D1Database,job:CollectionJob,record:CostRecord,proof:MoonshotProductProof|null) {
  const history = job.historyDate ? `AND EXISTS (SELECT 1 FROM connection_backfills h
    WHERE h.connection_id=c.id AND h.status='pending' AND h.next_date=?13)` : '';
  // changes() refers to the immediately preceding, single-row cost_records write in this batch.
  // A tied replay may invalidate existing detail. Only a winning bill may introduce detail.
  return db.prepare(`WITH bill AS MATERIALIZED (
      SELECT m.* FROM cost_records m WHERE m.connection_id=?1 AND m.source_record_key=?4 AND m.observed_at=?5
        AND ${verifiedMoonshotBill('m')}
    ) INSERT INTO moonshot_daily_product_receipts AS prior
      (connection_id,source_record_key,observed_at,billing_account_key,currency,reported_date,charge_period_start,charge_period_end,reported_cost,proof)
    SELECT c.id,m.source_record_key,m.observed_at,m.billing_account_key,m.billing_currency,m.reported_date,
      m.charge_period_start,m.charge_period_end,m.reported_cost,
      CASE WHEN m.reported_cost=?6 THEN ?7 END
    FROM connections c JOIN bill m ON m.connection_id=c.id
    WHERE c.id=?1 AND c.provider_id='moonshot' AND c.generation=?2 AND c.lease_token=?3 AND c.status<>'paused' ${history}
      AND m.reported_cost IS NOT NULL AND m.billing_account_key=?8 AND m.billing_currency=?9 AND m.reported_date=?10
      AND m.charge_period_start=?11 AND m.charge_period_end=?12
      AND ((changes()=1 AND ?7 IS NOT NULL) OR EXISTS (
        SELECT 1 FROM moonshot_daily_product_receipts p WHERE p.connection_id=c.id
          AND p.source_record_key=m.source_record_key AND p.observed_at=m.observed_at))
    ON CONFLICT(connection_id,source_record_key) DO UPDATE SET observed_at=excluded.observed_at,
      billing_account_key=excluded.billing_account_key,currency=excluded.currency,reported_date=excluded.reported_date,
      charge_period_start=excluded.charge_period_start,charge_period_end=excluded.charge_period_end,reported_cost=excluded.reported_cost,
      proof=CASE WHEN excluded.observed_at>prior.observed_at OR prior.proof=excluded.proof THEN excluded.proof END
    WHERE excluded.observed_at>=prior.observed_at`)
    .bind(job.connectionId,job.generation,job.leaseToken,record.sourceRecordKey,record.observedAt,record.reportedCost,
      proof && JSON.stringify(proof),record.billingAccountKey,record.billingCurrency,record.reportedDate,
      record.chargePeriodStart,record.chargePeriodEnd,...(job.historyDate ? [job.historyDate] : []));
}

type ProductAmount = Pick<MoonshotProductProof['products'][number],'id'|'label'|'amount'>;
type EvidenceDay = {date:string;observedAt:string;products:ProductAmount[]};
type EvidenceResult = {state:'ready';days:EvidenceDay[]} | {state:'unavailable'|'too_many'};
type ReceiptResult = {state:'ready';products:ProductAmount[][]} | {state:'unavailable'|'too_many'};
interface StoredDay {position:number; proof:string|null; limited:number}

export async function loadMoonshotProductReceipts(db:D1Database,connectionId:string,rows:readonly DailyCostReading[],
  observedThrough:string):Promise<ReceiptResult> {
  const evidence = await loadProductDays(db,connectionId,rows,observedThrough,'comparison');
  return evidence.state==='ready' ? {state:'ready',products:evidence.days.map(day=>day.products)} : evidence;
}

export function loadMoonshotProductEvidenceDays(db:D1Database,connectionId:string,rows:readonly DailyCostReading[],
  observedThrough:string):Promise<EvidenceResult> {
  return loadProductDays(db,connectionId,rows,observedThrough,'review');
}

async function loadProductDays(db:D1Database,connectionId:string,rows:readonly DailyCostReading[],
  observedThrough:string,mode:'comparison'|'review'):Promise<EvidenceResult> {
  const unavailable = {state:'unavailable'} as const;
  if (rows.length>maxDays) return {state:'too_many'};
  if (!rows.length || !Number.isFinite(Date.parse(observedThrough)) || new Date(observedThrough).toISOString()!==observedThrough ||
      new Set(rows.map(r=>r.date)).size!==rows.length) return unavailable;
  const first = rows[0]!;
  if (first.sourceRecordKey.length>128 || !['USD','CNY'].includes(first.currency)) return unavailable;
  let payer:unknown;
  try { payer = JSON.parse(first.sourceRecordKey)?.[1]; } catch { return unavailable; }
  if (typeof payer!=='string' || !/^[a-f0-9]{64}$/.test(payer) || !rows.every(r=>
    r.currency===first.currency && r.date.length===10 && r.amount.length<=20 && r.observedAt.length===24 && r.observedAt<=observedThrough &&
    r.chargeStart.length===24 && r.chargeEnd.length===24 && r.sourceRecordKey===JSON.stringify([moonshotDailyCharge,payer,r.date]))) return unavailable;

  const currentPayer = mode==='review' ? `AND ${moonshotProductPayerSql('?2','?3','?4','?5','sized.latest_local')}` : '';
  const {results} = await db.prepare(`WITH requested AS MATERIALIZED (
      SELECT CAST(key AS INTEGER) AS position,value->>0 AS source_key,value->>1 AS stamp,value->>2 AS day,
        value->>3 AS start,value->>4 AS end,value->>5 AS amount FROM json_each(?1)
    ), ${moonshotProductMatchesSql('?2','?3','?4','?5')}, sized AS (SELECT position,proof,latest_local,count(*) OVER () AS matched_days,
      sum(length(CAST(proof AS BLOB))) OVER ()>${maxWindowBytes} OR
      sum(CASE WHEN json_valid(proof) THEN json_array_length(proof,'$.products') END) OVER ()>${maxWindowProducts} AS limited
      FROM matched)
    SELECT position,CASE WHEN NOT limited THEN proof END AS proof,limited FROM sized WHERE matched_days>=?6 ${currentPayer}
    UNION ALL SELECT -1,NULL,1 WHERE (SELECT count(*) FROM peers)>${maxPeers}
    ORDER BY position`)
    .bind(JSON.stringify(rows.map(r=>[r.sourceRecordKey,r.observedAt,r.date,r.chargeStart,r.chargeEnd,r.amount])),
      connectionId,observedThrough,payer,first.currency,mode==='comparison' ? rows.length : 1).all<StoredDay>();
  if (results[0]?.limited) return {state:'too_many'};
  if (mode==='comparison' && results.length!==rows.length) return unavailable;
  const days:EvidenceDay[] = [];
  for (const day of results) {
    const row = rows[day.position];
    if (!row || mode==='comparison' && day.position!==days.length) return unavailable;
    const proof = day.proof!==null && readMoonshotProductProof(day.proof,row.amount);
    if (proof) {
      const products=proof.products.map(({id,label,amount})=>({id,label,amount}));
      days.push({date:row.date,observedAt:row.observedAt,products});
    } else if (mode==='comparison') return unavailable;
  }
  return days.length ? {state:'ready',days} : unavailable;
}

export function moonshotProductPayerSql(connection:string,through:string,payer:string,currency:string,latestLocal:string) {
  // A confirmed organization change can land between the account and product reads.
  // Without an issued identity, a legacy wallet only supersedes bills no newer than itself.
  return `NOT EXISTS (
    SELECT 1 FROM moonshot_forecast_payers p WHERE p.connection_id=${connection} AND p.observed_at<=${through}
      AND (p.billing_account_key<>${payer} OR p.currency<>${currency})
    UNION ALL
    SELECT 1 FROM moonshot_wallet_receipts w WHERE w.connection_id=${connection} AND w.observed_at<=${through}
      AND (w.billing_account_key<>${payer} OR w.currency<>${currency})
      AND NOT EXISTS (SELECT 1 FROM moonshot_forecast_payers p WHERE p.connection_id=${connection} AND p.observed_at<=${through})
      AND w.observed_at>=${latestLocal}
  )`;
}

// The caller supplies requested(position,source_key,stamp,day,start,end,amount).
export function moonshotProductMatchesSql(connection:string,through:string,payer:string,currency:string) {
  // Bound the indexed peer scan before validating even malformed candidate bills. Only verified local revisions
  // can supply products. Every eligible bill must agree on the organization charge. The newest equivalent
  // receipts must also agree on the products and their cash and voucher allocations.
  // Window functions identify both revisions in one pass through the native validator at D1's expression depth.
  return `peers AS MATERIALIZED (
      SELECT q.position,m.rowid AS receipt FROM requested q CROSS JOIN cost_records m INDEXED BY moonshot_bill_peer_revision
      WHERE m.source_record_key=q.source_key AND m.observed_at BETWEEN q.stamp AND ${through} AND m.connection_id<>${connection}
        AND m.metric_id='${moonshotDailyCharge}' AND m.mapping_version IN ('moonshot/1','${moonshotEmptyDailyBillVersion}')
      LIMIT ${maxPeers+1}
    ), candidates AS MATERIALIZED (
      SELECT q.position,m.rowid AS receipt FROM requested q CROSS JOIN cost_records m
        ON m.connection_id=${connection} AND m.source_record_key=q.source_key AND m.observed_at=q.stamp
      UNION ALL SELECT position,receipt FROM peers
    ), verified AS MATERIALIZED (
      SELECT i.position,m.observed_at,m.reported_cost,q.amount,p.proof,
        max(CASE WHEN m.connection_id=${connection} THEN p.proof END) OVER (PARTITION BY i.position) AS local_proof,
        max(m.observed_at) OVER (PARTITION BY i.position) AS newest,
        max(CASE WHEN m.connection_id=${connection} THEN m.observed_at END) OVER () AS latest_local
      FROM candidates i CROSS JOIN cost_records m ON m.rowid=i.receipt
      JOIN connections c ON c.id=m.connection_id AND c.provider_id='moonshot'
      JOIN requested q ON q.position=i.position
      LEFT JOIN moonshot_daily_product_receipts p ON p.connection_id=m.connection_id AND p.source_record_key=m.source_record_key
        AND p.observed_at=m.observed_at AND p.billing_account_key=m.billing_account_key AND p.currency=m.billing_currency
        AND p.reported_date=m.reported_date AND p.charge_period_start=m.charge_period_start AND p.charge_period_end=m.charge_period_end
        AND p.reported_cost=m.reported_cost
      WHERE (SELECT count(*) FROM peers)<=${maxPeers} AND m.billing_account_key=${payer} AND m.billing_currency=${currency}
        AND m.reported_date=q.day AND m.charge_period_start=q.start AND m.charge_period_end=q.end AND ${verifiedMoonshotBill('m')}
    ), matched AS MATERIALIZED (
      SELECT position,local_proof AS proof,latest_local FROM verified GROUP BY position,local_proof,latest_local
      HAVING local_proof IS NOT NULL AND min(reported_cost IS amount) AND min(observed_at<>newest OR verified.proof IS local_proof)
    )`;
}
