import type { CollectionPage, CostRecord, ProviderObservation } from '../../../../../packages/plugin-sdk/src/index.ts';
import { openaiOrganizationCostRef } from '../../../../../packages/providers/src/cost-mapping.ts';
import { openaiSnapshotDays } from '../../../../../packages/providers/openai/collection.ts';
import { historyDate } from './history.ts';
import type { CollectionJob } from './collector.ts';

const dayMilliseconds = 86_400_000;

export function stampOpenAICostReceipt(page: CollectionPage, receivedAt: string): CollectionPage {
  const stamp = (point: ProviderObservation) => point.metricId === 'openai.daily_cost' ? {...point,observedAt:receivedAt} : point;
  return {...page,observations:page.observations.map(stamp),
    ...(page.historicalObservations ? {historicalObservations:page.historicalObservations.map(stamp)} : {})};
}

export function openaiCostAbsenceWrites(db: D1Database, job: CollectionJob, page: CollectionPage,
  records: readonly CostRecord[], receivedAt: string) {
  const window = page.completedDailyCostWindow;
  if (!window || !historyDate(window.start) || !historyDate(window.end)) return [];
  const start = Date.parse(window.start), end = Date.parse(window.end);
  const days = (end - start) / dayMilliseconds;
  const receiptTime = Date.parse(receivedAt);
  if (!Number.isFinite(receiptTime) || new Date(receiptTime).toISOString() !== receivedAt || end > receiptTime ||
      days <= 0 || days > openaiSnapshotDays || (job.historyDate && (days !== 1 || window.start !== job.historyDate))) return [];
  const reported = new Map(records.filter(row => row.metricId === 'openai.daily_cost' &&
    row.connectionId === job.connectionId && row.observedAt === receivedAt).map(row => [row.chargePeriodStart,row]));
  const covered = Array.from({length:days},(_,i) => {
    const from = new Date(start + i * dayMilliseconds).toISOString();
    const to = new Date(start + (i+1) * dayMilliseconds).toISOString();
    const row = reported.get(from);
    return [from,to,row?.billingCurrency ?? null,row?.reportedCost ?? null];
  });
  const historyGuard = job.historyDate ? `AND EXISTS (SELECT 1 FROM connection_backfills h
    WHERE h.connection_id = c.id AND h.status = 'pending' AND h.next_date = ?)` : '';

  // The ledger keeps a row per currency. An empty day suppresses older rows. A measured
  // day needs a marker only if a different amount or currency arrived at the same instant.
  return [db.prepare(`WITH days AS (
      SELECT value ->> 0 AS start_at, value ->> 1 AS end_at, value ->> 2 AS currency, value ->> 3 AS amount
      FROM json_each(?)
    )
    INSERT INTO openai_daily_cost_absences (connection_id,charge_day,observed_at)
    SELECT c.id,substr(d.start_at,1,10),? FROM connections c CROSS JOIN days d
    LEFT JOIN openai_daily_cost_absences a ON a.connection_id = c.id AND a.charge_day = substr(d.start_at,1,10)
    WHERE c.id = ? AND c.provider_id = 'openai' AND c.generation = ? AND c.lease_token = ? AND c.status <> 'paused'
      ${historyGuard}
      AND EXISTS (SELECT 1 FROM cost_records r
        WHERE r.connection_id = c.id AND r.charge_period_start = d.start_at
          AND r.metric_id = 'openai.daily_cost' AND r.source_type = 'provider_api'
          AND r.scope = 'account' AND r.grain = 'daily' AND r.resource_id IS NULL
          AND r.completeness = 'complete' AND r.source_ref = ? AND r.mapping_version = 'openai/1'
          AND r.billing_currency GLOB '[A-Z][A-Z][A-Z]' AND r.charge_period_end = d.end_at AND r.reported_cost IS NOT NULL AND r.billed_cost IS NULL
          AND r.observed_at >= CASE WHEN d.amount IS NULL THEN d.end_at ELSE ? END AND r.observed_at <= ?
          AND r.observed_at > COALESCE(a.observed_at,'')
          AND (d.amount IS NULL OR r.billing_currency <> d.currency OR r.reported_cost <> d.amount))
    ON CONFLICT (connection_id,charge_day) DO UPDATE SET observed_at = excluded.observed_at
      WHERE excluded.observed_at > openai_daily_cost_absences.observed_at`)
    .bind(JSON.stringify(covered),receivedAt,job.connectionId,job.generation,job.leaseToken,
      ...(job.historyDate ? [job.historyDate] : []),openaiOrganizationCostRef,receivedAt,receivedAt)];
}
