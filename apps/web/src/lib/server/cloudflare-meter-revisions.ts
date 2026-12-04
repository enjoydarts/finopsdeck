import type { CollectionPage } from '../../../../../packages/plugin-sdk/src/types.ts';
import { instant } from '../../../../../packages/plugin-sdk/src/validation.ts';
import { cloudflareDbStorageMeters, cloudflareWorkersPaidMeters } from '../../../../../packages/providers/cloudflare/workers-paid-meters.ts';
import { historyDate } from './history.ts';

const dailyMetricIds = [
  ...cloudflareWorkersPaidMeters.filter(meter => meter.product !== 'workers'),
  ...cloudflareDbStorageMeters
].map(meter => 'cloudflare.daily_' + meter.meteredKey);
const dailyMetricSql = dailyMetricIds.map(id => `'${id}'`).join(',');

export function activeCloudflareDailyMeterObservationFor(alias: 'm' | 'p') {
  return `(${alias}.metric_id NOT IN (${dailyMetricSql}) OR NOT EXISTS (
    SELECT 1 FROM cloudflare_daily_meter_blocks b
    WHERE b.connection_id = ${alias}.connection_id AND b.metric_id = ${alias}.metric_id
      AND b.reported_date = ${alias}.reported_date AND b.observed_at >= ${alias}.observed_at
  ))`;
}

export const activeCloudflareDailyMeterObservation = activeCloudflareDailyMeterObservationFor('m');

export function cloudflareDailyMeterBlockWrites(db: D1Database,
  job: { connectionId: string; generation: number; leaseToken: string; historyDate?: string },
  page: Pick<CollectionPage, 'cloudflareDailyMeterBlock'>, receivedAt: string): D1PreparedStatement[] {
  const block = page.cloudflareDailyMeterBlock;
  if (!block || !historyDate(block.reportedDate) || (job.historyDate && job.historyDate !== block.reportedDate)) return [];
  const ids = dailyMetricIds.filter(id => block.metricIds.includes(id));
  if (!ids.length) return [];
  const historyGuard = job.historyDate ? `AND EXISTS (SELECT 1 FROM connection_backfills h
    WHERE h.connection_id = c.id AND h.status = 'pending' AND h.next_date = ?1)` : '';
  return [db.prepare(`INSERT INTO cloudflare_daily_meter_blocks (connection_id, metric_id, reported_date, observed_at)
    SELECT c.id, blocked.value, ?1, ?2 FROM connections c CROSS JOIN json_each(?3) blocked
    WHERE c.id = ?4 AND c.generation = ?5 AND c.lease_token = ?6 AND c.provider_id = 'cloudflare' AND c.status <> 'paused'
      ${historyGuard}
    ON CONFLICT (connection_id, metric_id, reported_date) DO UPDATE SET observed_at = excluded.observed_at
      WHERE excluded.observed_at > cloudflare_daily_meter_blocks.observed_at
  `).bind(block.reportedDate,instant(receivedAt,true),JSON.stringify(ids),job.connectionId,job.generation,job.leaseToken)];
}
