import { subtractDecimal } from '../../../../../packages/pricing/src/decimal.ts';
import type { CostAnomalyPending } from './cost-anomaly-incidents.ts';
import { openRouterActivityMetric } from './openrouter-activity-evidence.ts';
import type { OpenRouterScheduledGroups } from './openrouter-cost-anomalies.ts';

interface ActiveGroup {
  id:string;
  groupId:string;
  day:string;
  receiptAt:string;
  generation:number;
  recoveryThreshold:string;
  healthyDays:number;
}

function atOrBelow(amount:string|null,threshold:string) {
  if (amount === null || amount.startsWith('-')) return false;
  const difference = subtractDecimal(amount,threshold);
  return difference === '0' || difference.startsWith('-');
}

export async function openRouterGroupIncidentWrites(db:D1Database,pending:CostAnomalyPending,groups:OpenRouterScheduledGroups,
  guardedPending:string,binding:readonly (string|number|null)[]):Promise<D1PreparedStatement[]> {
  const {date,connectionId,generation} = pending;
  const candidates = (['provider','model'] as const).flatMap(kind=>{
    const rows = groups.assessments.filter(row=>row.kind===kind);
    return rows.length<=16 ? rows : [];
  });
  if (!candidates.length) return [];
  const {results} = await db.prepare(`SELECT id,openrouter_group_id AS groupId,openrouter_group_last_day AS day,
      openrouter_group_last_receipt_at AS receiptAt,openrouter_group_generation AS generation,
      recovery_threshold AS recoveryThreshold,healthy_days AS healthyDays
    FROM cost_anomaly_incidents INDEXED BY cost_anomaly_active_series
    WHERE connection_id=? AND currency='USD' AND resolved_at IS NULL
      AND metric_id NOT IN ('oci.daily_cost','cloudflare.daily_billed_usage_cost','moonshot.daily_billed_fee','github.daily_metered_cost')
      AND cloudflare_product_label IS NULL AND cloudflare_zone_id IS NULL
      AND metric_id IN (SELECT ? || '/' || value FROM json_each(?))`)
    .bind(connectionId,openRouterActivityMetric,JSON.stringify(candidates.map(row=>row.id))).all<ActiveGroup>();
  const active = new Map(results.map(incident=>[incident.groupId,incident]));
  const previousDay = new Date(Date.parse(date)-86_400_000).toISOString().slice(0,10);
  const changes:{id:string;healthyDays:number;anomalous:boolean}[] = [];
  const openings:{id:string;groupId:string;label:string;kind:string;expected:string;delta:string;assessment:string}[] = [];
  for (const {id:groupId,kind,label,amount,assessment,previousObservedAt,previousAmount} of candidates) {
    const anomalous = assessment!==null && assessment.kind!=='unavailable' && assessment.kind!=='normal';
    const incident = active.get(groupId);
    if (incident) {
      if (incident.day>=date) continue;
      const healthy = atOrBelow(amount,incident.recoveryThreshold);
      const consecutive = incident.day===previousDay && incident.generation===generation && previousObservedAt!==null
        && previousObservedAt>=incident.receiptAt && atOrBelow(previousAmount,incident.recoveryThreshold);
      changes.push({id:incident.id,healthyDays:healthy ? (consecutive ? incident.healthyDays : 0)+1 : 0,anomalous:anomalous && !healthy});
    } else if (anomalous && assessment.expected!==null && assessment.delta!==null && !atOrBelow(amount,assessment.expected)) {
      openings.push({id:crypto.randomUUID(),groupId,label,kind,expected:assessment.expected,delta:assessment.delta,
        assessment:JSON.stringify(assessment)});
    }
  }

  // Prove the exact saved split text for every account reading, including the candidate. A split-only revision
  // withholds group writes while the independent account proof still allows the date to be consumed.
  const guardedGroups = `${guardedPending}, group_scope AS MATERIALIZED (
    SELECT p.connection_id FROM pending p JOIN cost_anomaly_notification_settings s
      ON s.id=1 AND s.openrouter_connection_id=p.connection_id AND s.openrouter_group_connection_id=s.openrouter_connection_id
    WHERE (?15 ->> '$[#-1][0]')=?4 AND (?15 ->> '$[#-1][1]')=?8 AND (?15 ->> '$[#-1][2]')=?11
      AND NOT EXISTS (SELECT 1 FROM json_each(?15) proof LEFT JOIN openrouter_activity_receipts r
        ON r.connection_id=p.connection_id AND r.charge_date=(proof.value ->> 0)
        WHERE r.observed_at IS NOT (proof.value ->> 1) OR r.credit_amount IS NOT (proof.value ->> 2)
          OR r.breakdowns IS NOT (proof.value ->> 3))
  )`;
  const writes:D1PreparedStatement[] = [];
  if (changes.length) writes.push(db.prepare(`
    ${guardedGroups}
    UPDATE cost_anomaly_incidents AS i SET healthy_days=entry.value ->> '$.healthyDays',
      openrouter_group_last_day=?4,openrouter_group_last_receipt_at=?8,openrouter_group_generation=?5,
      last_anomaly_day=CASE WHEN entry.value ->> '$.anomalous' THEN ?4 ELSE i.last_anomaly_day END,
      resolved_day=CASE WHEN (entry.value ->> '$.healthyDays')=2 THEN ?4 END,
      resolved_at=CASE WHEN (entry.value ->> '$.healthyDays')=2 THEN ?7 END
    FROM group_scope p CROSS JOIN json_each(?16) entry WHERE i.id=(entry.value ->> '$.id')
      AND i.connection_id=p.connection_id AND i.resolved_at IS NULL AND i.openrouter_group_last_day<?4
  `).bind(...binding,groups.receiptProof,JSON.stringify(changes)));

  if (openings.length) {
    writes.push(db.prepare(`
      ${guardedGroups}
      INSERT INTO cost_anomaly_incidents(id,connection_id,metric_id,currency,opened_day,opened_at,opening_assessment,
        recovery_threshold,last_anomaly_day,openrouter_group_kind,openrouter_group_id,openrouter_group_label,
        openrouter_group_last_day,openrouter_group_last_receipt_at,openrouter_group_generation)
      SELECT entry.value ->> '$.id',p.connection_id,?2 || '/' || (entry.value ->> '$.groupId'),?3,?4,?7,
        entry.value ->> '$.assessment',entry.value ->> '$.expected',?4,entry.value ->> '$.kind',entry.value ->> '$.groupId',
        entry.value ->> '$.label',?4,?8,?5 FROM group_scope p CROSS JOIN json_each(?16) entry
    `).bind(...binding,groups.receiptProof,JSON.stringify(openings)));

    // All openings share one proof. A fresh UUID exists only if this batch inserted the representative.
    const [representative] = openings.sort((a,b)=>{
      const difference = subtractDecimal(b.delta,a.delta);
      return difference === '0' ? a.groupId.localeCompare(b.groupId) : difference.startsWith('-') ? -1 : 1;
    });
    writes.push(db.prepare(`INSERT INTO notification_outbox(channel,anomaly_incident_id,locale,time_zone,due_at)
      SELECT n.kind,i.id,a.locale,a.time_zone,unixepoch(i.opened_at)*1000
      FROM cost_anomaly_incidents i JOIN cost_anomaly_notification_settings s ON s.id=1 AND s.openrouter_connection_id=i.connection_id
      CROSS JOIN notification_channels n CROSS JOIN admin a
      WHERE i.id=? AND s.enabled=1 AND s.openrouter_group_connection_id=s.openrouter_connection_id AND n.enabled=1 AND a.id=1
        AND NOT EXISTS (SELECT 1 FROM cost_anomaly_incidents account WHERE account.connection_id=i.connection_id
          AND account.metric_id=? AND account.currency=i.currency AND account.opened_day=i.opened_day)`)
      .bind(representative!.id,openRouterActivityMetric));
  }
  return writes;
}
