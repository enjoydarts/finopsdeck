import { cloudflareReceiptLease } from './cloudflare-daily-billing.ts';

export const cloudflareAnomalyMetric = 'cloudflare.daily_billed_usage_cost';

const selectedCloudflare = `c.provider_id='cloudflare' AND c.status <> 'paused' AND c.id = (
  SELECT cloudflare_connection_id FROM cost_anomaly_notification_settings WHERE id=1)`;

const unassessed = `NOT EXISTS (SELECT 1 FROM cloudflare_cost_anomaly_assessed_days done
  WHERE done.billing_account_key=p.pending_billing_account_key AND done.currency=p.currency
    AND done.last_assessed_day>=p.pending_day)`;

// The receipt primary key admits one row per day. A later baseline correction or a second payer
// invalidates the pending assessment until the candidate itself is collected again.
const unchangedBaseline = `NOT EXISTS (SELECT 1 FROM (
  SELECT charge_date,observed_at,billing_account_key FROM cloudflare_daily_billing_receipts baseline
  WHERE baseline.connection_id=p.connection_id AND baseline.charge_date>=date(p.pending_day,'-28 days')
    AND baseline.charge_date<p.pending_day LIMIT 29
) prior WHERE prior.observed_at>p.pending_at OR prior.billing_account_key<>p.pending_billing_account_key
  OR prior.charge_date IS NOT date(prior.charge_date,'+0 days'))`;

const currencyOfLine = `CASE WHEN line.type='array' THEN line.value ->> '$[0]' END`;

export const cloudflareAnomalyEligible = `p.metric_id='${cloudflareAnomalyMetric}' AND p.connection_id=c.id
  AND p.pending_generation=c.generation AND p.pending_token IS NOT NULL AND ${selectedCloudflare}
  AND p.pending_day=date(p.pending_at,'-1 day')
  AND p.pending_source_record_key=json_array(p.pending_day,p.currency,p.pending_at)
  AND EXISTS (SELECT 1 FROM cloudflare_daily_billing_receipts r
    WHERE r.connection_id=p.connection_id AND r.charge_date=p.pending_day AND r.observed_at=p.pending_at
      AND r.billing_account_key=p.pending_billing_account_key AND EXISTS (
        SELECT 1 FROM json_each(r.charges) line WHERE ${currencyOfLine}=p.currency))
  AND ${unassessed} AND ${unchangedBaseline}`;

export function cloudflareCostAnomalyPendingWrites(db:D1Database, job:{
  connectionId:string;generation:number;leaseToken:string;historyDate:string;
}, receivedAt:string, automatic = false):D1PreparedStatement[] {
  const timestamp=Date.parse(receivedAt);
  if (!Number.isFinite(timestamp) || new Date(timestamp).toISOString() !== receivedAt ||
      new Date(timestamp-86_400_000).toISOString().slice(0,10) !== job.historyDate) return [];

  return [db.prepare(`WITH receipt AS MATERIALIZED (
      SELECT r.* FROM connections c JOIN cloudflare_daily_billing_receipts r ON r.connection_id=c.id AND r.charge_date=?4
      WHERE ${selectedCloudflare} AND c.id=?1 AND c.generation=?2 AND c.lease_token=?3
        AND ${cloudflareReceiptLease('?4',automatic)} AND r.observed_at=?5 AND length(r.billing_account_key)>0
    ), currencies AS MATERIALIZED (
      SELECT DISTINCT ${currencyOfLine} AS currency FROM receipt r CROSS JOIN json_each(r.charges) line LIMIT 17
    ), candidates AS (
      SELECT r.connection_id,r.charge_date AS pending_day,r.observed_at AS pending_at,
        r.billing_account_key AS pending_billing_account_key,code.currency
      FROM receipt r CROSS JOIN currencies code
      WHERE (SELECT count(*) FROM currencies)<=16
        AND NOT EXISTS (SELECT 1 FROM currencies WHERE currency IS NULL OR currency NOT GLOB '[A-Z][A-Z][A-Z]')
    )
    INSERT INTO cost_anomaly_progress(connection_id,metric_id,currency,pending_day,pending_generation,pending_token,
      pending_at,pending_source_record_key,pending_billing_account_key)
    SELECT p.connection_id,'${cloudflareAnomalyMetric}',p.currency,p.pending_day,?2,hex(randomblob(16)),p.pending_at,
      json_array(p.pending_day,p.currency,p.pending_at),p.pending_billing_account_key
    FROM candidates p WHERE ${unassessed} AND ${unchangedBaseline}
    ON CONFLICT(connection_id,metric_id,currency) DO UPDATE SET pending_day=excluded.pending_day,
      pending_generation=excluded.pending_generation,pending_token=excluded.pending_token,pending_at=excluded.pending_at,
      pending_source_record_key=excluded.pending_source_record_key,pending_billing_account_key=excluded.pending_billing_account_key
    WHERE (last_assessed_day IS NULL OR last_assessed_day<excluded.pending_day)
      AND (pending_day IS NULL OR pending_day<excluded.pending_day OR (pending_day=excluded.pending_day
        AND (pending_generation<>excluded.pending_generation OR pending_at<excluded.pending_at)))`)
    .bind(job.connectionId,job.generation,job.leaseToken,job.historyDate,receivedAt)];
}
