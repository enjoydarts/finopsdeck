import { moonshotDailyPeriod, moonshotReportingDay } from '../../../../../packages/plugin-sdk/src/ai-account-reads.ts';
import { multiplyDecimal, subtractDecimal } from '../../../../../packages/pricing/src/decimal.ts';
import { moonshotDailyCharge } from '../../../../../packages/providers/src/cost-mapping.ts';
import { loadMoonshotBudgetEvidence, moonshotBudgetMonth, moonshotBudgetProofCtes, moonshotBudgetProofCurrent,
  previousMoonshotBudgetMonth } from './moonshot-budget-evidence.ts';

export const moonshotCollectionBudgetJoin = `LEFT JOIN budget_rules mb ON c.provider_id='moonshot' AND mb.connection_id=c.id
  AND mb.resource_id='account' AND mb.metric_id='${moonshotDailyCharge}' AND mb.currency IN ('USD','CNY')
  AND mb.coverage='account' AND mb.measurement='daily' AND mb.source_account_key IS NOT NULL`;

export interface MoonshotBudgetRule {revision:string; threshold:string; currency:string; sourceAccountKey:string}

export async function reconcileMoonshotBudget(db:D1Database,job:{connectionId:string;generation:number;historyDate?:string},
  rule:MoonshotBudgetRule,clock?:()=>string) {
  const now = clock ? new Date(clock()) : new Date();
  const asOf = now.toISOString();
  const month = moonshotBudgetMonth(now);
  const secondDay = new Date(Date.parse(month.periodStart)+86_400_000).toISOString();
  // On the first Shanghai date the previous month's final bill becomes due at 07:00.
  const closing = asOf < secondDay && moonshotDailyPeriod(asOf).periodEnd === month.periodStart;
  const historicalDay = job.historyDate ? moonshotReportingDay(job.historyDate) : null;
  const closingHistory = historicalDay?.periodEnd===month.periodStart && historicalDay.readyAt<=asOf;
  const closedStart = closing || closingHistory ? previousMoonshotBudgetMonth(now).periodStart : undefined;
  const scope = (await loadMoonshotBudgetEvidence(db,now,[job.connectionId],closedStart)).get(job.connectionId);
  if (!scope || scope.paused || !scope.proof) return;

  const {periodStart,periodEnd,through,proof} = scope;
  const assessment = scope.payer===rule.sourceAccountKey && scope.currency===rule.currency ? scope.assessment : null;
  const writeTime = "COALESCE(?11,strftime('%Y-%m-%dT%H:%M:%fZ','now'))";
  const validUntil = closing && secondDay < scope.validUntil ? secondDay : scope.validUntil;
  const args = [job.connectionId,job.generation,rule.currency,rule.sourceAccountKey,rule.revision,rule.threshold,
    proof,periodStart,periodEnd,through,clock?.() ?? null,asOf,validUntil];
  const budgetKey = `(resource_id,metric_id,currency)=('account','${moonshotDailyCharge}',?3)`;
  const guard = `WITH ${moonshotBudgetProofCtes('?1','?7')}, current_rule AS (
    SELECT c.id FROM connections c ${moonshotCollectionBudgetJoin}
    WHERE c.id=?1 AND c.generation=?2 AND c.status<>'paused'
      AND mb.currency=?3 AND mb.source_account_key=?4 AND mb.revision=?5 AND mb.threshold=?6
      AND ?12<=${writeTime} AND ${writeTime}<?13
      AND NOT EXISTS (SELECT 1 FROM budget_observations WHERE connection_id=c.id AND ${budgetKey}
        AND generation=c.generation AND (period_end>?9 OR point_period_end>?10))
      AND ${moonshotBudgetProofCurrent('?7')}
  )`;
  if (!assessment) {
    // Missing bills and a change of organization withdraw the cached assessment. Recovery requires a measured amount.
    await db.batch([db.prepare(`${guard} DELETE FROM budget_observations WHERE connection_id IN (SELECT id FROM current_rule)
      AND ${budgetKey} AND period_start=?8 AND period_end=?9`).bind(...args)]);
    return;
  }

  const {amount,observedAt,lastDay} = assessment;
  const delta = subtractDecimal(amount,multiplyDecimal(rule.threshold,'0.95'));
  const recovered = delta==='0' || delta.startsWith('-');
  const writes = [
    db.prepare(`${guard} INSERT INTO budget_observations
      (connection_id,resource_id,metric_id,currency,generation,coverage,measurement,period_start,period_end,amount,
        observed_at,point_value,point_period_start,point_period_end,point_provider_updated_at)
      SELECT id,'account','${moonshotDailyCharge}',?3,?2,'account','daily',?8,?9,?14,?15,?16,?17,?10,NULL
      FROM current_rule WHERE true
      ON CONFLICT(connection_id,resource_id,metric_id,currency) DO UPDATE SET generation=excluded.generation,
        coverage=excluded.coverage,measurement=excluded.measurement,period_start=excluded.period_start,
        period_end=excluded.period_end,amount=excluded.amount,observed_at=excluded.observed_at,point_value=excluded.point_value,
        point_period_start=excluded.point_period_start,point_period_end=excluded.point_period_end,point_provider_updated_at=NULL`)
      .bind(...args,amount,observedAt,lastDay.amount,lastDay.periodStart),
    db.prepare(`${guard} UPDATE threshold_alerts AS alert SET amount=CASE WHEN period_end=?9 THEN ?14 ELSE amount END,
        resolved_at=CASE WHEN period_end<?9 OR ?15 THEN ${writeTime} END
      WHERE connection_id IN (SELECT id FROM current_rule) AND kind='budget_threshold' AND ${budgetKey}
        AND source_account_key=?4 AND resolved_at IS NULL
        AND ((period_end<?9 AND NOT EXISTS (SELECT 1 FROM notification_outbox o
          WHERE o.channel IN (SELECT kind FROM notification_channels) AND o.threshold_alert_id=alert.id AND o.state='pending'))
          OR (period_start=?8 AND period_end=?9 AND threshold=?6))`).bind(...args,amount,Number(recovered))
  ];
  if (!subtractDecimal(amount,rule.threshold).startsWith('-')) {
    writes.push(db.prepare(`${guard} INSERT INTO threshold_alerts
      (id,connection_id,kind,resource_id,metric_id,currency,source_account_key,unit,amount,limit_value,threshold,
        period_start,period_end,created_at)
      SELECT ?15,id,'budget_threshold','account','${moonshotDailyCharge}',?3,?4,'money',?14,?6,?6,?8,?9,${writeTime}
      FROM current_rule WHERE true
      ON CONFLICT(connection_id,kind,resource_id,metric_id,currency,period_end,threshold) DO NOTHING`)
      .bind(...args,amount,crypto.randomUUID()));
  }
  await db.batch(writes);
}
