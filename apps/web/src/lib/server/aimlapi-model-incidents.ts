import { evaluateDailyCostAnomaly, type DailyCostAnomalyThresholds } from '../../../../../packages/pricing/src/anomalies.ts';
import { aimlapiWalletCharge } from '../../../../../packages/providers/src/cost-mapping.ts';
import type { CostAnomalyPending } from './cost-anomaly-incidents.ts';
import { shiftForecastDate } from './forecast-sample-model.ts';
import { maxAimlapiActiveModelIncidents, planAimlapiModelIncidents, type AimlapiActiveModelIncident } from './aimlapi-model-incident-state.ts';
import { aimlapiModelSemantic, aimlapiMonitoredModelAmount, type AimlapiMonitoringDay } from './aimlapi-model-monitoring-evidence.ts';

type GuardBinding = readonly (string|number|null)[];
type ActiveModel = AimlapiActiveModelIncident & {label:string};

function activeModels(payer:string,currency:string) {
  return `FROM cost_anomaly_incidents i INDEXED BY aimlapi_model_anomaly_active
    WHERE i.billing_account_key=${payer} AND i.currency=${currency} AND i.resolved_at IS NULL AND i.aimlapi_model_id IS NOT NULL`;
}

export const aimlapiModelIncidentClaim=`EXISTS (SELECT 1 FROM aimlapi_model_anomaly_assessed_days d
  WHERE d.billing_account_key=p.pending_billing_account_key AND d.last_assessed_day=?4
    AND d.last_assessed_token=json_extract(?14,'$.modelClaimToken'))`;

