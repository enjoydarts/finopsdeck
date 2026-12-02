import { subtractDecimal } from '../../../../../packages/pricing/src/decimal.ts';
import type { CostAnomalyPending } from './cost-anomaly-incidents.ts';
import type { OciScheduledDimensions } from './oci-cost-anomalies.ts';

interface ActiveDimensionIncident {
  id: string;
  resourceId: string;
  recoveryThreshold: string;
  healthyDays: number;
  lastAssessedDay: string;
  lastConnectionId: string;
  lastGeneration: number;
}

export async function ociDimensionIncidentWrites(db: D1Database,pending: CostAnomalyPending,
  dimensions: OciScheduledDimensions,continuingScope: boolean,guardedPending: string,binding: readonly (string | number | null)[]) {
  const {assessments} = dimensions;
  const {billingAccountKey,currency,date,connectionId,generation} = pending;
  if (!assessments.length || !billingAccountKey) return {writes:[],noticeAnchor:null};

  const {results} = await db.prepare(`SELECT id,resource_id AS resourceId,recovery_threshold AS recoveryThreshold,
    healthy_days AS healthyDays,last_assessed_day AS lastAssessedDay,last_assessed_connection_id AS lastConnectionId,
    last_assessed_generation AS lastGeneration
    FROM oci_cost_dimension_incidents WHERE billing_account_key=? AND currency=? AND resolved_at IS NULL
      AND resource_id IN (SELECT value FROM json_each(?))
  `).bind(billingAccountKey,currency,JSON.stringify(assessments.map(item => item.id))).all<ActiveDimensionIncident>();
  const active = new Map(results.map(item => [item.resourceId,item]));
  const previousDay = new Date(Date.parse(date) - 86_400_000).toISOString().slice(0,10);
  const openings: {id:string; kind:string; resourceId:string; label:string; expected:string; assessment:string}[] = [];
  const changes: {id:string; healthyDays:number; anomalous:boolean}[] = [];

  for (const {id: resourceId,kind,label,assessment} of assessments) {
    if (assessment.kind === 'unavailable' || assessment.observed === null || assessment.expected === null) continue;
    const incident = active.get(resourceId);
    const anomalous = assessment.kind !== 'normal';
    if (incident) {
      if (incident.lastAssessedDay >= date) continue;
      const difference = subtractDecimal(assessment.observed,incident.recoveryThreshold);
      const healthy = difference === '0' || difference.startsWith('-');
      const continuous = continuingScope && incident.lastAssessedDay === previousDay && incident.lastConnectionId === connectionId
        && incident.lastGeneration === generation;
      changes.push({id:incident.id,healthyDays:healthy ? (continuous ? incident.healthyDays : 0) + 1 : 0,
        anomalous:anomalous && !healthy});
    } else if (anomalous) {
      openings.push({id:crypto.randomUUID(),kind,resourceId,label,expected:assessment.expected,assessment:JSON.stringify(assessment)});
    }
  }

  const writes: D1PreparedStatement[] = [];
  if (changes.length) writes.push(db.prepare(`
    ${guardedPending}, changed AS (
      SELECT value ->> '$.id' AS id,value ->> '$.healthyDays' AS healthy_days,value ->> '$.anomalous' AS anomalous
      FROM json_each(?15)
    )
    UPDATE oci_cost_dimension_incidents AS incident SET
      healthy_days = c.healthy_days, last_assessed_day = ?4, last_assessed_connection_id = ?1, last_assessed_generation = ?5,
      last_anomaly_day = CASE WHEN c.anomalous THEN ?4 ELSE incident.last_anomaly_day END,
      resolved_day = CASE WHEN c.healthy_days = 2 THEN ?4 END,
      resolved_at = CASE WHEN c.healthy_days = 2 THEN ?7 END
    FROM changed c WHERE incident.id = c.id AND incident.resolved_at IS NULL AND incident.last_assessed_day < ?4
      AND EXISTS (SELECT 1 FROM pending)
  `).bind(...binding,JSON.stringify(changes)));

  if (openings.length) writes.push(db.prepare(`
    ${guardedPending}
    INSERT INTO oci_cost_dimension_incidents (id,connection_id,billing_account_key,currency,scope_kind,
      resource_id,resource_label,source_record_key,receipt_observed_at,opened_day,opened_at,opening_assessment,recovery_threshold,
      last_anomaly_day,last_assessed_day,last_assessed_connection_id,last_assessed_generation)
    SELECT o.value ->> '$.id',p.connection_id,p.pending_billing_account_key,p.currency,o.value ->> '$.kind',
      o.value ->> '$.resourceId',o.value ->> '$.label',?10,?8,?4,?7,o.value ->> '$.assessment',o.value ->> '$.expected',
      ?4,?4,?1,?5
    FROM pending p CROSS JOIN json_each(?15) o
  `).bind(...binding,JSON.stringify(openings)));

  // The digest points to a service when one opened, with a resource link for resource-only days.
  const noticeAnchor = (openings.find(item => item.kind === 'service') ?? openings[0])?.id ?? null;
  return {writes,noticeAnchor};
}

export function loadOciIncidentResource(db: D1Database,id: string,connectionId: string) {
  return db.prepare('SELECT resource_id AS resourceId FROM oci_cost_dimension_incidents WHERE id=? AND connection_id=?')
    .bind(id,connectionId).first<{resourceId:string}>();
}
