import { forecastRatio, formatDecimal } from '../../../../../packages/pricing/src/decimal.ts';
import { aimlapiWalletCharge } from '../../../../../packages/providers/src/cost-mapping.ts';
import type { Money } from '../../../../../packages/pricing/src/index.ts';
import type { CollectionPage } from '../../../../../packages/plugin-sdk/src/types.ts';
import { moonshotDailyPeriod } from '../../../../../packages/plugin-sdk/src/ai-account-reads.ts';
import { uncontradictedMoonshotBill } from './moonshot-bill-coverage.ts';
import { activeMoonshotWalletReceipt, moonshotAdminWalletMetric } from './moonshot-wallet-visibility.ts';
import { activeOpenRouterLedgerDay, openRouterActivityMetric, openRouterActivitySourceRef } from './openrouter-activity-evidence.ts';
import { aimlapiWalletMetric, aimlapiWalletBalanceSource, aimlapiWalletDebitSource, aimlapiWalletTransactionsSourceRef } from './aimlapi-wallet-receipts.ts';

const sourceRef = 'https://matmul.cloud/docs/api#billing';
const debitMetric = 'matmul_cloud.daily_posted_usage_cost';
const moonshotDebitMetric = 'moonshot.daily_billed_fee';
const moonshotBillRef = (currency:'USD'|'CNY') => 'https://platform.kimi.' + (currency === 'CNY' ? 'com' : 'ai') + '/docs/admin-api/billing-daily-bills';
const openRouterBalanceMetric = 'openrouter.remaining_credits';
export const balanceForecastProviders = ['matmul_cloud','moonshot','openrouter','aimlapi'] as const;
const walletDefinitions = {
  matmul_cloud: { metricId: 'matmul_cloud.credit_balance', method: 'posted_usage_no_funding', sourceRef },
  moonshot: { metricId: moonshotAdminWalletMetric, method: 'daily_bill_usage_no_funding', sourceRef: moonshotBillRef('USD') },
  openrouter: { metricId: openRouterBalanceMetric, method: 'daily_credit_usage_no_funding', sourceRef: openRouterActivitySourceRef },
  aimlapi: { metricId: aimlapiWalletMetric, method: 'posted_usage_no_funding', sourceRef: aimlapiWalletTransactionsSourceRef }
} as const;
type WalletDefinition = typeof walletDefinitions[typeof balanceForecastProviders[number]];

const sampleDays = 7;
const dayMs = 86_400_000;
const horizonMs = 365n * BigInt(dayMs);
const walletLimit = 100;
// Withhold the projection after two missed hourly refreshes.
const maxAgeMs = 2 * 60 * 60 * 1000;
const walletAmountPattern = /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/;
const maxAmountLength = 256;

/** A complete empty reread invalidates the one existing cost revision for its posting date. */
export function matmulEmptyDayWrites(
  db: D1Database, job: { connectionId: string; generation: number; leaseToken: string; historyDate?: string },
  page: Pick<CollectionPage, 'withdrawnCosts'>
): D1PreparedStatement[] {
  const omission = page.withdrawnCosts?.find(cost => cost.metricId === debitMetric && cost.resourceId === 'account');
  if (!omission?.reportedDate || (job.historyDate !== undefined && job.historyDate !== omission.reportedDate)) return [];
  const { reportedDate, observedAt } = omission;
  const dayStart = Date.parse(reportedDate + 'T00:00:00.000Z');
  const receipt = Date.parse(observedAt);
  if (!Number.isFinite(dayStart) || !Number.isFinite(receipt) || new Date(dayStart).toISOString().slice(0, 10) !== reportedDate ||
    new Date(receipt).toISOString() !== observedAt || dayStart + dayMs > receipt) return [];
  const historyGuard = job.historyDate === undefined ? '' : `AND EXISTS (SELECT 1 FROM connection_backfills h
    WHERE h.connection_id = r.connection_id AND h.status = 'pending' AND h.next_date = ?)`;
  // Keep the receipt in the same primary-key row used by costRecordWrites. A strictly newer
  // nonempty ledger read (including a cash-only day with an explicit zero) can replace it.
  return [db.prepare(`UPDATE cost_records AS r SET reported_cost = NULL, mapping_version = 'matmul_cloud/empty_posting_day', observed_at = ?
    WHERE r.connection_id = ? AND r.source_record_key = ? AND r.metric_id = ? AND r.reported_date = ?
      AND r.mapping_version IN ('matmul_cloud/1','matmul_cloud/empty_posting_day') AND r.source_ref = ? AND r.source_type = 'provider_api'
      AND r.scope = 'account' AND r.resource_id IS NULL AND r.billing_currency = 'USD' AND r.source_revision IS NULL
      AND (r.observed_at < ? OR (r.observed_at = ? AND r.reported_cost IS NOT NULL))
      AND EXISTS (SELECT 1 FROM connections c WHERE c.id = r.connection_id AND c.provider_id = 'matmul_cloud'
        AND c.generation = ? AND c.lease_token = ? AND c.status <> 'paused') ${historyGuard}`)
    .bind(observedAt, job.connectionId, JSON.stringify([debitMetric, 'account', reportedDate]), debitMetric, reportedDate, sourceRef,
      observedAt, observedAt, job.generation, job.leaseToken, ...(job.historyDate === undefined ? [] : [job.historyDate]))];
}

