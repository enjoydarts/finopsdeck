import { subtractDecimal } from '../../../../../packages/pricing/src/decimal.ts';
import type { CloudflareProductAssessment } from './cloudflare-cost-anomalies.ts';
import type { CostAnomalyPending } from './cost-anomaly-incidents.ts';

interface ActiveProductIncident {
  id: string;
  metricId: string;
  day: string;
  context: string;
  recoveryThreshold: string;
  healthyDays: number;
}

export async function cloudflareProductIncidentWrites(db:D1Database,pending:CostAnomalyPending,
  products:CloudflareProductAssessment[],{guardedPending,binding,accountOpened,continuingScope}: {
    guardedPending:string;binding:readonly (string|number|null)[];accountOpened:boolean;continuingScope:boolean;
  }) {
  const {billingAccountKey,currency,date,connectionId,generation} = pending;
  if (!products.length || !billingAccountKey) return [];

  const {results} = await db.prepare(`SELECT id,metric_id AS metricId,cloudflare_product_last_day AS day,
    cloudflare_product_context AS context,recovery_threshold AS recoveryThreshold,healthy_days AS healthyDays
    FROM cost_anomaly_incidents WHERE billing_account_key=? AND currency=? AND resolved_at IS NULL
      AND cloudflare_product_label IS NOT NULL AND metric_id IN (SELECT value FROM json_each(?))`)
    .bind(billingAccountKey,currency,JSON.stringify(products.map(product=>product.id))).all<ActiveProductIncident>();
  const active = new Map(results.map(incident=>[incident.metricId,incident]));
  const previousDay = new Date(Date.parse(date)-86_400_000).toISOString().slice(0,10);
  const changes: {id:string;context:string;healthyDays:number;anomalous:boolean}[] = [];
  const openings: {id:string;metricId:string;label:string;context:string;expected:string;delta:string;assessment:string}[] = [];
  for (const {id:metricId,label,billingPeriodStart,assessment} of products) {
    if (assessment.kind === 'unavailable' || assessment.expected === null || assessment.observed === null) continue;
    const context = JSON.stringify([connectionId,generation,billingPeriodStart]);
    const incident = active.get(metricId);
    const anomalous = assessment.kind !== 'normal';
    if (incident) {
      if (incident.day >= date) continue;
      const difference = subtractDecimal(assessment.observed,incident.recoveryThreshold);
      const healthy = difference === '0' || difference.startsWith('-');
      const consecutive = continuingScope && incident.day === previousDay && incident.context === context;
      changes.push({id:incident.id,context,healthyDays:healthy ? (consecutive ? incident.healthyDays : 0)+1 : 0,
        anomalous:anomalous && !healthy});
    } else if (anomalous && assessment.delta !== null) {
      openings.push({id:crypto.randomUUID(),metricId,label,context,expected:assessment.expected,delta:assessment.delta,
        assessment:JSON.stringify(assessment)});
    }
  }

  const writes:D1PreparedStatement[] = [];
  if (changes.length) writes.push(db.prepare(`
    ${guardedPending}, changes AS (
      SELECT value ->> '$.id' AS id,value ->> '$.context' AS context,value ->> '$.healthyDays' AS healthy_days,
        value ->> '$.anomalous' AS anomalous FROM json_each(?15)
    )
    UPDATE cost_anomaly_incidents AS incident SET healthy_days=change.healthy_days,
      cloudflare_product_last_day=?4,cloudflare_product_context=change.context,
      last_anomaly_day=CASE WHEN change.anomalous THEN ?4 ELSE incident.last_anomaly_day END,
      resolved_day=CASE WHEN change.healthy_days=2 THEN ?4 END,resolved_at=CASE WHEN change.healthy_days=2 THEN ?7 END
    FROM changes change WHERE incident.id=change.id AND incident.resolved_at IS NULL
      AND incident.cloudflare_product_last_day<?4 AND EXISTS (SELECT 1 FROM pending)
  `).bind(...binding,JSON.stringify(changes)));

  if (openings.length) writes.push(db.prepare(`
    ${guardedPending}
    INSERT INTO cost_anomaly_incidents(id,connection_id,billing_account_key,metric_id,currency,opened_day,opened_at,
      opening_assessment,recovery_threshold,last_anomaly_day,cloudflare_product_label,cloudflare_product_last_day,
      cloudflare_product_context,cloudflare_product_receipt_at)
    SELECT o.value ->> '$.id',p.connection_id,p.pending_billing_account_key,o.value ->> '$.metricId',p.currency,?4,?7,
      o.value ->> '$.assessment',o.value ->> '$.expected',?4,o.value ->> '$.label',?4,o.value ->> '$.context',?8
    FROM pending p CROSS JOIN json_each(?15) o
  `).bind(...binding,JSON.stringify(openings)));

  if (!accountOpened && openings.length) {
    const largest = openings.reduce((best,item)=>subtractDecimal(item.delta,best.delta).startsWith('-') ? best : item);
    writes.push(db.prepare(`INSERT INTO notification_outbox(channel,anomaly_incident_id,locale,time_zone,due_at)
      SELECT n.kind,i.id,a.locale,a.time_zone,unixepoch(i.opened_at)*1000
      FROM cost_anomaly_incidents i JOIN cost_anomaly_notification_settings s ON s.id=1 AND s.cloudflare_connection_id=i.connection_id
      CROSS JOIN notification_channels n CROSS JOIN admin a
      WHERE i.id=? AND i.resolved_at IS NULL AND s.enabled=1 AND n.enabled=1 AND a.id=1
    `).bind(largest.id));
  }
  return writes;
}
