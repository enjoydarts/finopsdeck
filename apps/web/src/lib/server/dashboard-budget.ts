import { moonshotDailyCharge } from '../../../../../packages/providers/src/cost-mapping.ts';
import { loadMoonshotBudgetEvidence, moonshotBudgetMonth } from './moonshot-budget-evidence.ts';
import { budgetDailyLedgerAmount, budgetDailyLedgerMetrics, githubOrganizationBudgetDailyAmount, githubOrganizationSkuAccount, githubOrganizationSkuBudgetDailyAmount } from './budget-daily-evidence.ts';
import { cloudflareBudgetKey, isCloudflareBudgetMetric, loadCloudflareBudgetEvidence } from './cloudflare-budget-evidence.ts';
import { githubPersonalAbsence, githubPersonalMeteredMetric } from './github-cost-coverage.ts';
import { verifiedGitHubOrganizationAmount } from './github-organization-cost-coverage.ts';
import { vercelBilledMetric } from './vercel-billing-coverage.ts';
import { loadVercelBudgetEvidence, vercelBudgetMonth } from './vercel-budget-evidence.ts';
import { utcCalendarMonth } from '../../../../../packages/plugin-sdk/src/time.ts';
import { addDecimal, subtractDecimal } from '../../../../../packages/pricing/src/decimal.ts';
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
  reportingTimeZone?: 'America/Los_Angeles' | 'Asia/Shanghai';
  observedAt: string | null;
};

export type DashboardBudgetReport = {rows: DashboardBudgetRow[]; more: boolean};

const previewLimit = 8;
const graceMs = new Map(providerCatalog.filter(provider => !provider.synthetic).flatMap(provider =>
  provider.jobs.filter(job => job.id === 'snapshot').map(job => [provider.id,2_000 * job.intervalSeconds] as const)));
const providers = JSON.stringify([...graceMs.keys()]);
const numericSku = `(r.metric_id='github.daily_net_cost' AND r.coverage='resource' AND r.currency='USD'
  AND r.resource_id GLOB 'organization-id/*/*')`;
const ledgerMetric = `(r.measurement='daily' AND (orgProof.billing_account_key IS NOT NULL OR ${numericSku}
  OR (r.coverage='account' AND r.resource_id='account' AND r.metric_id IN (${budgetDailyLedgerMetrics.map(metric => `'${metric}'`).join(',')}))))`;
type BudgetReading = Omit<DashboardBudgetRow,'amount'|'difference'|'state'|'periodStart'|'periodEnd'|'observedAt'> & {
  coverage: string;
  measurement: string;
  status: string;
  lastError: string | null;
  lastAttemptAt: number | null;
  currentCostAt: string | null;
  cachedAmount: string | null;
  cachedAt: string | null;
  verifiedLedger: number;
  snapshotAt: string | null;
  dailyAmounts: string | null;
  organizationPayer:string|null;
  sourceAccountKey:string|null;
};

function totalDailyAmounts(days: string | null): string | null {
  if (days === null) return null;
  const amounts = JSON.parse(days) as (string | null)[];
  if (!amounts.length) return null;
  let total = '0';
  for (const amount of amounts) {
    if (amount === null) return null;
    total = addDecimal(total,amount);
  }
  return total;
}

function usesCloudflareBudgetReceipts(row: BudgetReading) {
  return row.providerId === 'cloudflare' && row.status !== 'paused' && row.resourceId === 'account' &&
    row.coverage === 'account' && row.measurement === 'daily' && isCloudflareBudgetMetric(row.metricId);
}

function usesVercelBudgetReceipts(row: BudgetReading) {
  return row.providerId === 'vercel' && row.status !== 'paused' && row.resourceId === 'account' &&
    row.coverage === 'account' && row.measurement === 'daily' && row.metricId === vercelBilledMetric && row.currency === 'USD';
}

function usesMoonshotBudgetReceipts(row: BudgetReading) {
  return row.providerId === 'moonshot' && row.status !== 'paused' && row.resourceId === 'account' &&
    row.coverage === 'account' && row.measurement === 'daily' && row.metricId === moonshotDailyCharge && !!row.sourceAccountKey;
}

