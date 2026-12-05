import { multiplyDecimal, subtractDecimal } from '../../../../../packages/pricing/src/decimal.ts';
import { cloudflareBudgetKey, cloudflareBudgetProofCurrent, isCloudflareBudgetMetric, loadCloudflareBudgetEvidence,
  type CloudflareBudgetProof, type CloudflareBudgetReceipt } from './cloudflare-budget-evidence.ts';
import { cloudflareBudgetDailyAmounts } from './cloudflare-cost-evidence.ts';
import { cloudflareReceiptLease, type CloudflareDailyBillingRun } from './cloudflare-daily-billing.ts';

interface Rule { metricId:string; currency:string; revision:string; threshold:string }
interface Sample extends Rule {
  amount?:string; lastDayAmount?:string; observedAt?:string; alertId?:string; recovered?:boolean;
}

interface CurrencyPartition { currency:string; proof?:CloudflareBudgetProof; samples:Sample[] }

export async function cloudflareBudgetAlertWrites(db:D1Database,job:CloudflareDailyBillingRun,
  receipt:CloudflareBudgetReceipt|null,automatic=false):Promise<D1PreparedStatement[]> {
  if (!receipt || receipt.date !== job.historyDate || receipt.date.slice(0,7) !== receipt.observedAt.slice(0,7) ||
    receipt.date >= receipt.observedAt.slice(0,10)) return [];
  const {results} = await db.prepare(`SELECT metric_id AS metricId,currency,threshold,revision FROM budget_rules
    WHERE connection_id=?1 AND resource_id='account' AND coverage='account' AND measurement='daily'
      AND NOT EXISTS (SELECT 1 FROM cloudflare_daily_billing_receipts r
        WHERE r.connection_id=?1 AND r.charge_date=?2 AND r.observed_at>=?3)`)
    .bind(job.connectionId,receipt.date,receipt.observedAt).all<Rule>();
  const rules = results.filter(rule=>isCloudflareBudgetMetric(rule.metricId));
  if (!rules.length) return [];
  const scopes = await loadCloudflareBudgetEvidence(db,new Date(receipt.observedAt),[job.connectionId],
    {connectionId:job.connectionId,receipt});
  const scope = scopes.get(job.connectionId);
  if (!scope) return [];

  const incomingAmounts = receipt.account ? cloudflareBudgetDailyAmounts({...receipt,conflicts:'[]'},scope.periodStart) : [];
  const incomingKeys = new Set(incomingAmounts.map(day=>cloudflareBudgetKey(day.metricId,day.currency)));
  const byCurrency = new Map<string,CurrencyPartition>();
  let hasAmounts = false;
  let hasGaps = false;
  for (const rule of rules) {
    const key = cloudflareBudgetKey(rule.metricId,rule.currency);
    const assessment = scope.assessments.get(key);
    // Another day or peer can recover between the read and commit. Cancel immediately only when
    // this guarded receipt independently proves the target is missing for its own day.
    if (!assessment && incomingKeys.has(key)) continue;
    const partition:CurrencyPartition = byCurrency.get(rule.currency) ?? {currency:rule.currency,samples:[]};
    byCurrency.set(rule.currency,partition);
    if (!assessment) {
      partition.samples.push(rule);
      hasGaps = true;
      continue;
    }
    // All complete targets in a currency cover the same payer and the same closed dates.
    partition.proof = assessment.proof;
    const {amount,lastDayAmount,observedAt} = assessment;
    const recovery = subtractDecimal(amount,multiplyDecimal(rule.threshold,'0.95'));
    partition.samples.push({...rule,amount,lastDayAmount,observedAt,alertId:subtractDecimal(amount,rule.threshold).startsWith('-') ? undefined : crypto.randomUUID(),
      recovered:recovery === '0' || recovery.startsWith('-')});
    hasAmounts = true;
  }

  const args = [job.connectionId,job.generation,job.leaseToken,receipt.date,receipt.observedAt,receipt.account,receipt.charges,
    JSON.stringify([...byCurrency.values()]),scope.periodStart,scope.periodEnd,scope.through];
  // This runs after the receipt write and before the lease release in the same D1 batch.
  // A losing revision (including a same-time financial conflict) cannot publish its calculation.
  const context = `WITH receipt AS MATERIALIZED (
      SELECT c.id FROM connections c JOIN cloudflare_daily_billing_receipts winner
        ON winner.connection_id=c.id AND winner.charge_date=?4 AND winner.observed_at=?5
          AND winner.billing_account_key IS ?6 AND winner.charges IS ?7
      WHERE c.id=?1 AND c.generation=?2 AND c.lease_token=?3 AND c.status<>'paused' AND c.provider_id='cloudflare'
        AND ${cloudflareReceiptLease('?4',automatic)}
        AND ?9<=?4||'T00:00:00.000Z' AND ?4||'T00:00:00.000Z'<?11 AND ?11<=?10
        AND NOT EXISTS (SELECT 1 FROM cloudflare_daily_billing_receipts later WHERE later.connection_id=c.id
          AND later.charge_date>=substr(?9,1,10) AND later.charge_date<substr(?5,1,10) AND later.observed_at>?5)
    )`;
  function candidates(verified:boolean) {
    const proof = "partition.value -> '$.proof'";
    const currency = "partition.value ->> '$.currency'";
    return `${context}, partitions AS MATERIALIZED (
        SELECT ${currency} AS currency, partition.value -> '$.samples' AS samples FROM receipt CROSS JOIN json_each(?8) partition
        ${verified ? 'WHERE '+cloudflareBudgetProofCurrent(proof,'receipt.id',currency) : ''}
      ), candidates AS MATERIALIZED (
        SELECT r.metric_id,r.currency,r.threshold,s.value ->> '$.amount' AS amount,s.value ->> '$.lastDayAmount' AS day_amount,
          s.value ->> '$.observedAt' AS observed_at,s.value ->> '$.alertId' AS alert_id,s.value ->> '$.recovered' AS recovered
        FROM partitions p CROSS JOIN json_each(p.samples) s JOIN budget_rules r ON r.connection_id=?1 AND r.resource_id='account'
          AND r.coverage='account' AND r.measurement='daily' AND r.currency=p.currency AND r.metric_id=s.value ->> '$.metricId'
          AND r.revision=s.value ->> '$.revision' AND r.threshold=s.value ->> '$.threshold'
        WHERE s.value ->> '$.amount' IS ${verified ? 'NOT NULL' : 'NULL'}
      )`;
  }
  const writes:D1PreparedStatement[] = [];
  if (hasGaps) {
    const missing = candidates(false);
    // Withdrawing evidence cancels delivery. Only a measured recovery closes this month's alert.
    writes.push(db.prepare(`${missing}
      DELETE FROM notification_outbox WHERE state='pending' AND threshold_alert_id IN (
        SELECT a.id FROM candidates v JOIN threshold_alerts a ON a.connection_id=?1 AND a.kind='budget_threshold'
          AND a.resource_id='account' AND a.metric_id=v.metric_id AND a.currency=v.currency AND a.threshold=v.threshold
          AND a.period_start=?9 AND a.period_end=?10 AND a.resolved_at IS NULL)`).bind(...args),
      db.prepare(`${missing} DELETE FROM budget_observations AS b WHERE b.connection_id=?1 AND b.resource_id='account'
        AND b.period_start=?9 AND b.period_end=?10
        AND EXISTS (SELECT 1 FROM candidates v WHERE b.metric_id=v.metric_id AND b.currency=v.currency)`).bind(...args));
  }
  if (hasAmounts) {
    const valid = candidates(true);
    writes.push(db.prepare(`${valid}
      INSERT INTO budget_observations (connection_id,resource_id,metric_id,currency,generation,coverage,measurement,period_start,
        period_end,amount,observed_at,point_value,point_period_start,point_period_end,point_provider_updated_at)
      SELECT ?1,'account',metric_id,currency,?2,'account','daily',?9,?10,amount,observed_at,day_amount,
        strftime('%Y-%m-%dT%H:%M:%fZ',?11,'-1 day'),?11,NULL FROM candidates WHERE true
      ON CONFLICT(connection_id,resource_id,metric_id,currency) DO UPDATE SET generation=excluded.generation,
        coverage=excluded.coverage,measurement=excluded.measurement,period_start=excluded.period_start,period_end=excluded.period_end,
        amount=excluded.amount,observed_at=excluded.observed_at,point_value=excluded.point_value,
        point_period_start=excluded.point_period_start,point_period_end=excluded.point_period_end,point_provider_updated_at=NULL`).bind(...args),
      db.prepare(`${valid} UPDATE threshold_alerts AS a SET
        amount=CASE WHEN a.period_end=?10 THEN v.amount ELSE a.amount END,
        resolved_at=CASE WHEN a.period_end<?10 OR v.recovered THEN ?5 END
        FROM candidates v WHERE a.connection_id=?1 AND a.kind='budget_threshold' AND a.resource_id='account'
          AND a.metric_id=v.metric_id AND a.currency=v.currency AND a.resolved_at IS NULL
          AND (a.period_end<?10 OR (a.period_start=?9 AND a.period_end=?10 AND a.threshold=v.threshold))`).bind(...args),
      db.prepare(`${valid}
        INSERT INTO threshold_alerts (id,connection_id,kind,resource_id,metric_id,currency,unit,amount,limit_value,
          threshold,period_start,period_end,created_at)
        SELECT alert_id,?1,'budget_threshold','account',metric_id,currency,'money',amount,threshold,
          threshold,?9,?10,?5 FROM candidates WHERE alert_id IS NOT NULL
        ON CONFLICT(connection_id,kind,resource_id,metric_id,currency,period_end,threshold) DO NOTHING`).bind(...args));
  }
  return writes;
}
