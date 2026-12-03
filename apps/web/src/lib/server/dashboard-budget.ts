import { githubPersonalAbsence, githubPersonalMeteredMetric } from './github-cost-coverage.ts';
import { utcCalendarMonth } from '../../../../../packages/plugin-sdk/src/time.ts';
import { subtractDecimal } from '../../../../../packages/pricing/src/decimal.ts';
import { providerCatalog } from '../../../../../packages/providers/src/catalog.ts';

export type DashboardBudgetRow = {
  connectionId: string;
  connectionLabel: string;
  providerId: string;
  resourceId: string;
  metricId: string;
  currency: string;
  threshold: string;
  amount: string | null;
  difference: string | null;
  state: 'ready' | 'waiting' | 'stale' | 'paused' | 'collection_error';
  periodStart: string;
  periodEnd: string;
  observedAt: string | null;
};

export type DashboardBudgetReport = {rows: DashboardBudgetRow[]; more: boolean};

const previewLimit = 8;
const graceMs = new Map(providerCatalog.filter(provider => !provider.synthetic).flatMap(provider =>
  provider.jobs.filter(job => job.id === 'snapshot').map(job => [provider.id,2_000 * job.intervalSeconds] as const)));
const providers = JSON.stringify([...graceMs.keys()]);
type BudgetReading = Omit<DashboardBudgetRow,'difference'|'state'|'periodStart'|'periodEnd'> & {
  status: string; lastError: string | null; lastAttemptAt: number | null; currentCostAt: string | null
};

export async function loadDashboardBudget(db: D1Database, {now}: {now: Date}): Promise<DashboardBudgetReport> {
  const asOf = now.toISOString();
  const month = utcCalendarMonth(asOf);
  // The cached daily budget includes all earlier days in its month. A peer can withdraw a constituent day
  // after assessment, including when an older receipt commits late.
  const {results} = await db.prepare(`
    SELECT r.connection_id AS connectionId, c.label AS connectionLabel, c.provider_id AS providerId, c.status,
      r.resource_id AS resourceId, r.metric_id AS metricId, r.currency, r.threshold,
      c.last_error AS lastError, c.last_attempt_at AS lastAttemptAt, m.observed_at AS currentCostAt,
      a.amount, a.observed_at AS observedAt
    FROM budget_rules r CROSS JOIN connections c ON c.id = r.connection_id
    LEFT JOIN metric_current m ON m.connection_id = r.connection_id AND m.resource_id = r.resource_id
      AND m.metric_id = r.metric_id AND m.currency = r.currency AND m.coverage = r.coverage AND c.status <> 'paused' AND m.observed_at <= ?3
      AND m.source = 'api' AND m.kind = 'cost' AND m.unit = 'money' AND m.quality = 'actual' AND m.completeness = 'complete'
    LEFT JOIN budget_observations a ON a.connection_id = m.connection_id AND a.resource_id = m.resource_id
      AND a.metric_id = m.metric_id AND a.currency = m.currency AND a.coverage = m.coverage AND a.measurement = r.measurement
      AND a.generation = c.generation AND a.period_start = ?1 AND a.period_end = ?2 AND a.observed_at BETWEEN ?1 AND ?3
      AND m.observed_at = a.observed_at AND m.value = a.point_value AND m.period_start = a.point_period_start
      AND m.period_end = a.point_period_end AND m.provider_updated_at IS a.point_provider_updated_at
      AND (m.metric_id <> '${githubPersonalMeteredMetric}' OR m.resource_id NOT GLOB 'user/*' OR m.coverage <> 'account' OR m.currency <> 'USD' OR NOT EXISTS (
        SELECT 1 FROM cost_records absent WHERE ${githubPersonalAbsence('absent')}
          AND absent.resource_id = m.resource_id AND absent.charge_period_start BETWEEN a.period_start AND a.point_period_start
          AND absent.charge_period_end = strftime('%Y-%m-%dT%H:%M:%fZ',absent.charge_period_start,'+1 day')
          AND absent.observed_at <= ?3 AND (absent.observed_at >= a.observed_at OR
            (absent.charge_period_start < a.point_period_start AND NOT EXISTS (
              SELECT 1 FROM observations day WHERE day.connection_id = m.connection_id AND day.resource_id = m.resource_id
                AND day.metric_id = m.metric_id AND day.currency = m.currency AND day.coverage = m.coverage
                AND day.period_start = absent.charge_period_start AND day.period_end = absent.charge_period_end
                AND day.kind = 'cost' AND day.unit = 'money' AND day.source = 'api' AND day.quality = 'actual'
                AND day.completeness = 'complete' AND day.observed_at > absent.observed_at AND day.observed_at < a.observed_at)))))
    WHERE c.provider_id IN (SELECT value FROM json_each(?4))
    ORDER BY r.connection_id, r.resource_id, r.metric_id, r.currency LIMIT ?5
  `).bind(month.periodStart,month.periodEnd,asOf,providers,previewLimit + 1).all<BudgetReading>();
  const rows = results.map(({status,lastError,lastAttemptAt,currentCostAt,amount,observedAt,...rule}): DashboardBudgetRow => {
    let state: DashboardBudgetRow['state'] = 'waiting';
    if (status === 'paused') state = 'paused';
    // A partial snapshot can successfully measure this cost while an unrelated API fails.
    else if ((status === 'partial' || status === 'pending') && lastError &&
      (lastAttemptAt === null || (lastAttemptAt <= now.getTime() &&
        (currentCostAt === null || Date.parse(currentCostAt) < lastAttemptAt)))) {
      state = 'collection_error';
    }
    else if (observedAt !== null && amount !== null) {
      state = now.getTime() - Date.parse(observedAt) >= graceMs.get(rule.providerId)! ? 'stale' : 'ready';
    }
    return {...rule,...month,state,observedAt,amount:state === 'ready' ? amount : null,
      difference:state === 'ready' && amount !== null ? subtractDecimal(rule.threshold,amount) : null};
  });
  // Stable sort keeps rule order within each group and never compares monetary values across currencies.
  const exceeded = (row: DashboardBudgetRow) => Number(row.difference?.startsWith('-') === true);
  rows.sort((a,b) => exceeded(b) - exceeded(a));
  return {rows:rows.slice(0,previewLimit),more:results.length > previewLimit};
}