export const balanceForecastReasons = [
  'projected', 'connection_unavailable', 'missing_balance', 'stale_balance', 'freeze_unknown',
  'frozen', 'nonpositive_balance', 'incomplete_history', 'no_drain', 'beyond_horizon', 'inconsistent_credits'
] as const;

export interface BalanceForecastRow {
  connectionId: string;
  connectionLabel: string;
  providerId: typeof balanceForecastProviders[number];
  resourceId: 'account';
  metricId: WalletDefinition['metricId'];
  currency: 'USD' | 'CNY';
  sourceRef: string;
  method: WalletDefinition['method'];
  reason: typeof balanceForecastReasons[number];
  autoTopUpEnabled?: boolean;
  balance: Money | null;
  observedAt: string | null;
  /** Provider dates, start inclusive and end exclusive. */
  sampleStart: string | null;
  sampleEnd: string | null;
  sampleTimeZone: 'UTC' | 'Asia/Shanghai';
  observedDays: number;
  averageDailyDebit: Money | null;
  exhaustionAt: string | null;
  scenarioRange: { earliestAt: string | null; latestAt: string | null } | null;
  backtest: { date: string; absoluteError: Money } | null;
}

interface Sample {
  connectionId: string;
  connectionLabel: string;
  providerId: BalanceForecastRow['providerId'];
  currency: BalanceForecastRow['currency'];
  status: string;
  lastCollectedAt: string | null;
  receiptCollectedAt: string | null;
  autoTopUpEnabled: number | null;
  billingReady: number;
  ledgerReady: number;
  unrelatedFailure: number;
  lastAttemptAt: number | null;
  balance: string | null;
  purchased: string | null;
  used: string | null;
  frozen: string | null;
  observedAt: string | null;
  postingDate: string | null;
  windowEnd: string | null;
  backtestCutoff: string | null;
  amount: string | null;
  ledgerObservedAt: string | null;
}

function validWalletAmount(value: unknown): value is string {
  return typeof value === 'string' && value.length <= maxAmountLength && walletAmountPattern.test(value);
}

function fractionDigits(value: string | null) {
  if (!validWalletAmount(value)) return 0;
  const decimal = value.indexOf('.');
  return decimal < 0 ? 0 : value.length - decimal - 1;
}

function minorUnits(value: string | null, precision: number): bigint | null {
  if (!validWalletAmount(value)) return null;
  const [whole, fraction = ''] = value.split('.');
  return fraction.length <= precision ? BigInt(whole + fraction.padEnd(precision, '0')) : null;
}

// First millisecond at or after exhaustion, using the unrounded seven-day total.
function depletion(observedMs: number, balance: bigint, debit: bigint, days = 1) {
  if (debit === 0n) return null;
  const numerator = balance * BigInt(days * dayMs);
  if (numerator > debit * horizonMs) return null;
  return new Date(observedMs + Number((numerator + debit - 1n) / debit)).toISOString();
}

