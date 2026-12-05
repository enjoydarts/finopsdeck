import { pacificDay } from '../../../../../packages/plugin-sdk/src/time.ts';
import { multiplyDecimal, subtractDecimal } from '../../../../../packages/pricing/src/decimal.ts';
import { vercelBilledMetric } from './vercel-billing-coverage.ts';
import { loadVercelBudgetEvidence, previousVercelBudgetMonth, vercelBudgetMonth, vercelBudgetProofCtes, vercelBudgetProofCurrent } from './vercel-budget-evidence.ts';

const budgetKey = `('account','${vercelBilledMetric}','USD')`;
export const vercelCollectionBudgetJoin = `LEFT JOIN budget_rules vb ON c.provider_id='vercel' AND vb.connection_id=c.id
  AND (vb.resource_id,vb.metric_id,vb.currency)=${budgetKey} AND vb.coverage='account' AND vb.measurement='daily'`;

export async function reconcileVercelBudget(db:D1Database,job:{connectionId:string;generation:number},
  rule:{revision:string;threshold:string},clock?:()=>string) {
  const now = clock ? new Date(clock()) : new Date();
  const currentMonth = vercelBudgetMonth(now);
  // On the first Pacific date, the newly closed day belongs to the previous monthly rule period.
  const closedPeriod = currentMonth.through === currentMonth.periodStart ? previousVercelBudgetMonth(now).periodStart : undefined;
  const scope = (await loadVercelBudgetEvidence(db,now,[job.connectionId],closedPeriod)).get(job.connectionId);
  if (!scope || scope.paused) return;
  const {assessment,periodStart,periodEnd,through,proof} = scope;
  // A write waiting in D1 must still represent every closed day when its transaction runs.
  const nextMidnight = pacificDay(through.slice(0,10)).periodEnd;
  const writeTime = "COALESCE(?9,strftime('%Y-%m-%dT%H:%M:%fZ','now'))";
  const args = [job.connectionId,job.generation,rule.revision,rule.threshold,proof,periodStart,periodEnd,through,clock?.() ?? null,nextMidnight];
  const guard = `WITH ${vercelBudgetProofCtes('?1','?5')}, current_rule AS (
      SELECT c.id FROM connections c ${vercelCollectionBudgetJoin}
      WHERE c.id=?1 AND c.generation=?2 AND c.status<>'paused' AND vb.revision=?3 AND vb.threshold=?4
        AND ?6<=?8 AND ?8<=${writeTime} AND ${writeTime}<?10 AND (?10<=?7 OR ?8=?7)
        AND NOT EXISTS (SELECT 1 FROM budget_observations b WHERE b.connection_id=c.id
          AND (b.resource_id,b.metric_id,b.currency)=${budgetKey} AND b.generation=c.generation
          AND (b.period_end>?7 OR b.point_period_end>?8))
        AND ${vercelBudgetProofCurrent('?5')}
    )`;
  if (!assessment) {
    // A gap invalidates the cached amount. Delivery rechecks evidence, and only a measured recovery resolves a crossing.
    await db.batch([db.prepare(`${guard} DELETE FROM budget_observations WHERE connection_id IN (SELECT id FROM current_rule)
      AND (resource_id,metric_id,currency)=${budgetKey} AND period_start=?6 AND period_end=?7`).bind(...args)]);
    return;
  }
  const {amount,observedAt,lastDay} = assessment;
  const recovery = subtractDecimal(amount,multiplyDecimal(rule.threshold,'0.95'));
  const recovered = recovery === '0' || recovery.startsWith('-');
  const writes = [
    db.prepare(`${guard}
      INSERT INTO budget_observations(connection_id,resource_id,metric_id,currency,generation,coverage,measurement,
        period_start,period_end,amount,observed_at,point_value,point_period_start,point_period_end,point_provider_updated_at)
      SELECT id,'account','${vercelBilledMetric}','USD',?2,'account','daily',?6,?7,?11,?12,?13,?14,?8,NULL
      FROM current_rule WHERE true
      ON CONFLICT(connection_id,resource_id,metric_id,currency) DO UPDATE SET generation=excluded.generation,
        coverage=excluded.coverage,measurement=excluded.measurement,period_start=excluded.period_start,period_end=excluded.period_end,
        amount=excluded.amount,observed_at=excluded.observed_at,point_value=excluded.point_value,
        point_period_start=excluded.point_period_start,point_period_end=excluded.point_period_end,point_provider_updated_at=NULL`)
      .bind(...args,amount,observedAt,lastDay.amount,lastDay.periodStart),
    // Resolving an alert cancels its pending deliveries. A final-day crossing may still be retrying.
    db.prepare(`${guard} UPDATE threshold_alerts AS alert SET amount=CASE WHEN period_end=?7 THEN ?11 ELSE amount END,
        resolved_at=CASE WHEN period_end<?7 OR ?12 THEN ${writeTime} END
      WHERE connection_id IN (SELECT id FROM current_rule) AND kind='budget_threshold'
        AND (resource_id,metric_id,currency)=${budgetKey} AND resolved_at IS NULL
        AND ((period_end<?7 AND NOT EXISTS (SELECT 1 FROM notification_outbox o
          WHERE o.channel IN (SELECT kind FROM notification_channels) AND o.threshold_alert_id=alert.id AND o.state='pending'))
          OR (period_start=?6 AND period_end=?7 AND threshold=?4))`).bind(...args,amount,Number(recovered))
  ];
  if (!subtractDecimal(amount,rule.threshold).startsWith('-')) {
    writes.push(db.prepare(`${guard} INSERT INTO threshold_alerts(id,connection_id,kind,resource_id,metric_id,currency,unit,
        amount,limit_value,threshold,period_start,period_end,created_at)
      SELECT ?12,id,'budget_threshold','account','${vercelBilledMetric}','USD','money',?11,?4,?4,?6,?7,${writeTime}
      FROM current_rule WHERE true
      ON CONFLICT(connection_id,kind,resource_id,metric_id,currency,period_end,threshold) DO NOTHING`)
      .bind(...args,amount,crypto.randomUUID()));
  }
  await db.batch(writes);
}
