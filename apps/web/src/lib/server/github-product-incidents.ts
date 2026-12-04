import { subtractDecimal } from '../../../../../packages/pricing/src/decimal.ts';
import type { CostAnomalyPending } from './cost-anomaly-incidents.ts';
import { githubScheduledProductProofMatches, type GitHubScheduledProducts } from './github-product-anomaly-evidence.ts';
import { isGitHubOrganizationAnomalyKey } from './github-personal-cost-anomaly-tracking.ts';

interface ActiveProduct {
  id:string;
  productId:string;
  openingConnectionId:string;
  openedDay:string;
  lastDay:string;
  receiptAt:string;
  lastConnectionId:string;
  generation:number;
  recoveryThreshold:string;
  healthyDays:number;
}

function atOrBelow(amount:string|null,threshold:string):boolean {
  if (amount===null || amount.startsWith('-')) return false;
  const diff = subtractDecimal(amount,threshold);
  return diff==='0' || diff.startsWith('-');
}

interface PendingGuard {
  guardedPending:string;
  binding:readonly (string|number|null)[];
  continuingPayer:boolean;
  accountOpened:boolean;
  previousAccountIncident:string|null;
}

export async function githubProductIncidentWrites(db:D1Database,pending:CostAnomalyPending,products:GitHubScheduledProducts,
  {guardedPending,binding,continuingPayer,accountOpened,previousAccountIncident}:PendingGuard):Promise<D1PreparedStatement[]> {
  if (!products.assessments.length || products.assessments.length>16 || !pending.billingAccountKey) return [];
  const {date,connectionId,generation} = pending;
  const {results} = await db.prepare(`SELECT id,github_product_id AS productId,connection_id AS openingConnectionId,opened_day AS openedDay,
      github_product_last_day AS lastDay,
      github_product_last_receipt_at AS receiptAt,github_product_last_connection_id AS lastConnectionId,
      github_product_generation AS generation,recovery_threshold AS recoveryThreshold,healthy_days AS healthyDays
    FROM cost_anomaly_incidents WHERE billing_account_key=? AND github_product_id IN (SELECT value FROM json_each(?))
      AND currency=? AND resolved_at IS NULL AND github_product_id IS NOT NULL`)
    .bind(pending.billingAccountKey,JSON.stringify(products.assessments.map(row=>row.id)),pending.currency).all<ActiveProduct>();
  const active = new Map(results.map(row=>[row.productId,row]));
  const previousDay = new Date(Date.parse(date)-86_400_000).toISOString().slice(0,10);
  const changes:{id:string;healthyDays:number;anomalous:boolean}[] = [];
  const openings:{id:string;productId:string;label:string;delta:string;assessment:string;previousId:string|null}[] = [];
  for (const {id:productId,label,amount,assessment,previousObservedAt,previousAmount} of products.assessments) {
    const anomalous = assessment!==null && assessment.kind!=='unavailable' && assessment.kind!=='normal';
    const incident = active.get(productId);
    if (incident) {
      if (incident.lastDay>=date) continue;
      const healthy = atOrBelow(amount,incident.recoveryThreshold);
      const consecutive = continuingPayer && incident.lastDay===previousDay && incident.lastConnectionId===connectionId
        && incident.generation===generation && previousObservedAt!==null && previousObservedAt>=incident.receiptAt
        && atOrBelow(previousAmount,incident.recoveryThreshold)
        && (incident.healthyDays===1 || (previousDay>incident.openedDay && previousObservedAt>incident.receiptAt));
      changes.push({id:incident.id,healthyDays:healthy ? (consecutive ? 2 : 1) : 0,anomalous:anomalous && !healthy});
    }
    if (incident?.openingConnectionId===connectionId) continue;
    if (anomalous && assessment.delta!==null && assessment.expected!==null && !atOrBelow(amount,assessment.expected)) {
      // If another credential owned an active episode and was deleted after the read, the new evidence can open its successor.
      openings.push({id:crypto.randomUUID(),productId,label,delta:assessment.delta,assessment:JSON.stringify(assessment),
        previousId:incident?.id ?? null});
    }
  }

  const organization = isGitHubOrganizationAnomalyKey(pending.sourceRecordKey);
  const fullProof = githubScheduledProductProofMatches(organization,'?15','?1','?9');
  const recentProof = githubScheduledProductProofMatches(organization,'?15','?1','?9',"date(?4,'-1 day')");
  const productGuard = (evidence:string) => `${guardedPending}, product_scope AS MATERIALIZED (
    SELECT p.connection_id,p.pending_billing_account_key FROM pending p JOIN cost_anomaly_notification_settings s
      ON s.id=1 AND s.github_connection_id=p.connection_id AND s.github_product_connection_id=p.connection_id
    WHERE (?15 ->> '$[#-1][0]')=?10 AND (?15 ->> '$[#-1][1]')=?8
      AND (?16 IS NULL OR EXISTS (SELECT 1 FROM cost_anomaly_incidents WHERE id=?16))
      AND ${evidence}
  )`;
  const proof = [...binding,products.receiptProof,previousAccountIncident];
  const writes:D1PreparedStatement[] = [];
  if (changes.length) {
    writes.push(db.prepare(`
      ${productGuard(recentProof)}
      UPDATE cost_anomaly_incidents AS i SET healthy_days=entry.value ->> '$.healthyDays',
        github_product_last_day=?4,github_product_last_receipt_at=?8,github_product_last_connection_id=p.connection_id,
        github_product_generation=?5,
        resolved_day=CASE WHEN (entry.value ->> '$.healthyDays')=2 THEN ?4 END,
        resolved_at=CASE WHEN (entry.value ->> '$.healthyDays')=2 THEN ?7 END
      FROM product_scope p CROSS JOIN json_each(?17) entry WHERE i.id=(entry.value ->> '$.id')
        AND i.billing_account_key=p.pending_billing_account_key AND i.resolved_at IS NULL AND i.github_product_last_day<?4
    `).bind(...proof,JSON.stringify(changes)));
    const anomalous = changes.filter(change=>change.anomalous).map(change=>change.id);
    if (anomalous.length) {
      // The full baseline is needed to label an ongoing spike, but unrelated older splits cannot block recovery.
      writes.push(db.prepare(`
        ${productGuard(fullProof)}
        UPDATE cost_anomaly_incidents AS i SET last_anomaly_day=?4
        FROM product_scope p CROSS JOIN json_each(?17) item
        WHERE i.id=item.value AND i.billing_account_key=p.pending_billing_account_key AND i.resolved_at IS NULL
          AND i.github_product_last_day=?4 AND i.github_product_last_connection_id=p.connection_id
          AND i.github_product_last_receipt_at=?8 AND i.github_product_generation=?5
      `).bind(...proof,JSON.stringify(anomalous)));
    }
  }

  if (openings.length) {
    writes.push(db.prepare(`
      ${productGuard(fullProof)}
      INSERT INTO cost_anomaly_incidents(id,connection_id,metric_id,currency,opened_day,opened_at,opening_assessment,
        recovery_threshold,last_anomaly_day,billing_account_key,github_product_id,github_product_label,
        github_product_last_day,github_product_last_receipt_at,github_product_last_connection_id,github_product_generation)
      SELECT entry.value ->> '$.id',p.connection_id,?2 || '/' || (entry.value ->> '$.productId'),?3,?4,?7,
        entry.value ->> '$.assessment',(entry.value ->> '$.assessment') ->> '$.expected',?4,p.pending_billing_account_key,
        entry.value ->> '$.productId',entry.value ->> '$.label',?4,?8,p.connection_id,?5
      FROM product_scope p CROSS JOIN json_each(?17) entry
      WHERE NOT EXISTS (SELECT 1 FROM cost_anomaly_incidents WHERE id=(entry.value ->> '$.previousId'))
    `).bind(...proof,JSON.stringify(openings)));

    if (!accountOpened) {
      const rankedIds = openings.sort((a,b)=>{
        const diff = subtractDecimal(b.delta,a.delta);
        return diff==='0' ? a.productId.localeCompare(b.productId) : diff.startsWith('-') ? -1 : 1;
      }).map(row=>row.id);
      // The fresh IDs select only this batch's actual openings. An account opened today cannot already have recovered today.
      writes.push(db.prepare(`WITH representative AS (
          SELECT i.id,i.opened_at,i.opened_day,i.billing_account_key,i.currency FROM json_each(?1) ranked CROSS JOIN cost_anomaly_incidents i ON i.id=ranked.value
          ORDER BY ranked.key LIMIT 1
        ) INSERT INTO notification_outbox(channel,anomaly_incident_id,locale,time_zone,due_at)
        SELECT n.kind,r.id,a.locale,a.time_zone,unixepoch(r.opened_at)*1000
        FROM representative r CROSS JOIN notification_channels n CROSS JOIN admin a CROSS JOIN cost_anomaly_notification_settings s
        WHERE s.id=1 AND s.enabled=1 AND s.github_connection_id=?2 AND s.github_product_connection_id=?2 AND n.enabled=1 AND a.id=1
          AND NOT EXISTS (SELECT 1 FROM cost_anomaly_incidents account WHERE account.billing_account_key=r.billing_account_key
            AND account.currency=r.currency AND account.metric_id='github.daily_metered_cost'
            AND account.resolved_at IS NULL AND account.opened_day=r.opened_day)`)
        .bind(JSON.stringify(rankedIds),connectionId));
    }
  }
  return writes;
}
