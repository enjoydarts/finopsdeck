import { subtractDecimal } from '../../../../../packages/pricing/src/decimal.ts';
import type { CloudflareScheduledZones } from './cloudflare-cost-anomalies.ts';
import { invalidCloudflareZoneReceiptDays } from './cloudflare-cost-evidence.ts';
import { cloudflareAnomalyMetric } from './cloudflare-cost-anomaly-tracking.ts';
import type { CostAnomalyPending } from './cost-anomaly-incidents.ts';

export const cloudflareZoneAnomalyMetric = 'cloudflare.daily_zone_billed_usage_cost';

interface ActiveZone {
  id:string;
  zoneId:string;
  day:string;
  context:string;
  recoveryThreshold:string;
  healthyDays:number;
}

export async function cloudflareZoneIncidentWrites(db:D1Database, pending:CostAnomalyPending, zones:CloudflareScheduledZones,
  {guardedPending,binding,continuingScope}: {
    guardedPending:string;binding:readonly (string|number|null)[];continuingScope:boolean;
  }): Promise<D1PreparedStatement[]> {
  const {billingAccountKey,currency,date,connectionId,generation} = pending;
  if (!billingAccountKey || !zones.assessments.length ||
    !zones.receiptDays.some(day=>day.date === date && day.observedAt === pending.observedThrough)) return [];

  const candidates = zones.assessments.filter(zone=>/^zone\/[a-f0-9]{32}$/.test(zone.id))
    .map(zone=>({...zone,zoneId:zone.id.slice(5)}));
  const {results} = await db.prepare(`SELECT id,cloudflare_zone_id AS zoneId,cloudflare_zone_last_day AS day,
    cloudflare_zone_context AS context,recovery_threshold AS recoveryThreshold,healthy_days AS healthyDays
    FROM cost_anomaly_incidents WHERE billing_account_key=? AND currency=? AND resolved_at IS NULL
      AND cloudflare_zone_id IN (SELECT value FROM json_each(?))`)
    .bind(billingAccountKey,currency,JSON.stringify(candidates.map(zone=>zone.zoneId))).all<ActiveZone>();
  const active = new Map(results.map(incident=>[incident.zoneId,incident]));
  const previous = new Date(Date.parse(date)-86_400_000).toISOString().slice(0,10);
  const changes: {id:string;context:string;healthyDays:number;anomalous:boolean;receiptDates:string[]}[] = [];
  const openings: {id:string;zoneId:string;label:string;context:string;expected:string;delta:string;assessment:string;receiptDates:string[]}[] = [];
  for (const {zoneId,label,billingPeriodStart,assessment,previousObservedAt,receiptDates} of candidates) {
    if (assessment.kind === 'unavailable' || assessment.expected === null || assessment.observed === null) continue;
    const anomalous = assessment.kind !== 'normal';
    const context = JSON.stringify([connectionId,generation,billingPeriodStart,pending.observedThrough]);
    const incident = active.get(zoneId);
    if (incident) {
      if (incident.day >= date) continue;
      const difference = subtractDecimal(assessment.observed,incident.recoveryThreshold);
      const healthy = difference === '0' || difference.startsWith('-');
      const consecutive = continuingScope && incident.day === previous && previousObservedAt !== null
        && incident.context === JSON.stringify([connectionId,generation,billingPeriodStart,previousObservedAt]);
      changes.push({id:incident.id,context,receiptDates,healthyDays:healthy ? (consecutive ? incident.healthyDays : 0)+1 : 0,
        anomalous:anomalous && !healthy});
    } else if (anomalous && assessment.delta !== null && assessment.delta !== '0' && !assessment.delta.startsWith('-')) {
      openings.push({id:crypto.randomUUID(),zoneId,label,context,receiptDates,expected:assessment.expected,
        delta:assessment.delta,assessment:JSON.stringify(assessment)});
    }
  }

  const receiptDays = JSON.stringify(zones.receiptDays);
  const guardedZones = `${guardedPending}, invalid_zone_days AS MATERIALIZED (${invalidCloudflareZoneReceiptDays('?16')}),
    verified_zones AS (
      SELECT p.connection_id,p.pending_billing_account_key,p.currency,entry.value FROM pending p CROSS JOIN json_each(?15) entry
      WHERE NOT EXISTS (SELECT 1 FROM json_each(entry.value,'$.receiptDates') required
        JOIN invalid_zone_days invalid ON invalid.date=required.value)
    )`;
  const writes:D1PreparedStatement[] = [];
  if (changes.length) writes.push(db.prepare(`
    ${guardedZones}, changes AS (
      SELECT value ->> '$.id' AS id,value ->> '$.context' AS context,value ->> '$.healthyDays' AS healthy_days,
        value ->> '$.anomalous' AS anomalous FROM verified_zones
    )
    UPDATE cost_anomaly_incidents AS incident SET healthy_days=change.healthy_days,
      cloudflare_zone_last_day=?4,cloudflare_zone_context=change.context,
      last_anomaly_day=CASE WHEN change.anomalous THEN ?4 ELSE incident.last_anomaly_day END,
      resolved_day=CASE WHEN change.healthy_days=2 THEN ?4 END,resolved_at=CASE WHEN change.healthy_days=2 THEN ?7 END
    FROM changes change WHERE incident.id=change.id AND incident.resolved_at IS NULL
      AND incident.cloudflare_zone_last_day<?4
  `).bind(...binding,JSON.stringify(changes),receiptDays));

  if (openings.length) {
    writes.push(db.prepare(`
      ${guardedZones}
      INSERT INTO cost_anomaly_incidents(id,connection_id,billing_account_key,metric_id,currency,opened_day,opened_at,
        opening_assessment,recovery_threshold,last_anomaly_day,cloudflare_zone_id,cloudflare_zone_label,cloudflare_zone_last_day,
        cloudflare_zone_context,cloudflare_zone_receipt_at)
      SELECT o.value ->> '$.id',o.connection_id,o.pending_billing_account_key,'${cloudflareZoneAnomalyMetric}/' || (o.value ->> '$.zoneId'),
        o.currency,?4,?7,o.value ->> '$.assessment',o.value ->> '$.expected',?4,o.value ->> '$.zoneId',o.value ->> '$.label',?4,
        o.value ->> '$.context',?8 FROM verified_zones o
    `).bind(...binding,JSON.stringify(openings),receiptDays));

    const rankedIds = openings.toSorted((a,b)=>{
      const difference = subtractDecimal(b.delta,a.delta);
      return difference === '0' ? a.zoneId.localeCompare(b.zoneId) : difference.startsWith('-') ? -1 : 1;
    }).map(zone=>zone.id);
    // Only a newly inserted UUID can anchor the notice. A withdrawn higher-ranked opening yields to the next eligible one.
    writes.push(db.prepare(`WITH representative AS MATERIALIZED (
        SELECT i.* FROM json_each(?) ranked JOIN cost_anomaly_incidents i ON i.id=ranked.value
        ORDER BY ranked.key LIMIT 1
      )
      INSERT INTO notification_outbox(channel,anomaly_incident_id,locale,time_zone,due_at)
      SELECT n.kind,i.id,a.locale,a.time_zone,unixepoch(i.opened_at)*1000
      FROM representative i JOIN cost_anomaly_notification_settings s ON s.id=1 AND s.cloudflare_connection_id=i.connection_id
      CROSS JOIN notification_channels n CROSS JOIN admin a
      WHERE i.resolved_at IS NULL AND s.enabled=1 AND n.enabled=1 AND a.id=1
        AND NOT EXISTS (SELECT 1 FROM cost_anomaly_incidents account WHERE account.billing_account_key=i.billing_account_key
          AND account.currency=i.currency AND account.metric_id='${cloudflareAnomalyMetric}'
          AND account.resolved_at IS NULL AND account.opened_day=i.opened_day)
        AND NOT EXISTS (SELECT 1 FROM cost_anomaly_incidents product WHERE product.billing_account_key=i.billing_account_key
          AND product.currency=i.currency AND product.cloudflare_product_label IS NOT NULL
          AND product.resolved_at IS NULL AND product.opened_day=i.opened_day)
      ON CONFLICT(anomaly_incident_id,channel) WHERE anomaly_incident_id IS NOT NULL DO NOTHING
    `).bind(JSON.stringify(rankedIds)));
  }
  return writes;
}
