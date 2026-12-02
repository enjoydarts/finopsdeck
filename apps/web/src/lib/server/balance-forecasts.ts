import { divideDecimal } from '../../../../../packages/pricing/src/decimal.ts';
import type { Money } from '../../../../../packages/pricing/src/index.ts';
import type { CollectionPage } from '../../../../../packages/plugin-sdk/src/types.ts';

const sourceRef = 'https://matmul.cloud/docs/api#billing';
const debitMetric = 'matmul_cloud.daily_posted_usage_cost';
const sampleDays = 7;
const dayMs = 86_400_000;
const horizonMs = 365n * BigInt(dayMs);
const walletLimit = 100;
// MatMul's collector refreshes hourly. Withhold the projection after two missed hours.
const maxAgeMs = 2 * 60 * 60 * 1000;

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
  'frozen', 'nonpositive_balance', 'incomplete_history', 'no_drain', 'beyond_horizon'
] as const;

export interface BalanceForecastRow {
  connectionId: string;
  connectionLabel: string;
  providerId: 'matmul_cloud';
  resourceId: 'account';
  metricId: 'matmul_cloud.credit_balance';
  currency: 'USD';
  sourceRef: string;
  method: 'posted_usage_no_funding';
  reason: typeof balanceForecastReasons[number];
  balance: Money | null;
  observedAt: string | null;
  /** UTC posting dates, start inclusive and end exclusive. */
  sampleStart: string | null;
  sampleEnd: string | null;
  observedDays: number;
  averageDailyDebit: Money | null;
  exhaustionAt: string | null;
  scenarioRange: { earliestAt: string | null; latestAt: string | null } | null;
  backtest: { date: string; absoluteError: Money } | null;
}

interface Sample {
  connectionId: string;
  connectionLabel: string;
  status: string;
  lastCollectedAt: string | null;
  billingReady: number;
  ledgerReady: number;
  unrelatedFailure: number;
  lastAttemptAt: number | null;
  balance: string | null;
  frozen: string | null;
  observedAt: string | null;
  postingDate: string | null;
  amount: string | null;
  ledgerObservedAt: string | null;
}

function cents(value: string | null): bigint | null {
  if (value === null || value.length > 256 || !/^-?(?:0|[1-9]\d*)(?:\.\d{1,2})?$/.test(value)) return null;
  const [whole, fraction = ''] = value.split('.');
  return BigInt(whole + fraction.padEnd(2, '0'));
}

const usd = (amount: string): Money => ({ amount, currency: 'USD' });
const dollars = (sum: bigint, days = 1) => usd(divideDecimal(sum.toString(), String(100 * days)));

// First millisecond at or after exhaustion, using the unrounded seven-day total.
function depletion(observedMs: number, balance: bigint, debit: bigint, days = 1) {
  if (debit === 0n) return null;
  const numerator = balance * BigInt(days * dayMs);
  if (numerator > debit * horizonMs) return null;
  return new Date(observedMs + Number((numerator + debit - 1n) / debit)).toISOString();
}

