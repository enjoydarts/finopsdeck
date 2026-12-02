import { evaluateDailyCostAnomaly, type DailyCostAnomaly } from '../../../../../packages/pricing/src/index.ts';
import { anthropicAnalyticsCostRef } from '../../../../../packages/providers/src/cost-mapping.ts';
import { defaultCostAnomalyThresholds } from './cost-anomaly-thresholds.ts';

const dayMs = 86_400_000;

interface LedgerReading {
  accountCount: number;
  connectionId: string | null;
  connectionLabel: string | null;
  date: string | null;
  amount: string | null;
  minimumAbsoluteIncrease: string | null;
  minimumRelativeIncreaseBps: number | null;
}

type CostAnomalyReport =
  | {state:'no_connection' | 'ambiguous_scope';date:string}
  | {state:'assessed';date:string;connectionId:string;connectionLabel:string;assessment:DailyCostAnomaly};

export async function loadCurrentCostAnomalies(db: D1Database, now = new Date(), observedThrough = now.toISOString()): Promise<CostAnomalyReport> {
  const today = Math.floor(now.getTime() / dayMs) * dayMs;
  const closedDay = new Date(today - dayMs).toISOString();
  const from = new Date(today - 29 * dayMs).toISOString();
  const to = new Date(today).toISOString();
  const date = closedDay.slice(0,10);
  // The Anthropic report has no stable organization identifier. More than one saved connection
  // could overlap, so withhold the assessment until the account scope is unambiguous.
  const {results} = await db.prepare(`
    WITH accounts AS (SELECT id,label FROM connections WHERE provider_id = 'anthropic' ORDER BY id LIMIT 2),
    scope AS (SELECT count(*) AS count,MIN(id) AS id FROM accounts),
    revisions AS (
      SELECT substr(m.charge_period_start,1,10) AS date,
        CASE WHEN m.source_ref = ? AND m.completeness = 'complete'
          AND m.source_revision BETWEEN m.charge_period_end AND m.observed_at AND m.billed_cost IS NULL THEN m.reported_cost END AS amount,
        ROW_NUMBER() OVER (PARTITION BY m.charge_period_start
          ORDER BY COALESCE(m.source_revision,m.observed_at) DESC,m.observed_at DESC,m.source_record_key) AS revision
      FROM scope s CROSS JOIN cost_records m INDEXED BY cost_records_scope
      WHERE s.count = 1 AND m.connection_id = s.id AND m.metric_id = 'anthropic.daily_cost' AND m.mapping_version = 'anthropic/1'
        AND m.source_type = 'provider_api' AND m.grain = 'daily' AND m.scope = 'account'
        AND m.resource_id IS NULL AND m.billing_currency = 'USD' AND m.reported_cost IS NOT NULL
        AND m.observed_at BETWEEN ? AND ? AND m.charge_period_start >= ? AND m.charge_period_start < ?
        AND substr(m.charge_period_start,11) = 'T00:00:00.000Z'
        AND m.charge_period_end = strftime('%Y-%m-%dT%H:%M:%fZ',m.charge_period_start,'+1 day')
        AND m.charge_period_end <= m.observed_at
    )
    SELECT s.count AS accountCount,a.id AS connectionId,a.label AS connectionLabel,r.date,r.amount,
      t.minimum_absolute_increase AS minimumAbsoluteIncrease,t.minimum_relative_increase_bps AS minimumRelativeIncreaseBps
    FROM scope s LEFT JOIN accounts a ON a.id = s.id AND s.count = 1
      LEFT JOIN revisions r ON r.revision = 1
      LEFT JOIN cost_anomaly_thresholds t ON t.currency = 'USD' AND s.count = 1
    ORDER BY r.date
  `).bind(anthropicAnalyticsCostRef,from,observedThrough,from,to).all<LedgerReading>();
  const account = results[0]!;
  if (account.accountCount === 0) return {state:'no_connection',date};
  if (account.accountCount !== 1) return {state:'ambiguous_scope',date};

  const assessment = evaluateDailyCostAnomaly({
    date,currency:'USD',
    minimumAbsoluteIncrease:account.minimumAbsoluteIncrease ?? defaultCostAnomalyThresholds.minimumAbsoluteIncrease,
    minimumRelativeIncreaseBps:account.minimumRelativeIncreaseBps ?? defaultCostAnomalyThresholds.minimumRelativeIncreaseBps,
    samples:results.flatMap(reading => reading.date === null ? [] : [{date:reading.date,amount:reading.amount}])
  });
  return {state:'assessed',date,connectionId:account.connectionId!,connectionLabel:account.connectionLabel!,assessment};
}
