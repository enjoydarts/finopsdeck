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
import { measurementWindow } from './measurement-window.ts';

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
  /** Exclusive end of the actual represented by amount. */
  actualThrough?: string;
};

export type DashboardBudgetScope = {
  connectionId: string;
  currency?: string;
  metricId?: string;
  /** Inclusive civil dates in the connection's reporting time zone. */
  from?: string;
  to?: string;
};

type ScopedBudgetEmptyReason = 'no_rules' | 'currency_mismatch' | 'metric_mismatch' | 'period_mismatch';
export type DashboardBudgetReport = {rows: DashboardBudgetRow[]; more: boolean; scopedEmptyReason?: ScopedBudgetEmptyReason};

const previewLimit = 8;
const partialMonthPageLimit = 4;
const dayMs = 86_400_000;
const graceMs = new Map(providerCatalog.filter(provider => !provider.synthetic).flatMap(provider =>
  provider.jobs.filter(job => job.id === 'snapshot').map(job => [provider.id,2_000 * job.intervalSeconds] as const)));
const providers = JSON.stringify([...graceMs.keys()]);
const numericSku = `(r.metric_id='github.daily_net_cost' AND r.coverage='resource' AND r.currency='USD'
  AND r.resource_id GLOB 'organization-id/*/*')`;
const ledgerMetric = `(r.measurement='daily' AND (orgProof.billing_account_key IS NOT NULL OR ${numericSku}
  OR (r.coverage='account' AND r.resource_id='account' AND r.metric_id IN (${budgetDailyLedgerMetrics.map(metric => `'${metric}'`).join(',')}))))`;