export async function loadDashboardBudget(db: D1Database, {now}: {now: Date}): Promise<DashboardBudgetReport> {
  const asOf = now.toISOString();
  const month = utcCalendarMonth(asOf);
  const day = {metricId:'p.metricId',connectionId:'p.connectionId',currency:'p.currency',start:'d.start',end:'d.end',asOf:'?3'};
  const dailyAmount = budgetDailyLedgerAmount(day);
  const organizationAmount = githubOrganizationBudgetDailyAmount(day,'p.organizationPayer');
  const skuAmount = githubOrganizationSkuBudgetDailyAmount(day,'p.organizationPayer','p.resourceId');
  // The same-generation assessment establishes that the saved rule has been collected.
  // An OpenRouter backfill can move metric_current forward without refreshing the snapshot.
  // A GitHub peer can withdraw any constituent day, including when an older receipt commits late.
  const {results} = await db.prepare(`
    WITH RECURSIVE days(start,end) AS (
      VALUES (?1,strftime('%Y-%m-%dT%H:%M:%fZ',?1,'+1 day'))
      UNION ALL
      SELECT end,strftime('%Y-%m-%dT%H:%M:%fZ',end,'+1 day') FROM days WHERE end < ?2
      LIMIT 31
    ), candidates AS MATERIALIZED (
      SELECT r.connection_id AS connectionId, c.label AS connectionLabel, c.provider_id AS providerId, c.status,
        r.resource_id AS resourceId, r.metric_id AS metricId, r.currency, r.threshold, r.coverage, r.measurement,
        r.source_account_key AS sourceAccountKey, c.last_error AS lastError, c.last_attempt_at AS lastAttemptAt,
        CASE WHEN NOT (${ledgerMetric}) OR m.observed_at = c.last_collected_at THEN m.observed_at END AS currentCostAt,
        a.amount AS cachedAmount, a.observed_at AS cachedAt, m.period_start AS pointStart, m.period_end AS pointEnd,
        ${ledgerMetric} AS verifiedLedger,orgProof.billing_account_key AS organizationPayer,
        CASE WHEN ${ledgerMetric} AND a.observed_at <= m.observed_at
          AND m.period_start >= ?1 AND m.period_start < ?2
          AND m.period_start = strftime('%Y-%m-%dT00:00:00.000Z',m.period_start,'+0 days')
          AND m.period_end = strftime('%Y-%m-%dT%H:%M:%fZ',m.period_start,'+1 day')
          THEN CASE WHEN c.last_collected_at BETWEEN a.observed_at AND m.observed_at
            AND (c.last_collected_at = m.observed_at OR EXISTS (
              SELECT 1 FROM observations snapshot INDEXED BY observations_snapshot_period WHERE snapshot.connection_id = m.connection_id
                AND snapshot.resource_id = m.resource_id AND snapshot.metric_id = m.metric_id AND snapshot.currency = m.currency
                AND snapshot.observed_at = c.last_collected_at AND snapshot.period_start = m.period_start AND snapshot.period_end = m.period_end
                AND snapshot.source = 'api' AND snapshot.kind = 'cost' AND snapshot.unit = 'money'
                AND snapshot.coverage = r.coverage AND snapshot.quality = 'actual' AND snapshot.completeness = 'complete'
            )) THEN c.last_collected_at
            WHEN m.period_start = a.point_period_start AND m.period_end = a.point_period_end THEN a.observed_at END
          END AS snapshotAt
      FROM budget_rules r CROSS JOIN connections c ON c.id = r.connection_id
      LEFT JOIN metric_current m ON m.connection_id = r.connection_id AND m.resource_id = r.resource_id
        AND c.provider_id NOT IN ('cloudflare','vercel','moonshot')
        AND m.metric_id = r.metric_id AND m.currency = r.currency AND m.coverage = r.coverage AND c.status <> 'paused' AND m.observed_at <= ?3
        AND m.source = 'api' AND m.kind = 'cost' AND m.unit = 'money' AND m.quality = 'actual' AND m.completeness = 'complete'
      LEFT JOIN cost_records orgProof ON orgProof.connection_id=m.connection_id
        AND orgProof.source_record_key=json_array('${githubPersonalMeteredMetric}',CASE
          WHEN m.metric_id='${githubPersonalMeteredMetric}' AND m.coverage='account' THEN m.resource_id
          WHEN m.metric_id='github.daily_net_cost' AND m.coverage='resource'
            AND (m.resource_id GLOB 'organization-id/*/*' OR m.resource_id GLOB 'organization/*/*') THEN ${githubOrganizationSkuAccount('m.resource_id')}
          END,m.currency,m.period_start,m.period_end)
        AND (${verifiedGitHubOrganizationAmount('orgProof')})
      LEFT JOIN budget_observations a ON a.connection_id = m.connection_id AND a.resource_id = m.resource_id
        AND a.metric_id = m.metric_id AND a.currency = m.currency AND a.coverage = m.coverage AND a.measurement = r.measurement
        AND a.generation = c.generation AND a.observed_at <= ?3
        AND (${ledgerMetric} OR (a.period_start = ?1 AND a.period_end = ?2 AND a.observed_at >= ?1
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
                    AND day.completeness = 'complete' AND day.observed_at > absent.observed_at AND day.observed_at < a.observed_at)))))))
      WHERE c.provider_id IN (SELECT value FROM json_each(?4))
      ORDER BY r.connection_id, r.resource_id, r.metric_id, r.currency LIMIT ?5
    ), organization_budgets AS MATERIALIZED (
      SELECT p.connectionId,p.resourceId,d.start,CASE WHEN p.metricId='github.daily_net_cost'
        THEN ${skuAmount} ELSE ${organizationAmount} END AS amount
      FROM candidates p JOIN days d ON d.start<=p.pointStart
      WHERE p.organizationPayer IS NOT NULL AND p.snapshotAt IS NOT NULL
    )
    SELECT p.connectionId, p.connectionLabel, p.providerId, p.status, p.resourceId, p.metricId, p.currency, p.threshold, p.coverage, p.measurement,
      p.lastError, p.lastAttemptAt, p.currentCostAt, p.cachedAmount, p.cachedAt, p.verifiedLedger, p.snapshotAt,p.organizationPayer,p.sourceAccountKey,
      CASE WHEN p.pointEnd = substr(p.snapshotAt,1,10) || 'T00:00:00.000Z'
        AND p.snapshotAt = strftime('%Y-%m-%dT%H:%M:%fZ',p.snapshotAt,'+0 seconds')
        THEN CASE WHEN p.organizationPayer IS NOT NULL THEN (
          SELECT json_group_array(o.amount ORDER BY o.start) FROM organization_budgets o
          WHERE o.connectionId=p.connectionId AND o.resourceId=p.resourceId
        ) ELSE (SELECT json_group_array(${dailyAmount}) FROM days d WHERE d.start<=p.pointStart) END END AS dailyAmounts
    FROM candidates p ORDER BY p.connectionId, p.resourceId, p.metricId, p.currency
  `).bind(month.periodStart,month.periodEnd,asOf,providers,previewLimit + 1).all<BudgetReading>();
  const cloudflareConnections = [...new Set(results.filter(usesCloudflareBudgetReceipts).map(row => row.connectionId))];
  const vercelConnections = [...new Set(results.filter(usesVercelBudgetReceipts).map(row => row.connectionId))];
  const moonshotConnections = [...new Set(results.filter(usesMoonshotBudgetReceipts).map(row => row.connectionId))];
  const [cloudflare, vercel, moonshot] = await Promise.all([
    cloudflareConnections.length ? loadCloudflareBudgetEvidence(db, now, cloudflareConnections) : null,
    vercelConnections.length ? loadVercelBudgetEvidence(db, now, vercelConnections) : null,
    moonshotConnections.length ? loadMoonshotBudgetEvidence(db, now, moonshotConnections) : null
  ]);
  const pacificMonth = results.some(row => row.providerId === 'vercel') ? vercelBudgetMonth(now) : null;
  const shanghaiMonth = results.some(row => row.providerId === 'moonshot') ? moonshotBudgetMonth(now) : null;
  const rows = results.map((row): DashboardBudgetRow => {
    const {status,lastError,lastAttemptAt,currentCostAt,cachedAmount,cachedAt,verifiedLedger,snapshotAt,dailyAmounts,
      organizationPayer:_organizationPayer,sourceAccountKey,coverage:_coverage,measurement:_measurement,...rule} = row;
    const receiptBased = rule.providerId === 'cloudflare' || rule.providerId === 'vercel' || rule.providerId === 'moonshot';
    const cloudflareScope = usesCloudflareBudgetReceipts(row) ? cloudflare?.get(rule.connectionId) : undefined;
    const vercelScope = usesVercelBudgetReceipts(row) ? vercel?.get(rule.connectionId) : undefined;
    const moonshotScope = usesMoonshotBudgetReceipts(row) ? moonshot?.get(rule.connectionId) : undefined;
    const sameMoonshotAccount = !!moonshotScope && moonshotScope.payer === sourceAccountKey && moonshotScope.currency === rule.currency;
    const assessment = cloudflareScope?.assessments.get(cloudflareBudgetKey(rule.metricId, rule.currency)) ??
      (vercelScope?.paused ? undefined : vercelScope?.assessment) ??
      (sameMoonshotAccount && !moonshotScope.paused ? moonshotScope.assessment : null);
    const live = verifiedLedger === 1;
    const amount = receiptBased ? assessment?.amount ?? null : live ? totalDailyAmounts(dailyAmounts) : cachedAmount;
    const observedAt = receiptBased ? assessment?.observedAt ?? null : live ? amount === null ? null : snapshotAt : cachedAt;
    const currentReceipt = receiptBased
      ? cloudflareScope?.latestReceiptAt ?? vercelScope?.latestReceiptAt ?? (sameMoonshotAccount ? moonshotScope.latestReceiptAt : null)
      : snapshotAt ?? currentCostAt;
    const period = rule.providerId === 'vercel' && pacificMonth
      ? {periodStart: pacificMonth.periodStart, periodEnd: pacificMonth.periodEnd, reportingTimeZone: 'America/Los_Angeles' as const}
      : rule.providerId === 'moonshot' && shanghaiMonth
        ? {periodStart:shanghaiMonth.periodStart,periodEnd:shanghaiMonth.periodEnd,reportingTimeZone:'Asia/Shanghai' as const}
        : month;
    let state: DashboardBudgetRow['state'] = 'waiting';
    if (status === 'paused' || vercelScope?.paused || moonshotScope?.paused) state = 'paused';
    // A partial snapshot can successfully measure this cost while an unrelated API fails.
    else if ((status === 'partial' || status === 'pending') && lastError &&
      (lastAttemptAt === null || (lastAttemptAt <= now.getTime() &&
        (currentReceipt === null || Date.parse(currentReceipt) < lastAttemptAt)))) {
      state = 'collection_error';
    }
    else if (observedAt !== null && amount !== null) {
      // Receipt-based coverage follows each provider's closed-day cutoff.
      state = !receiptBased && now.getTime() - Date.parse(observedAt) >= graceMs.get(rule.providerId)! ? 'stale' : 'ready';
    }
    return {...rule,...period,state,observedAt,amount:state === 'ready' ? amount : null,
      difference:state === 'ready' && amount !== null ? subtractDecimal(rule.threshold,amount) : null};
  });
  // Stable sort keeps rule order within each group and never compares monetary values across currencies.
  const exceeded = (row: DashboardBudgetRow) => Number(row.difference?.startsWith('-') === true);
  rows.sort((a,b) => exceeded(b) - exceeded(a));
  return {rows:rows.slice(0,previewLimit),more:results.length > previewLimit};
}
