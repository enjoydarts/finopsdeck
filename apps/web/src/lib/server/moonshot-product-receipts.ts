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

type ReceiptResult = {state:'ready';products:{id:string;label:string;amount:string}[][]} | {state:'unavailable'|'too_many'};
interface StoredDay {position:number; proof:string|null; limited:number}

export async function loadMoonshotProductReceipts(db:D1Database,connectionId:string,rows:readonly DailyCostReading[],
  observedThrough:string):Promise<ReceiptResult> {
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

  // Bound the indexed peer scan before validating even malformed candidate bills. Only verified local revisions
  // can supply products. Every eligible bill must agree on the organization charge. The newest equivalent
  // receipts must also agree on the products and their cash and voucher allocations.
  const {results} = await db.prepare(`WITH requested AS MATERIALIZED (
      SELECT CAST(key AS INTEGER) AS position,value->>0 AS source_key,value->>1 AS stamp,value->>2 AS day,
        value->>3 AS start,value->>4 AS end,value->>5 AS amount FROM json_each(?1)
    ), peers AS MATERIALIZED (
      SELECT q.position,m.rowid AS receipt FROM requested q CROSS JOIN cost_records m INDEXED BY moonshot_bill_peer_revision
      WHERE m.source_record_key=q.source_key AND m.observed_at BETWEEN q.stamp AND ?3 AND m.connection_id<>?2
        AND m.metric_id='${moonshotDailyCharge}' AND m.mapping_version IN ('moonshot/1','${moonshotEmptyDailyBillVersion}')
      LIMIT ${maxPeers+1}
    ), candidates AS MATERIALIZED (
      SELECT q.position,m.rowid AS receipt FROM requested q CROSS JOIN cost_records m
        ON m.connection_id=?2 AND m.source_record_key=q.source_key AND m.observed_at=q.stamp
      UNION ALL SELECT position,receipt FROM peers
    ), verified AS MATERIALIZED (
      SELECT i.position,m.connection_id,m.observed_at,m.reported_cost,p.proof
      FROM candidates i CROSS JOIN cost_records m ON m.rowid=i.receipt
      JOIN connections c ON c.id=m.connection_id AND c.provider_id='moonshot'
      JOIN requested q ON q.position=i.position
      LEFT JOIN moonshot_daily_product_receipts p ON p.connection_id=m.connection_id AND p.source_record_key=m.source_record_key
        AND p.observed_at=m.observed_at AND p.billing_account_key=m.billing_account_key AND p.currency=m.billing_currency
        AND p.reported_date=m.reported_date AND p.charge_period_start=m.charge_period_start AND p.charge_period_end=m.charge_period_end
        AND p.reported_cost=m.reported_cost
      WHERE (SELECT count(*) FROM peers)<=${maxPeers} AND m.billing_account_key=?4 AND m.billing_currency=?5
        AND m.reported_date=q.day AND m.charge_period_start=q.start AND m.charge_period_end=q.end AND ${verifiedMoonshotBill('m')}
    ), newest AS (SELECT position,max(observed_at) AS observed_at FROM verified GROUP BY position),
    matched AS MATERIALIZED (
      SELECT q.position,local.proof FROM requested q JOIN verified local ON local.position=q.position AND local.connection_id=?2
      WHERE local.reported_cost=q.amount AND local.proof IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM verified bill WHERE bill.position=q.position AND bill.reported_cost IS NOT q.amount)
        AND NOT EXISTS (SELECT 1 FROM newest JOIN verified other USING(position,observed_at)
          WHERE newest.position=q.position AND other.proof IS NOT local.proof)
    ), size AS (SELECT count(*)=?6 AS complete,
      sum(length(CAST(proof AS BLOB)))>${maxWindowBytes} OR
        sum(CASE WHEN json_valid(proof) THEN json_array_length(proof,'$.products') END)>${maxWindowProducts} AS limited FROM matched)
    SELECT position,proof,0 AS limited FROM size CROSS JOIN matched WHERE complete AND NOT limited
    UNION ALL SELECT -1,NULL,1 FROM size WHERE (complete AND limited) OR (SELECT count(*) FROM peers)>${maxPeers}
    ORDER BY position`)
    .bind(JSON.stringify(rows.map(r=>[r.sourceRecordKey,r.observedAt,r.date,r.chargeStart,r.chargeEnd,r.amount])),
      connectionId,observedThrough,payer,first.currency,rows.length).all<StoredDay>();
  if (results[0]?.limited) return {state:'too_many'};
  if (results.length!==rows.length) return unavailable;
  const products = [];
  for (const [i,day] of results.entries()) {
    const proof = day.position===i && day.proof!==null && readMoonshotProductProof(day.proof,rows[i]!.amount);
    if (!proof) return unavailable;
    products.push(proof.products.map(({id,label,amount})=>({id,label,amount})));
  }
  return {state:'ready',products};
}