function forecast(samples: Sample[], now: Date): BalanceForecastRow {
  const wallet = samples[0]!;
  const balance = cents(wallet.balance);
  const observedMs = Date.parse(wallet.observedAt ?? '');
  const observedAt = Number.isFinite(observedMs) && observedMs <= now.getTime() &&
    new Date(observedMs).toISOString() === wallet.observedAt && balance !== null ? wallet.observedAt : null;
  const data = samples.map(sample => {
    const value = cents(sample.amount);
    return value !== null && value >= 0n ? value : null;
  });
  // The oldest two dates belong exclusively to the retrospective comparison.
  const week = data.slice(-sampleDays).filter(value => value !== null);
  const row: BalanceForecastRow = {
    connectionId: wallet.connectionId, connectionLabel: wallet.connectionLabel, providerId: 'matmul_cloud',
    resourceId: 'account', metricId: 'matmul_cloud.credit_balance', currency: 'USD', sourceRef, method: 'posted_usage_no_funding',
    balance: observedAt && balance !== null ? dollars(balance) : null, observedAt,
    sampleStart: observedAt ? samples.at(-sampleDays)!.postingDate : null, sampleEnd: observedAt?.slice(0, 10) ?? null,
    observedDays: observedAt ? week.length : 0, reason: 'incomplete_history',
    averageDailyDebit: null, exhaustionAt: null, scenarioRange: null, backtest: null
  };
  // A failed attempt can preserve older source diagnostics. Only accept a partial run if
  // the current receipt postdates that attempt and the failure belongs to an independent read.
  const partialReady = wallet.status === 'partial' && wallet.ledgerReady && wallet.unrelatedFailure &&
    wallet.lastAttemptAt !== null && wallet.lastCollectedAt !== null && wallet.lastAttemptAt <= Date.parse(wallet.lastCollectedAt);
  if ((!partialReady && wallet.status !== 'connected') || !wallet.billingReady) return { ...row, reason: 'connection_unavailable' };
  if (!observedAt || balance === null) return { ...row, reason: 'missing_balance' };
  if (observedAt !== wallet.lastCollectedAt || now.getTime() - observedMs >= maxAgeMs) return { ...row, reason: 'stale_balance' };
  if (wallet.frozen !== '0' && wallet.frozen !== '1') return { ...row, reason: 'freeze_unknown' };
  if (wallet.frozen === '1') return { ...row, reason: 'frozen' };
  if (balance <= 0n) return { ...row, reason: 'nonpositive_balance' };
  if (!wallet.ledgerReady || week.length !== sampleDays) return row;

  const total = week.reduce((a, b) => a + b);
  row.averageDailyDebit = dollars(total, sampleDays);
  const heldOut = samples.at(-1)!;
  // At the close of the day before the holdout, that day was still in progress.
  // Use the seven closed dates available then, with only receipts known at that time.
  const prior = data.slice(0, sampleDays);
  if (prior.every(value => value !== null) && samples.slice(0, sampleDays).every(sample =>
    sample.ledgerObservedAt !== null && sample.ledgerObservedAt < heldOut.postingDate + 'T00:00:00.000Z')) {
    const error = week.at(-1)! * BigInt(sampleDays) - prior.reduce((a, b) => a + b);
    row.backtest = { date: heldOut.postingDate!, absoluteError: dollars(error < 0n ? -error : error, sampleDays) };
  }
  if (total === 0n) return { ...row, reason: 'no_drain' };
  const high = week.reduce((a, b) => a > b ? a : b);
  const low = week.reduce((a, b) => a < b ? a : b);
  row.scenarioRange = { earliestAt: depletion(observedMs, balance, high), latestAt: depletion(observedMs, balance, low) };
  row.exhaustionAt = depletion(observedMs, balance, total, sampleDays);
  row.reason = row.exhaustionAt ? 'projected' : 'beyond_horizon';
  return row;
}