function forecast(samples: Sample[], now: Date): BalanceForecastRow {
  const wallet = samples[0]!;
  const definition = walletDefinitions[wallet.providerId];
  const moonshot = wallet.providerId === 'moonshot';
  const openRouter = wallet.providerId === 'openrouter';
  const aimlapi = wallet.providerId === 'aimlapi';
  const variablePrecision = openRouter || aimlapi;
  const precision = variablePrecision
    ? Math.max(...[wallet.balance,wallet.purchased,wallet.used,...samples.map(sample => sample.amount)].map(fractionDigits))
    : moonshot ? 5 : 2;
  const balance = minorUnits(wallet.balance,precision);
  // Keep two extra digits for a recurring variable-precision average so even the smallest debit stays visible.
  const amount = (units:bigint,days=1):Money => ({amount:forecastRatio(formatDecimal(units,precision),1,days,variablePrecision ? 2 : 0),
    currency:wallet.currency});
  const observedMs = Date.parse(wallet.observedAt ?? '');
  const observedAt = Number.isFinite(observedMs) && observedMs <= now.getTime() &&
    new Date(observedMs).toISOString() === wallet.observedAt && balance !== null ? wallet.observedAt : null;
  const data = samples.map(sample => {
    const value = minorUnits(sample.amount,precision);
    return value !== null && value >= 0n ? value : null;
  });
  // The oldest two dates belong exclusively to the retrospective comparison.
  const week = data.slice(-sampleDays).filter(value => value !== null);
  const row: BalanceForecastRow = {
    connectionId: wallet.connectionId, connectionLabel: wallet.connectionLabel, providerId: wallet.providerId,
    resourceId: 'account', metricId: definition.metricId, currency: wallet.currency, method: definition.method,
    sourceRef: moonshot ? moonshotBillRef(wallet.currency) : definition.sourceRef,
    ...(aimlapi && observedAt && wallet.autoTopUpEnabled !== null && { autoTopUpEnabled: wallet.autoTopUpEnabled === 1 }),
    balance: observedAt && balance !== null ? amount(balance) : null, observedAt,
    sampleStart: observedAt ? samples.at(-sampleDays)!.postingDate : null,
    sampleEnd:observedAt ? wallet.windowEnd : null,sampleTimeZone:moonshot ? 'Asia/Shanghai' : 'UTC',
    observedDays: observedAt ? week.length : 0, reason: 'incomplete_history',
    averageDailyDebit: null, exhaustionAt: null, scenarioRange: null, backtest: null
  };
  // A failed attempt can preserve older source diagnostics. A partial collection must
  // have finished after the last attempt started before its successful reads can be used.
  const partialReady = wallet.status === 'partial' && (wallet.providerId !== 'matmul_cloud' || wallet.ledgerReady && wallet.unrelatedFailure) &&
    wallet.lastAttemptAt !== null && wallet.lastCollectedAt !== null && wallet.lastAttemptAt <= Date.parse(wallet.lastCollectedAt);
  if ((!partialReady && wallet.status !== 'connected') || !wallet.billingReady) return { ...row, reason: 'connection_unavailable' };
  if (!observedAt || balance === null) return { ...row, reason: 'missing_balance' };
  // The first AI/ML API page commits the wallet. A later management-key page may finish the collection.
  const snapshotCurrent = aimlapi
    ? wallet.receiptCollectedAt !== null && wallet.lastCollectedAt !== null &&
      observedAt <= wallet.receiptCollectedAt && wallet.receiptCollectedAt <= wallet.lastCollectedAt && wallet.lastCollectedAt <= now.toISOString()
    : observedAt === wallet.lastCollectedAt;
  if (!snapshotCurrent || now.getTime() - observedMs >= maxAgeMs ||
    (aimlapi || openRouter) && observedAt.slice(0,10) !== now.toISOString().slice(0,10)) return { ...row, reason: 'stale_balance' };
  if (wallet.providerId === 'matmul_cloud' && wallet.frozen !== '0' && wallet.frozen !== '1') return { ...row, reason: 'freeze_unknown' };
  if (wallet.frozen === '1') return { ...row, reason: 'frozen' };
  const used = openRouter ? minorUnits(wallet.used,precision) : null;
  if (openRouter) {
    const purchased = minorUnits(wallet.purchased,precision);
    if (purchased === null || purchased < 0n || used === null || used < 0n || purchased - used !== balance) {
      return { ...row, balance:null, reason: 'inconsistent_credits' };
    }
  }
  const total = wallet.ledgerReady && week.length === sampleDays ? week.reduce((a, b) => a + b) : null;
  if (used !== null && total !== null && total > used) return { ...row, reason: 'inconsistent_credits' };
  if (balance <= 0n) return { ...row, reason: 'nonpositive_balance' };
  if (total === null) return row;
  const heldOut = samples.at(-1)!;
  // A snapshot can complete after the source's reporting cutoff while holding the earlier day's request.
  if (moonshot && heldOut.postingDate !== moonshotDailyPeriod(observedAt).reportedDate) return row;

  row.averageDailyDebit = amount(total,sampleDays);
  // At the close of the day before the holdout, that day was still in progress.
  // Use the seven closed dates available then, with only receipts known at that time.
  const prior = data.slice(0, sampleDays);
  if (heldOut.backtestCutoff && prior.every(value => value !== null) && samples.slice(0, sampleDays).every(sample =>
    sample.ledgerObservedAt !== null && sample.ledgerObservedAt < heldOut.backtestCutoff!)) {
    const error = week.at(-1)! * BigInt(sampleDays) - prior.reduce((a, b) => a + b);
    row.backtest = { date: heldOut.postingDate!, absoluteError: amount(error < 0n ? -error : error,sampleDays) };
  }
  if (total === 0n) return { ...row, reason: 'no_drain' };
  const high = week.reduce((a, b) => a > b ? a : b);
  const low = week.reduce((a, b) => a < b ? a : b);
  row.scenarioRange = { earliestAt: depletion(observedMs, balance, high), latestAt: depletion(observedMs, balance, low) };
  row.exhaustionAt = depletion(observedMs, balance, total, sampleDays);
  row.reason = row.exhaustionAt ? 'projected' : 'beyond_horizon';
  return row;
}