/** Claim the exact model snapshot before any account or model state is changed. */
export async function aimlapiModelIncidentWrites(db:D1Database,pending:CostAnomalyPending,days:readonly AimlapiMonitoringDay[],
  thresholds:DailyCostAnomalyThresholds|null,proofGuard:string,claimedGuard:string,binding:GuardBinding,expectedAccountId?:string|null) {
  const {date,connectionId,generation,billingAccountKey}=pending;
  const candidate=days.at(-1);
  if (!billingAccountKey || candidate?.date!==date || candidate.observedAt!==pending.observedThrough || !candidate.resources) return null;
  const {results:active}=await db.prepare(`SELECT i.id AS incidentId,i.aimlapi_model_id AS modelId,i.aimlapi_model_label AS label,
    i.aimlapi_model_last_day AS lastDay,i.aimlapi_model_last_connection_id AS lastConnectionId,i.aimlapi_model_generation AS generation,
    i.aimlapi_model_last_receipt_at AS lastReceiptAt,i.recovery_threshold AS recoveryThreshold,i.healthy_days AS healthyDays
    ${activeModels('?1','?2')}
    ORDER BY i.aimlapi_model_id LIMIT ${maxAimlapiActiveModelIncidents+1}`).bind(billingAccountKey,pending.currency).all<ActiveModel>();
  if (active.length>maxAimlapiActiveModelIncidents) return null;

  const labels=new Map(active.map(row=>[row.modelId,row.label]));
  for (const resource of candidate.resources) labels.set(resource.id,resource.label);
  // A verified empty model split can still supply the zero that closes an existing episode.
  const previous=days.find(row=>row.date===shiftForecastDate(date,-1));
  const readings=Array.from(labels,([modelId,label])=>{
    const amount=aimlapiMonitoredModelAmount(candidate,modelId);
    const previousAmount=aimlapiMonitoredModelAmount(previous,modelId);
    const samples=days.map(day=>({date:day.date,amount:aimlapiMonitoredModelAmount(day,modelId)}));
    const assessment=thresholds && amount!==null ? evaluateDailyCostAnomaly({date,currency:'USD',...thresholds,samples}) : null;
    return {modelId,label,amount,previousAmount,previousObservedAt:previousAmount!==null ? previous?.observedAt ?? null : null,
      assessment,semantic:aimlapiModelSemantic(billingAccountKey,generation,modelId,days)};
  });
  const {changes,openings}=planAimlapiModelIncidents({day:date,connectionId,generation},readings,active);
  const activeSignature=JSON.stringify(active.map(row=>[
    row.incidentId,row.modelId,row.lastDay,row.lastConnectionId,row.generation,row.lastReceiptAt,row.recoveryThreshold,row.healthyDays
  ]));
  // Account writes and model notices must share the same view of the active account incident.
  const accountUnchanged=expectedAccountId===undefined ? '' : `AND (SELECT i.id FROM cost_anomaly_incidents i
    INDEXED BY aimlapi_cost_anomaly_active_account WHERE i.billing_account_key=?9 AND i.currency=?3
      AND i.metric_id='${aimlapiWalletCharge}' AND i.resolved_at IS NULL) IS ?16`;
  const claim=db.prepare(`${proofGuard}
    INSERT INTO aimlapi_model_anomaly_assessed_days(billing_account_key,last_assessed_day,last_assessed_token)
    SELECT p.pending_billing_account_key,?4,json_extract(?14,'$.modelClaimToken') FROM pending p
    WHERE (SELECT json_group_array(json_array(i.id,i.aimlapi_model_id,i.aimlapi_model_last_day,i.aimlapi_model_last_connection_id,
      i.aimlapi_model_generation,i.aimlapi_model_last_receipt_at,i.recovery_threshold,i.healthy_days) ORDER BY i.aimlapi_model_id)
      ${activeModels('?9','?3')})=?15 ${accountUnchanged}
    ON CONFLICT(billing_account_key) DO UPDATE SET last_assessed_day=excluded.last_assessed_day,last_assessed_token=excluded.last_assessed_token
      WHERE last_assessed_day<excluded.last_assessed_day`)
    .bind(...binding,activeSignature,...(expectedAccountId===undefined ? [] : [expectedAccountId]));
  const writes:D1PreparedStatement[]=[];
  if (changes.length) writes.push(db.prepare(`${claimedGuard}
    UPDATE cost_anomaly_incidents AS i SET healthy_days=entry.value ->> '$.healthyDays',
      aimlapi_model_last_day=?4,aimlapi_model_last_receipt_at=?8,aimlapi_model_last_connection_id=p.connection_id,
      aimlapi_model_generation=?5,last_anomaly_day=CASE WHEN entry.value ->> '$.anomalous' THEN ?4 ELSE i.last_anomaly_day END,
      resolved_day=CASE WHEN (entry.value ->> '$.healthyDays')=2 THEN ?4 END,
      resolved_at=CASE WHEN (entry.value ->> '$.healthyDays')=2 THEN ?7 END
    FROM pending p CROSS JOIN json_each(?15) entry
    WHERE i.id=(entry.value ->> '$.incidentId') AND i.aimlapi_model_id=(entry.value ->> '$.modelId')
      AND i.billing_account_key=p.pending_billing_account_key AND i.currency=?3 AND i.resolved_at IS NULL AND i.aimlapi_model_last_day<?4`)
    .bind(...binding,JSON.stringify(changes)));

  if (openings.length) {
    const episodes=openings.map(row=>({...row,id:crypto.randomUUID(),assessment:JSON.stringify(row.assessment)}));
    writes.push(db.prepare(`${claimedGuard}
      INSERT INTO cost_anomaly_incidents(id,connection_id,metric_id,currency,opened_day,opened_at,opening_assessment,
        recovery_threshold,last_anomaly_day,billing_account_key,aimlapi_model_id,aimlapi_model_label,aimlapi_model_last_day,
        aimlapi_model_last_receipt_at,aimlapi_model_last_connection_id,aimlapi_model_generation,aimlapi_model_opening_evidence)
      SELECT entry.value ->> '$.id',p.connection_id,?2 || '/' || p.pending_billing_account_key || '/' || (entry.value ->> '$.modelId'),
        ?3,?4,?7,entry.value ->> '$.assessment',entry.value ->> '$.expected',?4,p.pending_billing_account_key,
        entry.value ->> '$.modelId',entry.value ->> '$.label',?4,?8,p.connection_id,?5,entry.value ->> '$.semantic'
      FROM pending p CROSS JOIN json_each(?15) entry`).bind(...binding,JSON.stringify(episodes)));
    writes.push(db.prepare(`INSERT INTO notification_outbox(channel,anomaly_incident_id,locale,time_zone,due_at)
      SELECT n.kind,i.id,a.locale,a.time_zone,unixepoch(i.opened_at)*1000
      FROM cost_anomaly_incidents i JOIN cost_anomaly_notification_settings s ON s.id=1
        AND s.aimlapi_connection_id=i.connection_id AND s.aimlapi_model_connection_id=i.connection_id
      CROSS JOIN notification_channels n CROSS JOIN admin a
      WHERE i.id=?1 AND s.enabled=1 AND n.enabled=1 AND a.id=1 AND NOT EXISTS (SELECT 1 FROM cost_anomaly_incidents account
        INDEXED BY aimlapi_cost_anomaly_active_account
        WHERE account.billing_account_key=i.billing_account_key AND account.metric_id='${aimlapiWalletCharge}'
          AND account.currency=i.currency AND account.opened_day=i.opened_day AND account.resolved_at IS NULL)`)
      .bind(episodes[0]!.id));
  }
  return {claim,writes};
}
