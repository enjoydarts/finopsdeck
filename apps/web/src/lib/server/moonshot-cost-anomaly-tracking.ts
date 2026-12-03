import type { CostRecord } from '../../../../../packages/plugin-sdk/src/index.ts';
import { moonshotDailyCharge } from '../../../../../packages/providers/src/cost-mapping.ts';
import { moonshotEmptyDailyBillVersion, uncontradictedMoonshotBill, verifiedMoonshotBill } from './moonshot-bill-coverage.ts';

const selected = `c.provider_id='moonshot' AND c.status<>'paused' AND c.id=(
  SELECT moonshot_connection_id FROM cost_anomaly_notification_settings WHERE id=1)`;

const unassessed = `NOT EXISTS (SELECT 1 FROM moonshot_cost_anomaly_assessed_days done
  WHERE done.billing_account_key=p.pending_billing_account_key AND done.currency=p.currency
    AND done.last_assessed_day>=p.pending_day)`;

export const moonshotAnomalyEligible = `p.metric_id='${moonshotDailyCharge}' AND p.currency IN ('USD','CNY')
  AND p.connection_id=c.id AND p.pending_generation=c.generation AND p.pending_token IS NOT NULL AND ${selected}
  AND p.pending_day=date(p.pending_at,'-23 hours') AND p.pending_billing_account_key IS NOT NULL
  AND p.pending_source_record_key=json_array(p.metric_id,p.pending_billing_account_key,p.pending_day)
  AND NOT EXISTS (SELECT 1 FROM moonshot_wallet_receipts w WHERE w.connection_id=p.connection_id
    AND w.generation=p.pending_generation AND w.observed_at>=p.pending_at
    AND (w.billing_account_key<>p.pending_billing_account_key OR w.currency<>p.currency))
  AND ${unassessed}`;

// Read the entire selected credential's 29-day Shanghai window, including contrary and empty
// days. A different organization or currency, even on a withdrawn day, invalidates the scope.
// The same query supplies the calculator's input and guards its write in the transaction.
export const moonshotAnomalySnapshot = `(
  WITH inputs AS MATERIALIZED (
    SELECT m.rowid AS receipt FROM cost_records m INDEXED BY moonshot_bill_observation
    WHERE m.connection_id=p.connection_id AND m.metric_id='${moonshotDailyCharge}'
      AND m.mapping_version IN ('moonshot/1','${moonshotEmptyDailyBillVersion}')
      AND m.reported_date BETWEEN date(p.pending_day,'-28 days') AND p.pending_day LIMIT 513
  ), bounded AS MATERIALIZED (
    SELECT receipt,count(*) OVER () AS total FROM inputs
  ), bills AS MATERIALIZED (
    SELECT m.reported_date AS day,m.observed_at AS observed,m.reported_cost AS amount,
      m.billing_account_key AS payer,m.billing_currency AS currency,
      CASE WHEN m.reported_cost IS NOT NULL THEN ${uncontradictedMoonshotBill('m',undefined,true)} END AS active
    FROM bounded i CROSS JOIN cost_records m ON m.rowid=i.receipt
    WHERE i.total<=512 AND ${verifiedMoonshotBill('m')}
  )
  SELECT CASE WHEN max(observed)<=p.pending_at
      AND min(payer=p.pending_billing_account_key AND currency=p.currency)=1
      AND max(day=p.pending_day AND observed=p.pending_at AND amount=p.pending_reported_cost AND active)=1
    THEN json_group_array(json_array(day,observed,amount,active) ORDER BY day) END
  FROM bills)`;

export const moonshotAnomalyProof = `p.pending_day=date(?7,'-23 hours') AND ?14=${moonshotAnomalySnapshot}`;

// Organization evidence can succeed even when the new payer's balance and bills are unavailable.
export function revokeMismatchedMoonshotPending(db:D1Database,job:{connectionId:string;generation:number;leaseToken:string},
  payer:string,currency:string,observedAt:string):D1PreparedStatement {
  return db.prepare(`UPDATE cost_anomaly_progress SET pending_day=NULL,pending_generation=NULL,pending_token=NULL,
      pending_at=NULL,pending_billing_account_key=NULL,pending_source_record_key=NULL,pending_reported_cost=NULL
    WHERE connection_id=?1 AND metric_id='${moonshotDailyCharge}' AND pending_generation=?2 AND pending_at<=?4
      AND (pending_billing_account_key<>?5 OR currency<>?6)
      AND EXISTS (SELECT 1 FROM connections c WHERE c.id=?1 AND c.generation=?2 AND c.lease_token=?3 AND ${selected})`)
    .bind(job.connectionId,job.generation,job.leaseToken,observedAt,payer,currency);
}

export function moonshotCostAnomalyPendingWrite(db:D1Database,job:{connectionId:string;generation:number;leaseToken:string},
  record:CostRecord):D1PreparedStatement {
  return db.prepare(`WITH candidate AS (
      SELECT m.connection_id,m.metric_id,m.billing_currency AS currency,m.reported_date AS pending_day,
        m.observed_at AS pending_at,m.billing_account_key AS pending_billing_account_key,
        m.source_record_key AS pending_source_record_key,m.reported_cost AS pending_reported_cost
      FROM cost_records m WHERE m.connection_id=?1 AND m.source_record_key=?4
        AND m.observed_at=?5 AND m.reported_cost=?6 AND m.billing_currency=?7 AND m.reported_date=date(?5,'-23 hours')
        AND ${verifiedMoonshotBill('m')} AND ${uncontradictedMoonshotBill('m',undefined,true)}
    )
    INSERT INTO cost_anomaly_progress(connection_id,metric_id,currency,pending_day,pending_generation,pending_token,
      pending_at,pending_billing_account_key,pending_source_record_key,pending_reported_cost)
    SELECT c.id,p.metric_id,p.currency,p.pending_day,c.generation,hex(randomblob(16)),p.pending_at,
      p.pending_billing_account_key,p.pending_source_record_key,p.pending_reported_cost
    FROM candidate p JOIN connections c ON c.id=p.connection_id
    WHERE c.generation=?2 AND c.lease_token=?3 AND ${selected} AND ${unassessed}
    ON CONFLICT(connection_id,metric_id,currency) DO UPDATE SET pending_day=excluded.pending_day,
      pending_generation=excluded.pending_generation,pending_token=excluded.pending_token,pending_at=excluded.pending_at,
      pending_billing_account_key=excluded.pending_billing_account_key,pending_source_record_key=excluded.pending_source_record_key,
      pending_reported_cost=excluded.pending_reported_cost
    WHERE (last_assessed_day IS NULL OR last_assessed_day<excluded.pending_day)
      AND (pending_day IS NULL OR pending_day<excluded.pending_day OR (pending_day=excluded.pending_day
        AND (pending_generation<>excluded.pending_generation OR pending_at<excluded.pending_at)))`)
    .bind(job.connectionId,job.generation,job.leaseToken,record.sourceRecordKey,record.observedAt,record.reportedCost,record.billingCurrency);
}