type BudgetReading = Omit<DashboardBudgetRow,'amount'|'difference'|'state'|'periodStart'|'periodEnd'|'observedAt'|'actualThrough'> & {
  coverage: string;
  measurement: string;
  status: string;
  lastError: string | null;
  lastAttemptAt: number | null;
  currentCostAt: string | null;
  cachedAmount: string | null;
  cachedAt: string | null;
  dayEnd: string | null;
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

async function loadBudgetCandidates(db: D1Database, month: ReturnType<typeof utcCalendarMonth>, asOf: string,
  scope: DashboardBudgetScope | undefined, partialMonth: boolean, cursor: BudgetReading | undefined) {
  const selector = scope ? `AND r.connection_id = ?6 AND (?7 IS NULL OR r.currency = ?7) AND (?8 IS NULL OR r.metric_id = ?8)
    ${partialMonth ? "AND r.measurement = 'daily'" : ''}
    ${cursor ? 'AND (r.resource_id,r.metric_id,r.currency) > (?9,?10,?11)' : ''}` : '';
  const args: (string | number | null)[] = [month.periodStart,month.periodEnd,asOf,providers,previewLimit + (partialMonth ? 2 : 1)];
  if (scope) args.push(scope.connectionId,scope.currency ?? null,scope.metricId ?? null);
  if (cursor) args.push(cursor.resourceId,cursor.metricId,cursor.currency);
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
      WHERE c.provider_id IN (SELECT value FROM json_each(?4)) ${selector}
      ORDER BY r.connection_id, r.resource_id, r.metric_id, r.currency LIMIT ?5
    ), organization_budgets AS MATERIALIZED (
      SELECT p.connectionId,p.resourceId,d.start,CASE WHEN p.metricId='github.daily_net_cost'
        THEN ${skuAmount} ELSE ${organizationAmount} END AS amount
      FROM candidates p JOIN days d ON d.start<=p.pointStart
      WHERE p.organizationPayer IS NOT NULL AND p.snapshotAt IS NOT NULL
    )
    SELECT p.connectionId, p.connectionLabel, p.providerId, p.status, p.resourceId, p.metricId, p.currency, p.threshold, p.coverage, p.measurement,
      p.lastError, p.lastAttemptAt, p.currentCostAt, p.cachedAmount, p.cachedAt, p.verifiedLedger, p.snapshotAt,p.organizationPayer,p.sourceAccountKey,
      CASE WHEN p.measurement = 'daily' AND p.pointStart >= ?1 AND p.pointEnd <= ?2
        AND p.pointStart = strftime('%Y-%m-%dT00:00:00.000Z',p.pointStart,'+0 days')
        AND p.pointEnd = strftime('%Y-%m-%dT%H:%M:%fZ',p.pointStart,'+1 day') THEN p.pointEnd END AS dayEnd,
      CASE WHEN p.pointEnd = substr(p.snapshotAt,1,10) || 'T00:00:00.000Z'
        AND p.snapshotAt = strftime('%Y-%m-%dT%H:%M:%fZ',p.snapshotAt,'+0 seconds')
        THEN CASE WHEN p.organizationPayer IS NOT NULL THEN (
          SELECT json_group_array(o.amount ORDER BY o.start) FROM organization_budgets o
          WHERE o.connectionId=p.connectionId AND o.resourceId=p.resourceId
        ) ELSE (SELECT json_group_array(${dailyAmount}) FROM days d WHERE d.start<=p.pointStart) END END AS dailyAmounts
    FROM candidates p ORDER BY p.connectionId, p.resourceId, p.metricId, p.currency
  `).bind(...args).all<BudgetReading>();
  return results;
}

async function scopedBudgetEmptyReason(db: D1Database, scope: DashboardBudgetScope): Promise<ScopedBudgetEmptyReason> {
  const {results:[row]} = await db.prepare(`SELECT CASE
    WHEN NOT EXISTS (SELECT 1 FROM budget_rules r JOIN connections c ON c.id = r.connection_id
      WHERE r.connection_id = ?1 AND c.provider_id IN (SELECT value FROM json_each(?4))) THEN 'no_rules'
    WHEN ?2 IS NOT NULL AND NOT EXISTS (SELECT 1 FROM budget_rules WHERE connection_id = ?1 AND metric_id = ?2)
      THEN 'metric_mismatch'
    WHEN ?3 IS NOT NULL AND NOT EXISTS (SELECT 1 FROM budget_rules
      WHERE connection_id = ?1 AND (?2 IS NULL OR metric_id = ?2) AND currency = ?3) THEN 'currency_mismatch'
    ELSE 'period_mismatch' END AS reason`)
    .bind(scope.connectionId,scope.metricId ?? null,scope.currency ?? null,providers).all<{reason:ScopedBudgetEmptyReason}>();
  return row!.reason;
}

type Receipts = {
  cloudflare: Awaited<ReturnType<typeof loadCloudflareBudgetEvidence>> | null;
  vercel: Awaited<ReturnType<typeof loadVercelBudgetEvidence>> | null;
  moonshot: Awaited<ReturnType<typeof loadMoonshotBudgetEvidence>> | null;
};

function budgetPeriod(providerId: string, now: Date, month: ReturnType<typeof utcCalendarMonth>):
  Pick<DashboardBudgetRow,'periodStart'|'periodEnd'|'reportingTimeZone'> {
  if (providerId === 'vercel') {
    const {periodStart,periodEnd} = vercelBudgetMonth(now);
    return {periodStart,periodEnd,reportingTimeZone:'America/Los_Angeles'};
  }
  if (providerId === 'moonshot') {
    const {periodStart,periodEnd} = moonshotBudgetMonth(now);
    return {periodStart,periodEnd,reportingTimeZone:'Asia/Shanghai'};
  }
  return month;
}

function assessBudget(row: BudgetReading, now: Date, period: ReturnType<typeof budgetPeriod>, receipts: Receipts) {
  const {status,lastError,lastAttemptAt,currentCostAt,cachedAmount,cachedAt,verifiedLedger,snapshotAt,dailyAmounts,dayEnd,
    organizationPayer:_organizationPayer,sourceAccountKey,coverage:_coverage,measurement:_measurement,...rule} = row;
  const receiptBased = rule.providerId === 'cloudflare' || rule.providerId === 'vercel' || rule.providerId === 'moonshot';
  const cloudflareScope = usesCloudflareBudgetReceipts(row) ? receipts.cloudflare?.get(rule.connectionId) : undefined;
  const vercelScope = usesVercelBudgetReceipts(row) ? receipts.vercel?.get(rule.connectionId) : undefined;
  const moonshotScope = usesMoonshotBudgetReceipts(row) ? receipts.moonshot?.get(rule.connectionId) : undefined;
  const sameMoonshotAccount = !!moonshotScope && moonshotScope.payer === sourceAccountKey && moonshotScope.currency === rule.currency;
  const cloudflareAssessment = cloudflareScope?.assessments.get(cloudflareBudgetKey(rule.metricId, rule.currency));
  const vercelAssessment = vercelScope?.paused ? undefined : vercelScope?.assessment;
  const moonshotAssessment = sameMoonshotAccount && !moonshotScope.paused ? moonshotScope.assessment : null;
  const assessment = cloudflareAssessment ?? vercelAssessment ?? moonshotAssessment;
  const live = verifiedLedger === 1;
  const amount = receiptBased ? assessment?.amount ?? null : live ? totalDailyAmounts(dailyAmounts) : cachedAmount;
  const observedAt = receiptBased ? assessment?.observedAt ?? null : live ? amount === null ? null : snapshotAt : cachedAt;
  const currentReceipt = receiptBased
    ? cloudflareScope?.latestReceiptAt ?? vercelScope?.latestReceiptAt ?? (sameMoonshotAccount ? moonshotScope.latestReceiptAt : null)
    : snapshotAt ?? currentCostAt;
  // A cached daily assessment is anchored to its exact collected daily point. A monthly
  // assessment has a reporting bucket but carries no independent last covered day.
  const cacheDayEnd = cachedAt !== null && dayEnd === cachedAt.slice(0,10) + 'T00:00:00.000Z' ? dayEnd : null;
  const receiptDayEnd = cloudflareAssessment ? cloudflareScope!.through
    : vercelAssessment?.lastDay.periodEnd ?? moonshotAssessment?.lastDay.periodEnd ?? null;
  const through = amount === null ? null : receiptBased ? receiptDayEnd : live ? dayEnd : cacheDayEnd;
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
  const result: DashboardBudgetRow = {...rule,...period,state,observedAt,amount:state === 'ready' ? amount : null,
    difference:state === 'ready' && amount !== null ? subtractDecimal(rule.threshold,amount) : null};
  return {result,through};
}

function containsBudgetActuals(window: ReturnType<typeof measurementWindow>, period: ReturnType<typeof budgetPeriod>,
  through: string | null) {
  if (window === null || window.from !== undefined && window.from !== period.periodStart) return false;
  const end = window.to ?? period.periodEnd;
  return end === period.periodEnd || through !== null && through <= end && end < period.periodEnd;
}

export async function loadDashboardBudget(db: D1Database, {now,scope}: {now: Date; scope?: DashboardBudgetScope}): Promise<DashboardBudgetReport> {
  const asOf = now.toISOString();
  const month = utcCalendarMonth(asOf);
  // The native civil date is partial if its successor is still in the same calendar month.
  const partialMonth = !!scope?.to && new Date(Date.parse(scope.to) + dayMs).getUTCDate() !== 1;
  const maxPages = partialMonth ? partialMonthPageLimit : 1;
  const rows: DashboardBudgetRow[] = [];
  let cursor: BudgetReading | undefined;
  let considered = false;
  let overflow = false;
  const periods = new Map<string,ReturnType<typeof budgetPeriod>>();
  let window: ReturnType<typeof measurementWindow> | undefined;
  let cloudflare: ReturnType<typeof loadCloudflareBudgetEvidence> | undefined;
  let vercel: ReturnType<typeof loadVercelBudgetEvidence> | undefined;
  let moonshot: ReturnType<typeof loadMoonshotBudgetEvidence> | undefined;

  for (let page = 0; page < maxPages; page++) {
    const candidates = await loadBudgetCandidates(db,month,asOf,scope,partialMonth,cursor);
    const batch = candidates.slice(0,previewLimit+1);
    if (batch.length === 0) break;
    considered = true;
    const cloudflareConnections = [...new Set(batch.filter(usesCloudflareBudgetReceipts).map(row => row.connectionId))];
    const vercelConnections = [...new Set(batch.filter(usesVercelBudgetReceipts).map(row => row.connectionId))];
    const moonshotConnections = [...new Set(batch.filter(usesMoonshotBudgetReceipts).map(row => row.connectionId))];
    const [cloudflareReceipts,vercelReceipts,moonshotReceipts] = await Promise.all([
      cloudflareConnections.length ? cloudflare ??= loadCloudflareBudgetEvidence(db,now,cloudflareConnections) : null,
      vercelConnections.length ? vercel ??= loadVercelBudgetEvidence(db,now,vercelConnections) : null,
      moonshotConnections.length ? moonshot ??= loadMoonshotBudgetEvidence(db,now,moonshotConnections) : null
    ]);
    const receipts = {cloudflare:cloudflareReceipts,vercel:vercelReceipts,moonshot:moonshotReceipts};
    for (const row of batch) {
      let period = periods.get(row.providerId);
      if (period === undefined) {
        period = budgetPeriod(row.providerId,now,month);
        periods.set(row.providerId,period);
      }
      if (scope && window === undefined) {
        window = measurementWindow(scope.from ?? null,scope.to ?? null,period.reportingTimeZone ?? 'UTC');
      }
      const {result,through} = assessBudget(row,now,period,receipts);
      if (window !== undefined && !containsBudgetActuals(window,period,through)) continue;
      rows.push(scope && result.state === 'ready' && through !== null ? {...result,actualThrough:through} : result);
      if (rows.length > previewLimit) break;
    }
    if (rows.length > previewLimit || candidates.length === batch.length) break;
    // A rejected date candidate cannot consume a display slot. Walk a bounded number of
    // keyset pages, using one lookahead at the bound to signal unexplored rules.
    cursor = batch.at(-1);
    overflow = page+1 === maxPages;
  }
  // Stable sort keeps rule order within each group and never compares monetary values across currencies.
  const exceeded = (row: DashboardBudgetRow) => Number(row.difference?.startsWith('-') === true);
  rows.sort((a,b) => exceeded(b) - exceeded(a));
  const more = rows.length > previewLimit || overflow;
  const scopedEmptyReason = scope && rows.length === 0 && !more
    ? considered ? 'period_mismatch' : await scopedBudgetEmptyReason(db,scope) : undefined;
  return {rows:rows.slice(0,previewLimit),more,...(scopedEmptyReason && {scopedEmptyReason})};
}
