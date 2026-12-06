import type { DailyCostAnomalyThresholds } from '../../../../../packages/pricing/src/anomalies.ts';
import { activeProductSnapshot, planProductIncidents } from './product-incident-plan.ts';
import { moonshotDailyCharge } from '../../../../../packages/providers/src/cost-mapping.ts';
import type { CostAnomalyPending } from './cost-anomaly-incidents.ts';
import { moonshotOrganizationConnection } from './cost-anomaly-notification-settings.ts';
import { type loadMoonshotProductIncidentEvidence, moonshotProductIncidentProofCtes, moonshotProductIncidentProofCurrent } from './moonshot-product-incident-evidence.ts';

export type MoonshotScheduledProducts = NonNullable<Awaited<ReturnType<typeof loadMoonshotProductIncidentEvidence>>>;
type GuardBinding = readonly (string|number|null)[];

// Both the bounded evidence read and the first statement of the write batch use the selected, current organization.
export const moonshotProductPendingEligible = `EXISTS (
  SELECT 1 FROM cost_anomaly_notification_settings settings JOIN moonshot_forecast_payers payer ON payer.connection_id=c.id
  WHERE settings.id=1 AND settings.moonshot_product_connection_id=c.id
    AND payer.billing_account_key=p.pending_billing_account_key AND payer.currency=p.currency AND ${moonshotOrganizationConnection})`;

export async function moonshotProductIncidentWrites(db:D1Database,pending:CostAnomalyPending,evidence:MoonshotScheduledProducts|null,productProof:string|null,
  thresholds:DailyCostAnomalyThresholds,guardedPending:string,binding:GuardBinding,expectedAccount:{incidentId:string|null;healthyDays:number|null}) {
  const {connectionId,billingAccountKey,currency,date,generation,observedThrough}=pending;
  if (!billingAccountKey) return null;
  const active=evidence ? await db.prepare(activeProductSnapshot('moonshot','?1','?2')).bind(billingAccountKey,currency).first<{snapshot:string}>() : null;
  const plan=evidence && active ? planProductIncidents(evidence,pending,thresholds,JSON.parse(active.snapshot)) : null;

  const token=crypto.randomUUID();
  const ctes=moonshotProductIncidentProofCtes('?1','?9','?3','?4','?15');
  const current=moonshotProductIncidentProofCurrent('?15');
  const claim=db.prepare(`${guardedPending}, ${ctes}
    UPDATE cost_anomaly_progress SET pending_token=?17
    WHERE connection_id=?1 AND metric_id=?2 AND currency=?3 AND ?4=date('now','-23 hours') AND EXISTS (SELECT 1 FROM pending)
      AND (?16 IS NULL OR (${activeProductSnapshot('moonshot','?9','?3')})=?16)
      AND (SELECT json_array(id,healthy_days) FROM cost_anomaly_incidents
        WHERE billing_account_key=?9 AND currency=?3 AND metric_id=?2 AND resolved_at IS NULL) IS ?18
      AND ${current}`).bind(...binding,productProof,active?.snapshot ?? null,token,
        expectedAccount.incidentId===null ? null : JSON.stringify([expectedAccount.incidentId,expectedAccount.healthyDays]));
  const writes:D1PreparedStatement[]=[];
  const claimed=`EXISTS (SELECT 1 FROM cost_anomaly_progress WHERE connection_id=?1 AND metric_id='${moonshotDailyCharge}'
    AND currency=?2 AND pending_day=?3 AND pending_token=?4)`;
  const identity=[connectionId,currency,date,token] as const;
  if (plan?.changes.length) writes.push(db.prepare(`
    UPDATE cost_anomaly_incidents AS i SET healthy_days=entry.value ->> '$.healthy',
      moonshot_product_last_day=?3,moonshot_product_last_receipt_at=?5,moonshot_product_last_connection_id=?1,moonshot_product_generation=?6,
      last_anomaly_day=CASE WHEN entry.value ->> '$.anomalous' THEN ?3 ELSE last_anomaly_day END,
      resolved_day=CASE WHEN (entry.value ->> '$.healthy')=2 THEN ?3 END,
      resolved_at=CASE WHEN (entry.value ->> '$.healthy')=2 THEN ?7 END
    FROM json_each(?8) entry WHERE i.id=(entry.value ->> '$.id') AND ${claimed}`)
    .bind(...identity,observedThrough,generation,binding[6]!,JSON.stringify(plan.changes)));
  if (plan?.openings.length) {
    writes.push(db.prepare(`
      INSERT INTO cost_anomaly_incidents(id,connection_id,metric_id,currency,opened_day,opened_at,opening_assessment,
        recovery_threshold,last_anomaly_day,billing_account_key,moonshot_product_id,moonshot_product_label,
        moonshot_product_last_day,moonshot_product_last_receipt_at,moonshot_product_last_connection_id,moonshot_product_generation)
      SELECT e.value ->> '$.id',?1,'${moonshotDailyCharge}/'||?8||'/'||(e.value ->> '$.product'),?2,?3,?7,
        e.value -> '$.assessment',e.value ->> '$.assessment.expected',?3,?8,e.value ->> '$.product',e.value ->> '$.label',?3,?5,?1,?6
      FROM json_each(?9) e WHERE ${claimed}`).bind(...identity,observedThrough,generation,binding[6]!,billingAccountKey,JSON.stringify(plan.openings)));
    writes.push(db.prepare(`INSERT INTO notification_outbox(channel,anomaly_incident_id,locale,time_zone,due_at)
      SELECT n.kind,i.id,a.locale,a.time_zone,unixepoch(i.opened_at)*1000
      FROM cost_anomaly_incidents i JOIN cost_anomaly_notification_settings s
        ON s.id=1 AND s.moonshot_connection_id=i.connection_id AND s.moonshot_product_connection_id=i.connection_id
      CROSS JOIN notification_channels n CROSS JOIN admin a WHERE i.id=?1 AND s.enabled=1 AND n.enabled=1 AND a.id=1
        AND NOT EXISTS (SELECT 1 FROM cost_anomaly_incidents account WHERE account.billing_account_key=i.billing_account_key
          AND account.currency=i.currency AND account.metric_id='${moonshotDailyCharge}' AND account.opened_day=i.opened_day
          AND account.resolved_at IS NULL)`).bind(plan.openings[0]!.id));
  }
  return {claims:[claim],token,writes};
}
