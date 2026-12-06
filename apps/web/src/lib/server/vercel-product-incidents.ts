import { pacificDay } from '../../../../../packages/plugin-sdk/src/time.ts';
import type { DailyCostAnomaly } from '../../../../../packages/pricing/src/anomalies.ts';
import type { CostAnomalyPending } from './cost-anomaly-incidents.ts';
import { activeProductSnapshot, planProductIncidents } from './product-incident-plan.ts';
import { vercelBilledMetric } from './vercel-billing-coverage.ts';
import { vercelProductIncidentProofCtes,
  type VercelScheduledProducts } from './vercel-product-incident-evidence.ts';

export const vercelProductPendingEligible = `EXISTS (SELECT 1 FROM cost_anomaly_notification_settings s
  WHERE s.id=1 AND s.vercel_product_connection_id=c.id AND s.vercel_connection_id=c.id)`;

export interface VercelProductScope {
  monitorProducts:boolean;
  productProof:string|null;
  products:VercelScheduledProducts|null;
}

interface AccountState {
  lastAssessedDay:string|null;
  lastAssessedGeneration:number|null;
  lastAssessedAccount:string|null;
  incidentId:string|null;
  healthyDays:number|null;
}

export async function vercelProductIncidentWrites(db:D1Database,pending:CostAnomalyPending,scope:VercelProductScope,
  account:DailyCostAnomaly,guardedPending:string,binding:readonly (string|number|null)[],state:AccountState) {
  const {connectionId,billingAccountKey,currency,date,generation,observedThrough}=pending;
  if (!billingAccountKey || !scope.productProof) return null;
  const active=await db.prepare(activeProductSnapshot('vercel','?1','?2'))
    .bind(billingAccountKey,currency).first<{snapshot:string}>();
  if (!active) return null;
  const {snapshot}=active;
  const plan=scope.products && planProductIncidents(scope.products,pending,account.thresholds,JSON.parse(snapshot));
  const token=crypto.randomUUID();
  const nextDate=new Date(Date.parse(date)+86_400_000).toISOString().slice(0,10);
  const expiresAt=pacificDay(nextDate).periodEnd;
  const expectedState=JSON.stringify([state.lastAssessedDay,state.lastAssessedGeneration,state.lastAssessedAccount,
    state.incidentId,state.healthyDays]);
  const clock="strftime('%Y-%m-%dT%H:%M:%fZ','now')";
  // The two guarded statements run back-to-back inside a D1 transaction. A matched no-op
  // sets changes() to one, leaving the original receipt retryable if the product check fails.
  const accountCheck=db.prepare(`${guardedPending}
    UPDATE cost_anomaly_progress SET pending_token=pending_token WHERE connection_id=?1 AND metric_id=?2 AND currency=?3
      AND EXISTS (SELECT 1 FROM pending p LEFT JOIN cost_anomaly_incidents i
        ON i.billing_account_key=p.pending_billing_account_key AND i.metric_id=p.metric_id AND i.currency=p.currency AND i.resolved_at IS NULL
        WHERE json_array(p.last_assessed_day,p.last_assessed_generation,p.last_assessed_billing_account_key,i.id,i.healthy_days)=?15)`)
    .bind(...binding,expectedState);
  const claim=db.prepare(`WITH ${vercelProductIncidentProofCtes('?1','?2','?3')}
    INSERT INTO cost_anomaly_progress(connection_id,metric_id,currency,pending_day,pending_generation,pending_token,pending_at)
    SELECT ?1,'${vercelBilledMetric}',?5,?9,?10,?4,?6 FROM vercel_incident_product_snapshot
    WHERE proof=?3 AND changes()=1 AND ${clock}>=?6 AND ${clock}<?7
      AND (${activeProductSnapshot('vercel','?2','?5')})=?8
    ON CONFLICT(connection_id,metric_id,currency) DO UPDATE SET pending_token=excluded.pending_token`)
    .bind(connectionId,billingAccountKey,scope.productProof,token,currency,observedThrough,expiresAt,snapshot,date,generation);
  const claimedRow=`connection_id=?1 AND metric_id='${vercelBilledMetric}' AND currency=?2 AND pending_day=?3 AND pending_token=?4`;
  const claimed=`EXISTS (SELECT 1 FROM cost_anomaly_progress WHERE ${claimedRow})`;
  const identity=[connectionId,currency,date,token] as const;
  const assessedAt=binding[6]!;
  const writes:D1PreparedStatement[]=[];
  if (plan?.changes.length) {
    writes.push(db.prepare(`UPDATE cost_anomaly_incidents AS i SET
      healthy_days=entry.value->>'healthy',vercel_product_last_day=?3,vercel_product_last_receipt_at=?5,
      vercel_product_last_connection_id=?1,vercel_product_generation=?6,
      last_anomaly_day=CASE WHEN entry.value->>'anomalous' THEN ?3 ELSE last_anomaly_day END,
      resolved_day=CASE WHEN (entry.value->>'healthy')=2 THEN ?3 END,
      resolved_at=CASE WHEN (entry.value->>'healthy')=2 THEN ?7 END
      FROM json_each(?8) entry WHERE i.id=entry.value->>'id' AND ${claimed}`)
      .bind(...identity,observedThrough,generation,assessedAt,JSON.stringify(plan.changes)));
  }
  if (plan?.openings.length) {
    writes.push(db.prepare(`INSERT INTO cost_anomaly_incidents(id,connection_id,metric_id,currency,opened_day,opened_at,opening_assessment,
        recovery_threshold,last_anomaly_day,billing_account_key,vercel_product_id,vercel_product_label,
        vercel_product_last_day,vercel_product_last_receipt_at,vercel_product_last_connection_id,vercel_product_generation)
      SELECT e.value->>'id',?1,'${vercelBilledMetric}/'||?8||'/'||(e.value->>'product'),?2,?3,?7,
        e.value->'assessment',e.value->>'$.assessment.expected',?3,?8,e.value->>'product',e.value->>'label',?3,?5,?1,?6
      FROM json_each(?9) e WHERE ${claimed}`)
      .bind(...identity,observedThrough,generation,assessedAt,billingAccountKey,JSON.stringify(plan.openings)));
    writes.push(db.prepare(`INSERT INTO notification_outbox(channel,anomaly_incident_id,locale,time_zone,due_at)
      SELECT n.kind,i.id,a.locale,a.time_zone,unixepoch(i.opened_at)*1000
      FROM cost_anomaly_incidents i JOIN cost_anomaly_notification_settings s
        ON s.id=1 AND s.vercel_connection_id=i.connection_id AND s.vercel_product_connection_id=i.connection_id
      CROSS JOIN notification_channels n CROSS JOIN admin a
      WHERE i.id=?1 AND s.enabled=1 AND n.enabled=1 AND a.id=1
        AND NOT EXISTS (SELECT 1 FROM cost_anomaly_incidents account WHERE account.billing_account_key=i.billing_account_key
          AND account.currency=i.currency AND account.metric_id='${vercelBilledMetric}' AND account.opened_day=i.opened_day)`)
      .bind(plan.openings[0]!.id));
  }
  // A product-only recovery consumes this payer/day across credentials without advancing account recovery.
  if (account.kind==='unavailable' && writes.length) {
    writes.push(db.prepare(`INSERT INTO vercel_cost_anomaly_assessed_days(billing_account_key,last_assessed_day)
      SELECT ?5,?3 WHERE ${claimed}
      ON CONFLICT(billing_account_key) DO UPDATE SET last_assessed_day=excluded.last_assessed_day
        WHERE last_assessed_day<excluded.last_assessed_day`).bind(...identity,billingAccountKey));
  }
  if (plan) {
    writes.push(db.prepare(`UPDATE cost_anomaly_progress SET vercel_product_assessed_day=pending_day,
      vercel_product_assessed_generation=pending_generation,vercel_product_billing_account_key=pending_billing_account_key
      WHERE ${claimedRow}`).bind(...identity));
  }
  return {claims:[accountCheck,claim],token,writes};
}