export async function loadBalanceForecasts(db: D1Database, options: {
  now?: Date; connectionId?: string; preview?: { connectionIds: readonly string[]; limit: number };
} = {}) {
  const now = options.now ?? new Date();
  const filter = options.connectionId === undefined ? '' : 'AND c.id = ?';
  const previewFilter = options.preview ? "AND c.status <> 'paused' AND c.id IN (SELECT value FROM json_each(?))" : '';
  const limit = options.preview?.limit ?? walletLimit;
  // One indexed ledger lookup for each canonical [metric, account, posted UTC date] key.
  // MatMul supplies neither service intervals nor an organization ID shared across credentials.
  const result = await db.prepare(`
    WITH connections_in_scope AS MATERIALIZED (
      SELECT c.id, c.label, c.status, c.last_collected_at, c.last_attempt_at,
        CASE WHEN json_valid(c.collection_sources) THEN c.collection_sources ELSE '[]' END AS sources
      FROM connections c WHERE c.provider_id = 'matmul_cloud' ${filter} ${previewFilter} ORDER BY c.id LIMIT ?
    ), wallets AS MATERIALIZED (
      SELECT c.id AS connectionId, c.label AS connectionLabel, c.status, c.last_collected_at AS lastCollectedAt, c.last_attempt_at AS lastAttemptAt,
        EXISTS (SELECT 1 FROM json_each(c.sources) WHERE type = 'object' AND value ->> '$.id' = 'matmul-billing' AND value ->> '$.status' = 'available') AS billingReady,
        EXISTS (SELECT 1 FROM json_each(c.sources) WHERE type = 'object' AND value ->> '$.id' = 'matmul-ledger' AND value ->> '$.status' = 'available') AS ledgerReady,
        EXISTS (SELECT 1 FROM json_each(c.sources) WHERE type = 'object' AND value ->> '$.id' IN ('matmul-instances', 'matmul-offers')
          AND value ->> '$.status' = 'unavailable') AS unrelatedFailure,
        b.value AS balance, b.observed_at AS observedAt, f.value AS frozen
      FROM connections_in_scope c
      LEFT JOIN metric_current b ON b.connection_id = c.id AND b.resource_id = 'account' AND b.metric_id = 'matmul_cloud.credit_balance'
        AND b.currency = 'USD' AND b.kind = 'balance' AND b.unit = 'money' AND b.source = 'api' AND b.quality = 'actual'
        AND b.coverage = 'account' AND b.completeness = 'complete' AND b.reported_date IS NULL
        AND b.period_start IS NULL AND b.period_end IS NULL AND b.observed_at <= ?
      LEFT JOIN metric_current f ON f.connection_id = c.id AND f.resource_id = 'account' AND f.metric_id = 'matmul_cloud.account_frozen'
        AND f.currency = '' AND f.kind = 'gauge' AND f.unit = 'count' AND f.source = 'api' AND f.quality = 'actual'
        AND f.coverage = 'account' AND f.completeness = 'complete' AND f.reported_date IS NULL
        AND f.period_start IS NULL AND f.period_end IS NULL AND f.observed_at = b.observed_at
    ), offsets(n) AS (VALUES (-9),(-8),(-7),(-6),(-5),(-4),(-3),(-2),(-1)), dates AS (
      SELECT w.*, n, date(substr(w.observedAt, 1, 10), n || ' days') AS postingDate FROM wallets w CROSS JOIN offsets
    )
    SELECT d.*, m.reported_cost AS amount, m.observed_at AS ledgerObservedAt
    FROM dates d LEFT JOIN cost_records m ON m.connection_id = d.connectionId
      AND m.source_record_key = json_array(?, 'account', d.postingDate)
      AND m.metric_id = ? AND m.mapping_version = 'matmul_cloud/1' AND m.source_ref = ? AND m.source_type = 'provider_api'
      AND m.resource_id IS NULL AND m.scope = 'account' AND m.billing_account_key IS NULL AND m.billing_currency = 'USD'
      AND m.grain = 'daily' AND m.reported_date = d.postingDate AND m.completeness = 'complete'
      AND m.observed_at = strftime('%Y-%m-%dT%H:%M:%fZ', m.observed_at)
      AND m.observed_at >= strftime('%Y-%m-%dT%H:%M:%fZ', d.postingDate, '+1 day') AND m.observed_at <= d.observedAt
      AND (d.n <> -1 OR (d.ledgerReady AND m.observed_at = d.observedAt))
      AND m.charge_period_start IS NULL AND m.charge_period_end IS NULL AND m.billing_period_start IS NULL AND m.billing_period_end IS NULL
      AND m.source_revision IS NULL AND m.focus_input_version IS NULL AND m.billed_cost IS NULL AND m.effective_cost IS NULL
      AND m.list_cost IS NULL AND m.contracted_cost IS NULL AND m.estimated_cost IS NULL AND m.manual_cost IS NULL
    ORDER BY d.connectionId, d.n`)
    .bind(...(options.connectionId === undefined ? [] : [options.connectionId]),
      ...(options.preview ? [JSON.stringify(options.preview.connectionIds)] : []), limit + 1, now.toISOString(), debitMetric, debitMetric, sourceRef)
    .all<Sample>();
  const groups = Map.groupBy(result.results, row => row.connectionId);
  const truncated = groups.size > limit;
  return { rows: truncated && !options.preview ? [] : [...groups.values()].slice(0, limit).map(group => forecast(group, now)), truncated };
}