function sourceAvailable(id:string) {
  return `EXISTS (SELECT 1 FROM json_each(c.sources) WHERE type='object' AND value ->> '$.id'='${id}' AND value ->> '$.status'='available')`;
}

function aimlapiSourceAvailable(id: string, sources = 'c.sources') {
  return `(SELECT count(*)=1 AND min(value ->> '$.status')='available' AND count(value ->> '$.error')=0
    FROM json_each(${sources}) WHERE type='object' AND value ->> '$.id'='${id}')`;
}

function openRouterCreditCounter(alias:string, metric:string) {
  return `LEFT JOIN metric_current ${alias} ON c.provider_id='openrouter' AND ${alias}.connection_id=c.id
    AND ${alias}.resource_id='account' AND ${alias}.metric_id='${metric}' AND ${alias}.currency='USD'
    AND ${alias}.kind='counter' AND ${alias}.unit='money' AND ${alias}.source='api' AND ${alias}.quality='actual'
    AND ${alias}.coverage='account' AND ${alias}.completeness='complete' AND ${alias}.reported_date IS NULL
    AND ${alias}.period_start IS NULL AND ${alias}.period_end IS NULL AND ${alias}.observed_at=b.observed_at`;
}

const walletMetric = `CASE c.provider_id ${Object.entries(walletDefinitions)
  .map(([provider,{metricId}])=>`WHEN '${provider}' THEN '${metricId}'`).join(' ')} END`;

function currentWallet(reading: string, currency: string, proofAt: string) {
  return `${reading}.connection_id=c.id AND ${reading}.resource_id='account' AND ${reading}.metric_id=${walletMetric}
    AND ${reading}.currency=${currency} AND (${proofAt} IS NULL OR ${reading}.observed_at=${proofAt})
    AND ${reading}.kind='balance' AND ${reading}.unit='money' AND ${reading}.source='api' AND ${reading}.quality='actual'
    AND ${reading}.coverage='account' AND ${reading}.completeness='complete' AND ${reading}.reported_date IS NULL
    AND ${reading}.period_start IS NULL AND ${reading}.period_end IS NULL AND ${reading}.observed_at<=clock.evaluatedAt`;
}

