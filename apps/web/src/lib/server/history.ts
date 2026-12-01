import { providerHistoryCadence, providerHistoryFloor } from '../../../../../packages/providers/src/index.ts';

const dayMilliseconds = 86_400_000;

export function historyDate(value: unknown): value is string {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) &&
    Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0,10) === value;
}

function monthEnd(value: string) {
  const date = new Date(value);
  date.setUTCMonth(date.getUTCMonth() + 1,0);
  return date.toISOString().slice(0,10);
}

export function nextHistoryDate(date: string, providerId: string) {
  const next = new Date(Date.parse(date) + dayMilliseconds).toISOString().slice(0,10);
  return providerHistoryCadence(providerId) === 'month' ? monthEnd(next) : next;
}

export function historyRange(from: unknown, to: unknown, providerId: string, now = Date.now()) {
  const cadence = providerHistoryCadence(providerId);
  const closeOffset = providerId==='brevo' ? 12*3_600_000 : providerId==='postmark' ? 5*3_600_000 : 0;
  if (!cadence || !historyDate(from) || !historyDate(to) || from > to || Date.parse(to) + dayMilliseconds + closeOffset > now) return null;
  const earliest = providerHistoryFloor(providerId,now);
  const start = earliest && from < earliest ? earliest : from;
  const first = cadence === 'month' ? monthEnd(start) : start;
  return first <= to ? { first, last: to } : null;
}

export interface BackfillState {
  nextDate: string;
  endDate: string;
  status: 'pending' | 'completed' | 'failed' | 'canceled';
  error: string | null;
  afterResource: string | null;
}

export function getBackfill(db: D1Database, connectionId: string) {
  return db.prepare(`SELECT next_date AS nextDate, end_date AS endDate, status, last_error AS error, after_resource AS afterResource
    FROM connection_backfills WHERE connection_id = ?`).bind(connectionId).first<BackfillState>();
}

export async function queueBackfill(db: D1Database, connectionId: string, range: { first: string; last: string }) {
  const { meta } = await db.prepare(`
    INSERT INTO connection_backfills (connection_id, next_date, end_date, status)
    SELECT id, ?, ?, 'pending' FROM connections WHERE id = ? AND status <> 'paused'
    ON CONFLICT (connection_id) DO UPDATE SET next_date = excluded.next_date, end_date = excluded.end_date,
      status = 'pending', last_error = NULL, after_resource = NULL
    WHERE connection_backfills.status <> 'pending'
  `).bind(range.first,range.last,connectionId).run();
  return Boolean(meta.changes);
}
