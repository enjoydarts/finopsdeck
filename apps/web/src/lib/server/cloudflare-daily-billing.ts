import { previousUtcDay } from '../../../../../packages/plugin-sdk/src/time.ts';

const collectionHourUtc = 6;
const billingLeaseMilliseconds = 60_000;

interface CompletedSnapshot {
  connectionId: string;
  generation: number;
  observedAt: string;
}

export interface CloudflareDailyBillingRun {
  connectionId: string;
  generation: number;
  leaseToken: string;
  historyDate: string;
}

export function cloudflareDailyBillingDate(now: number): string | null {
  const time = new Date(now);
  if (!Number.isFinite(time.getTime()) || time.getUTCHours() < collectionHourUtc) return null;
  return previousUtcDay(time.toISOString()).periodStart.slice(0,10);
}

export function cloudflareReceiptLease(chargeDate: string, automatic: boolean) {
  if (!automatic) return `EXISTS (SELECT 1 FROM connection_backfills h WHERE h.connection_id=c.id
    AND h.status='pending' AND h.next_date=${chargeDate})`;
  return `EXISTS (SELECT 1 FROM cloudflare_daily_billing_run run
    WHERE run.id=1 AND run.connection_id=c.id AND run.generation=c.generation AND run.lease_token=c.lease_token
      AND run.state='running' AND run.charge_date=${chargeDate})`;
}

export async function claimCloudflareDailyBilling(db: D1Database, completed: CompletedSnapshot, now: number):
Promise<CloudflareDailyBillingRun | null> {
  const historyDate = cloudflareDailyBillingDate(now);
  if (historyDate === null) return null;
  const {connectionId,generation,observedAt} = completed;
  const leaseToken = crypto.randomUUID();
  const startedAt = new Date(now).toISOString();
  const [,lease] = await db.batch([
    db.prepare(`INSERT INTO cloudflare_daily_billing_run
      (id,connection_id,generation,lease_token,charge_date,started_at,finished_at,state)
      SELECT 1,c.id,c.generation,?1,?2,?3,NULL,'running'
      FROM connections c JOIN cost_anomaly_notification_settings s ON s.id=1 AND s.cloudflare_connection_id=c.id
      WHERE c.id=?4 AND c.generation=?5 AND c.last_collected_at=?6 AND c.provider_id='cloudflare'
        AND s.cloudflare_daily_billing_enabled=1 AND c.status<>'paused' AND c.lease_token IS NULL
        AND c.collection_cursor IS NULL AND c.retry_not_before<=?7
        AND NOT EXISTS (SELECT 1 FROM connection_backfills h WHERE h.connection_id=c.id AND h.status='pending')
        AND NOT EXISTS (SELECT 1 FROM cloudflare_daily_billing_receipts r WHERE r.connection_id=c.id AND r.charge_date=?2)
      ON CONFLICT (id) DO UPDATE SET connection_id=excluded.connection_id,generation=excluded.generation,
        lease_token=excluded.lease_token,charge_date=excluded.charge_date,started_at=excluded.started_at,
        finished_at=NULL,state='running'
      WHERE cloudflare_daily_billing_run.charge_date<excluded.charge_date`)
      .bind(leaseToken,historyDate,startedAt,connectionId,generation,observedAt,now),
    db.prepare(`UPDATE connections SET lease_token=?1,lease_until=?2
      WHERE id=?3 AND generation=?4 AND lease_token IS NULL AND EXISTS (
        SELECT 1 FROM cloudflare_daily_billing_run r WHERE r.id=1 AND r.connection_id=connections.id
          AND r.generation=connections.generation AND r.lease_token=?1 AND r.state='running')`)
      .bind(leaseToken,now+billingLeaseMilliseconds,connectionId,generation)
  ]);
  return lease?.meta.changes ? {connectionId,generation,leaseToken,historyDate} : null;
}

export function finishCloudflareDailyBilling(db: D1Database, run: CloudflareDailyBillingRun, finishedAt: string, failed: boolean) {
  const {connectionId,generation,leaseToken,historyDate} = run;
  return [
    db.prepare(`UPDATE cloudflare_daily_billing_run SET finished_at=?1,state=CASE WHEN ?2 THEN 'failed'
      ELSE COALESCE((SELECT CASE WHEN r.charges IS NULL THEN 'partial'
        WHEN json_array_length(r.charges)=0 THEN 'no_data'
        WHEN EXISTS (SELECT 1 FROM json_each(r.charges) line WHERE (line.value ->> '$[2]') IS NULL) THEN 'partial'
        ELSE 'recorded' END
        FROM cloudflare_daily_billing_receipts r WHERE r.connection_id=?3 AND r.charge_date=?6 AND r.observed_at=?1),'failed') END
      WHERE id=1 AND state='running' AND connection_id=?3 AND generation=?4 AND lease_token=?5 AND charge_date=?6`)
      .bind(finishedAt,Number(failed),connectionId,generation,leaseToken,historyDate),
    db.prepare('UPDATE connections SET lease_token=NULL,lease_until=NULL WHERE id=? AND generation=? AND lease_token=?')
      .bind(connectionId,generation,leaseToken)
  ];
}