interface BalanceForecastScope {
  currency?: string;
  sectionMetrics?: {ids: readonly string[]; other: boolean};
  observedFrom?: string;
  observedTo?: string;
}

export async function loadBalanceForecasts(db: D1Database, options: {
  now?: Date; connectionId?: string; preview?: { connectionIds: readonly string[]; limit: number }; scope?: BalanceForecastScope;
} = {}) {
  const now = options.now ?? new Date();
  const filter = options.connectionId === undefined ? '' : 'AND c.id = ?';
  const previewIds = options.preview ? 'preview_ids AS MATERIALIZED (SELECT value AS id FROM json_each(?)),' : '';
  const previewFilter = options.preview ? "AND c.status <> 'paused' AND c.id IN (SELECT id FROM preview_ids)" : '';
  const limit = options.preview?.limit ?? walletLimit;
  const {scope} = options;
  const candidateCurrency = "COALESCE(p.currency,'USD')";
  const scopeFilters: string[] = [];
  const scopeArgs: string[] = [];
  if (scope?.currency !== undefined) {
    scopeFilters.push(`AND ${candidateCurrency} = ?`);
    scopeArgs.push(scope.currency);
  }
  if (scope?.sectionMetrics !== undefined) {
    const {ids,other} = scope.sectionMetrics;
    scopeFilters.push(`AND (${walletMetric}) ${other ? 'NOT IN' : 'IN'} (SELECT value FROM json_each(?))`);
    scopeArgs.push(JSON.stringify(ids));
  }
  if (scope?.observedFrom !== undefined || scope?.observedTo !== undefined) {
    const dates = [currentWallet('bounded_wallet',candidateCurrency,'COALESCE(p.observed_at,a.observed_at)')];
    if (scope.observedFrom !== undefined) {
      dates.push('bounded_wallet.observed_at >= ?');
      scopeArgs.push(scope.observedFrom);
    }
    if (scope.observedTo !== undefined) {
      dates.push('bounded_wallet.observed_at < ?');
      scopeArgs.push(scope.observedTo);
    }
    scopeFilters.push(`AND EXISTS (SELECT 1 FROM metric_current bounded_wallet WHERE ${dates.join(' AND ')})`);
  }
  // Both lookups can stop at the first indexed receipt for this payer. If every wallet is
  // unavailable, the newest receipt still explains the gap to the caller.
  const newestReceipt = (condition: string) => `(SELECT peer.connection_id FROM payer_receipts peer
    WHERE peer.billing_account_key=a.billing_account_key ${condition}
    ORDER BY peer.observed_at DESC,peer.collected_at DESC,peer.connection_id LIMIT 1)`;
  const availableWallet = `AND peer.status IN ('connected','partial') AND peer.last_collected_at>=peer.collected_at
    AND peer.last_collected_at<=clock.evaluatedAt AND (peer.status='connected' OR peer.last_attempt_at<=round(unixepoch(peer.last_collected_at,'subsec')*1000))
    AND ${aimlapiSourceAvailable(aimlapiWalletBalanceSource,'peer.sources')}
    AND EXISTS (SELECT 1 FROM metric_current b WHERE b.connection_id=peer.connection_id AND b.resource_id='account'
      AND b.metric_id='${aimlapiWalletMetric}' AND b.currency='USD' AND b.observed_at=peer.observed_at
      AND b.kind='balance' AND b.unit='money' AND b.source='api' AND b.quality='actual' AND b.coverage='account'
      AND b.completeness='complete' AND b.reported_date IS NULL AND b.period_start IS NULL AND b.period_end IS NULL)`;
  const selectedPayer = options.connectionId !== undefined ? '' :
    `AND (a.connection_id IS NULL OR a.connection_id=COALESCE(${newestReceipt(availableWallet)},${newestReceipt('')}))`;
  // Resolve the bounded connections first, then do one indexed ledger lookup per source date.
  // Kimi's native day is UTC+08:00. MatMul's posting date is UTC with no service interval.
  const result = await db.prepare(`
    WITH clock(evaluatedAt) AS (VALUES (?)), ${previewIds}
    payer_receipts AS NOT MATERIALIZED (
      SELECT r.*,c.status,c.last_collected_at,c.last_attempt_at,
        CASE WHEN json_valid(c.collection_sources) THEN c.collection_sources ELSE '[]' END AS sources
      FROM aimlapi_wallet_forecast_receipts r JOIN connections c ON c.id=r.connection_id AND c.provider_id='aimlapi'
        AND c.generation=r.generation CROSS JOIN clock
      WHERE r.observed_at<=clock.evaluatedAt AND r.collected_at<=clock.evaluatedAt ${previewFilter}
    ), connections_in_scope AS MATERIALIZED (
      SELECT c.id,c.label,c.status,c.last_collected_at,c.last_attempt_at,c.provider_id,
        p.currency,COALESCE(p.billing_account_key,a.billing_account_key) AS billing_account_key,p.latest_bill_day,
        COALESCE(p.observed_at,a.observed_at) AS proofAt,a.collected_at AS receiptCollectedAt,
        a.debit_observed_at AS debitAt,a.posting_date AS proofPostingDate,a.auto_top_up_enabled AS autoTopUpEnabled,
        CASE WHEN json_valid(c.collection_sources) THEN c.collection_sources ELSE '[]' END AS sources
      FROM connections c CROSS JOIN clock LEFT JOIN moonshot_wallet_receipts p ON c.provider_id='moonshot'
        AND p.connection_id=c.id AND p.generation=c.generation AND ${activeMoonshotWalletReceipt('p','c')}
      LEFT JOIN aimlapi_wallet_forecast_receipts a ON c.provider_id='aimlapi' AND a.connection_id=c.id AND a.generation=c.generation
        AND a.observed_at<=clock.evaluatedAt AND a.collected_at<=clock.evaluatedAt
      WHERE (c.provider_id IN ('matmul_cloud','openrouter') OR p.connection_id IS NOT NULL OR a.connection_id IS NOT NULL)
        ${filter} ${previewFilter} ${selectedPayer} ${scopeFilters.join(' ')} ORDER BY c.id LIMIT ?
    ), wallets AS MATERIALIZED (
      SELECT c.id AS connectionId,c.label AS connectionLabel,c.status,c.last_collected_at AS lastCollectedAt,c.last_attempt_at AS lastAttemptAt,
        c.provider_id AS providerId,COALESCE(c.currency,'USD') AS currency,c.billing_account_key AS accountKey,
        c.receiptCollectedAt,c.debitAt,c.proofPostingDate,c.autoTopUpEnabled,
        CASE c.provider_id WHEN 'aimlapi' THEN ${aimlapiSourceAvailable(aimlapiWalletBalanceSource)}
          WHEN 'moonshot' THEN ${sourceAvailable('moonshot-admin-account')} AND ${sourceAvailable('moonshot-admin-organization')}
          WHEN 'openrouter' THEN ${sourceAvailable('credits')} AND denied.connection_id IS NULL
          ELSE ${sourceAvailable('matmul-billing')} END AS billingReady,
        CASE c.provider_id WHEN 'aimlapi' THEN ${aimlapiSourceAvailable(aimlapiWalletDebitSource)}
          WHEN 'moonshot' THEN ${sourceAvailable('moonshot-admin-daily-bills')}
          WHEN 'openrouter' THEN ${sourceAvailable('activity')}
          ELSE ${sourceAvailable('matmul-ledger')} END AS ledgerReady,
        EXISTS (SELECT 1 FROM json_each(c.sources) WHERE type = 'object' AND value ->> '$.id' IN ('matmul-instances', 'matmul-offers')
          AND value ->> '$.status' = 'unavailable') AS unrelatedFailure,
        b.value AS balance,b.observed_at AS observedAt,f.value AS frozen,purchased.value AS purchased,used.value AS used,clock.evaluatedAt,
        CASE WHEN c.provider_id='moonshot' THEN c.latest_bill_day ELSE date(substr(b.observed_at,1,10),'-1 day') END AS lastDay
      FROM connections_in_scope c CROSS JOIN clock
      LEFT JOIN metric_current b ON ${currentWallet('b',"COALESCE(c.currency,'USD')",'c.proofAt')}
      LEFT JOIN metric_current f ON c.provider_id='matmul_cloud' AND f.connection_id=c.id AND f.resource_id='account'
        AND f.metric_id='matmul_cloud.account_frozen'
        AND f.currency = '' AND f.kind = 'gauge' AND f.unit = 'count' AND f.source = 'api' AND f.quality = 'actual'
        AND f.coverage = 'account' AND f.completeness = 'complete' AND f.reported_date IS NULL
        AND f.period_start IS NULL AND f.period_end IS NULL AND f.observed_at = b.observed_at
      ${openRouterCreditCounter('purchased','openrouter.credits_purchased')}
      ${openRouterCreditCounter('used','openrouter.credits_used')}
      -- A historical read can reveal a denied permission without changing the last snapshot's status.
      LEFT JOIN connection_capabilities denied ON c.provider_id='openrouter' AND denied.connection_id=c.id
        AND denied.checked_at>=b.observed_at AND denied.checked_at<=clock.evaluatedAt
        AND (denied.report ->> '$.balance'='permission_required' OR denied.report ->> '$.billing'='permission_required')
    ), offsets(n) AS (VALUES (-8),(-7),(-6),(-5),(-4),(-3),(-2),(-1),(0)), dates AS (
      SELECT w.*,n,date(w.lastDay,n || ' days') AS postingDate,date(w.lastDay,'+1 day') AS windowEnd,
        CASE w.providerId WHEN 'aimlapi' THEN '${aimlapiWalletCharge}' WHEN 'moonshot' THEN '${moonshotDebitMetric}'
          WHEN 'openrouter' THEN '${openRouterActivityMetric}' ELSE '${debitMetric}' END AS ledgerMetric
      FROM wallets w CROSS JOIN offsets
    ), intervals AS (
      SELECT d.*,d.postingDate || 'T00:00:00.000Z' AS utcStart,date(d.postingDate,'+1 day') || 'T00:00:00.000Z' AS utcEnd
      FROM dates d
    )
    SELECT d.*,CASE WHEN d.providerId='aimlapi' AND EXISTS (
      SELECT 1 FROM cost_records peer JOIN connections owner ON owner.id=peer.connection_id AND owner.provider_id='aimlapi'
      WHERE peer.billing_account_key=m.billing_account_key AND peer.reported_date=m.reported_date
        AND peer.observed_at>=m.observed_at AND peer.observed_at<=d.evaluatedAt
        AND (peer.metric_id='${aimlapiWalletCharge}' AND peer.scope='account' AND peer.grain='daily' AND peer.resource_id IS NULL)
        AND (peer.connection_id<>m.connection_id AND peer.source_record_key=m.source_record_key AND peer.source_ref=m.source_ref
          AND peer.source_type='provider_api' AND peer.mapping_version='aimlapi/2' AND peer.billing_currency='USD')
        AND (peer.charge_period_start=d.utcStart AND peer.charge_period_end=d.utcEnd AND peer.completeness='complete'
          AND peer.observed_at=strftime('%Y-%m-%dT%H:%M:%fZ',peer.observed_at))
        AND (peer.source_revision IS NULL AND peer.focus_input_version IS NULL AND peer.billing_period_start IS NULL AND peer.billing_period_end IS NULL)
        AND (peer.billed_cost IS NULL AND peer.effective_cost IS NULL AND peer.list_cost IS NULL AND peer.contracted_cost IS NULL
          AND peer.estimated_cost IS NULL AND peer.manual_cost IS NULL)
        AND typeof(peer.reported_cost)='text' AND length(peer.reported_cost) BETWEEN 1 AND 228 AND peer.reported_cost<>m.reported_cost
      ) THEN NULL ELSE m.reported_cost END AS amount,m.observed_at AS ledgerObservedAt,
      strftime('%Y-%m-%dT%H:%M:%fZ',d.postingDate,CASE WHEN d.providerId='moonshot' THEN '-8 hours' ELSE '+0 hours' END) AS backtestCutoff
    FROM intervals d
    LEFT JOIN openrouter_activity_receipts receipt ON d.providerId='openrouter' AND receipt.connection_id=d.connectionId
      AND receipt.charge_date=d.postingDate
    LEFT JOIN cost_records m ON m.connection_id = d.connectionId
      AND m.source_record_key=CASE WHEN d.providerId='openrouter' THEN json_array(d.ledgerMetric,'account','USD',d.utcStart,d.utcEnd)
        ELSE json_array(d.ledgerMetric,COALESCE(d.accountKey,'account'),d.postingDate) END
      AND m.metric_id=d.ledgerMetric AND m.source_type='provider_api' AND m.resource_id IS NULL AND m.scope='account'
      AND m.billing_account_key IS d.accountKey AND m.billing_currency=d.currency
      AND ((d.providerId='matmul_cloud' AND m.mapping_version='matmul_cloud/1' AND m.source_ref='${sourceRef}'
        AND m.charge_period_start IS NULL AND m.charge_period_end IS NULL
        AND m.observed_at>=strftime('%Y-%m-%dT%H:%M:%fZ',d.postingDate,'+1 day'))
      OR (d.providerId='aimlapi' AND m.mapping_version='aimlapi/2' AND m.source_ref='${aimlapiWalletTransactionsSourceRef}'
        AND m.charge_period_start=d.utcStart AND m.charge_period_end=d.utcEnd AND m.observed_at>=d.utcEnd AND length(m.reported_cost)<=228)
      OR (d.providerId='moonshot' AND m.mapping_version='moonshot/1'
        AND m.source_ref=CASE WHEN d.currency='CNY' THEN '${moonshotBillRef('CNY')}' ELSE '${moonshotBillRef('USD')}' END
        AND m.charge_period_start=strftime('%Y-%m-%dT%H:%M:%fZ',d.postingDate,'-8 hours')
        AND m.charge_period_end=strftime('%Y-%m-%dT%H:%M:%fZ',d.postingDate,'+16 hours')
        AND m.observed_at>=strftime('%Y-%m-%dT%H:%M:%fZ',d.postingDate,'+23 hours')
        AND ${uncontradictedMoonshotBill('m','d.evaluatedAt')})
      OR (d.providerId='openrouter' AND m.mapping_version='openrouter/2' AND m.source_ref='${openRouterActivitySourceRef}'
        AND m.charge_period_start=d.utcStart AND m.charge_period_end=d.utcEnd AND m.observed_at>=d.utcEnd
        AND m.observed_at=receipt.observed_at AND m.reported_cost=receipt.credit_amount
        AND length(m.reported_cost)<=228 AND ${activeOpenRouterLedgerDay('d.evaluatedAt')}))
      AND m.grain = 'daily' AND m.reported_date IS (CASE WHEN d.providerId<>'openrouter' THEN d.postingDate END)
      AND m.completeness = 'complete'
      AND m.observed_at = strftime('%Y-%m-%dT%H:%M:%fZ', m.observed_at)
      AND m.observed_at<=CASE WHEN d.providerId='aimlapi' AND d.debitAt>d.observedAt THEN d.debitAt ELSE d.observedAt END
      AND (d.n<>0 OR (d.ledgerReady AND m.observed_at=CASE WHEN d.providerId<>'aimlapi' THEN d.observedAt
        WHEN d.postingDate=d.proofPostingDate THEN d.debitAt END))
      AND m.billing_period_start IS NULL AND m.billing_period_end IS NULL
      AND m.source_revision IS NULL AND m.focus_input_version IS NULL AND m.billed_cost IS NULL AND m.effective_cost IS NULL
      AND m.list_cost IS NULL AND m.contracted_cost IS NULL AND m.estimated_cost IS NULL AND m.manual_cost IS NULL
    ORDER BY d.connectionId, d.n`)
    .bind(now.toISOString(), ...(options.preview ? [JSON.stringify(options.preview.connectionIds)] : []),
      ...(options.connectionId === undefined ? [] : [options.connectionId]), ...scopeArgs, limit + 1)
    .all<Sample>();
  const groups = Map.groupBy(result.results, row => row.connectionId);
  const truncated = groups.size > limit;
  return { rows: truncated && !options.preview ? [] : [...groups.values()].slice(0, limit).map(group => forecast(group, now)), truncated };
}
