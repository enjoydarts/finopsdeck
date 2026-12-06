import { evaluateDailyCostAnomaly, type DailyCostAnomaly, type DailyCostAnomalyThresholds } from '../../../../../packages/pricing/src/anomalies.ts';
import { subtractDecimal } from '../../../../../packages/pricing/src/decimal.ts';
import { moonshotDailyCharge } from '../../../../../packages/providers/src/cost-mapping.ts';
import type { CostAnomalyPending } from './cost-anomaly-incidents.ts';
import { moonshotOrganizationConnection } from './cost-anomaly-notification-settings.ts';
import { type loadMoonshotProductIncidentEvidence, moonshotProductIncidentProofCtes, moonshotProductIncidentProofCurrent } from './moonshot-product-incident-evidence.ts';

export type MoonshotScheduledProducts = NonNullable<Awaited<ReturnType<typeof loadMoonshotProductIncidentEvidence>>>;
type GuardBinding = readonly (string|number|null)[];
const activeLimit = 32;

// Both the bounded evidence read and the first statement of the write batch use the selected, current organization.
export const moonshotProductPendingEligible = `EXISTS (
  SELECT 1 FROM cost_anomaly_notification_settings settings JOIN moonshot_forecast_payers payer ON payer.connection_id=c.id
  WHERE settings.id=1 AND settings.moonshot_product_connection_id=c.id
    AND payer.billing_account_key=p.pending_billing_account_key AND payer.currency=p.currency AND ${moonshotOrganizationConnection})`;

interface ActiveProduct {
  id:string;
  product:string;
  openedDay:string;
  lastDay:string;
  connection:string;
  generation:number;
  receipt:string;
  threshold:string;
  healthy:number;
}

// The same bounded, ordered snapshot supplies the plan and its compare-and-swap guard.
const activeSnapshot = (payer:string,currency:string)=>`SELECT json_group_array(json(row)) AS snapshot FROM (
  SELECT json_object('id',id,'product',moonshot_product_id,'openedDay',opened_day,'lastDay',moonshot_product_last_day,
    'connection',moonshot_product_last_connection_id,'generation',moonshot_product_generation,
    'receipt',moonshot_product_last_receipt_at,'threshold',recovery_threshold,'healthy',healthy_days) AS row
  FROM cost_anomaly_incidents WHERE billing_account_key=${payer} AND currency=${currency} AND resolved_at IS NULL
    AND moonshot_product_id IS NOT NULL ORDER BY moonshot_product_id LIMIT ${activeLimit+1})`;

function atOrBelow(amount:string,threshold:string) {
  const delta=subtractDecimal(amount,threshold);
  return delta==='0' || delta.startsWith('-');
}

function planProducts(evidence:MoonshotScheduledProducts,pending:CostAnomalyPending,thresholds:DailyCostAnomalyThresholds,
  active:ActiveProduct[]) {
  const {date,currency,connectionId,generation}=pending;
  const days=evidence.days.map(day=>({...day,amounts:new Map(day.products.map(row=>[row.id,row.amount]))}));
  const candidate=days.find(day=>day.date===date);
  if (!candidate || candidate.observedAt!==pending.observedThrough || active.length>activeLimit) return null;
  const previousDay=new Date(Date.parse(date)-86_400_000).toISOString().slice(0,10);
  const previous=days.find(day=>day.date===previousDay);
  const existing=new Set(active.map(row=>row.product));
  const changes:{id:string;healthy:number;anomalous:boolean}[]=[];
  const openings:{id:string;product:string;label:string;assessment:DailyCostAnomaly;delta:string}[]=[];
  const assessments=new Map<string,DailyCostAnomaly>();
  for (const {id:product,label} of candidate.products) {
    const samples=days.map(({date,amounts})=>({date,amount:amounts.get(product) ?? '0'}));
    const assessment=evaluateDailyCostAnomaly({date,currency,...thresholds,samples});
    assessments.set(product,assessment);
    if (!existing.has(product) && assessment.kind!=='normal' && assessment.kind!=='unavailable' && assessment.delta!==null)
      openings.push({id:crypto.randomUUID(),product,label,assessment,delta:assessment.delta});
  }
  for (const row of active) {
    if (row.lastDay>=date) continue;
    const healthy=atOrBelow(candidate.amounts.get(row.product) ?? '0',row.threshold);
    const consecutive=row.connection===connectionId && row.generation===generation && previous?.date===row.lastDay &&
      previous.observedAt>=row.receipt && atOrBelow(previous.amounts.get(row.product) ?? '0',row.threshold) &&
      (row.healthy===1 || (row.lastDay>row.openedDay && previous.observedAt>row.receipt));
    const assessment=assessments.get(row.product);
    changes.push({id:row.id,healthy:healthy ? consecutive ? 2 : 1 : 0,
      anomalous:!healthy && assessment!==undefined && assessment.kind!=='normal' && assessment.kind!=='unavailable'});
  }
  openings.sort((a,b)=>{
    const delta=subtractDecimal(b.delta,a.delta);
    return delta==='0' ? a.product.localeCompare(b.product) : delta.startsWith('-') ? -1 : 1;
  });
  const available=activeLimit-active.length+changes.filter(row=>row.healthy===2).length;
  return {changes,openings:openings.slice(0,available)};
}

export async function moonshotProductIncidentWrites(db:D1Database,pending:CostAnomalyPending,evidence:MoonshotScheduledProducts|null,productProof:string|null,
  thresholds:DailyCostAnomalyThresholds,guardedPending:string,binding:GuardBinding,expectedAccount:{incidentId:string|null;healthyDays:number|null}) {
  const {connectionId,billingAccountKey,currency,date,generation,observedThrough}=pending;
  if (!billingAccountKey) return null;
  const active=evidence ? await db.prepare(activeSnapshot('?1','?2')).bind(billingAccountKey,currency).first<{snapshot:string}>() : null;
  const plan=evidence && active ? planProducts(evidence,pending,thresholds,JSON.parse(active.snapshot)) : null;

  const token=crypto.randomUUID();
  const ctes=moonshotProductIncidentProofCtes('?1','?9','?3','?4','?15');
  const current=moonshotProductIncidentProofCurrent('?15');
  const claim=db.prepare(`${guardedPending}, ${ctes}
    UPDATE cost_anomaly_progress SET pending_token=?17
    WHERE connection_id=?1 AND metric_id=?2 AND currency=?3 AND ?4=date('now','-23 hours') AND EXISTS (SELECT 1 FROM pending)
      AND (?16 IS NULL OR (${activeSnapshot('?9','?3')})=?16)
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
  return {claim,token,writes};
}
