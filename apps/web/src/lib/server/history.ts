import { tavilyLatestDate } from '../../../../../packages/providers/tavily/adapter.ts';
import { pagerdutyLatestDate } from '../../../../../packages/providers/pagerduty/adapter.ts';
import { convertapiReportingDate } from '../../../../../packages/providers/convertapi/adapter.ts';
import { dynadotReportingDate } from '../../../../../packages/providers/dynadot/adapter.ts';
import { nameSiloReportingDate } from '../../../../../packages/providers/namesilo/adapter.ts';
import { providerHistoryCadence, providerHistoryFloor } from '../../../../../packages/providers/src/index.ts';
import { sendGridLatestDate } from '../../../../../packages/providers/sendgrid/adapter.ts';
import { mailtrapReportingDate } from '../../../../../packages/providers/mailtrap/adapter.ts';
import { moonshotDailyPeriod } from '../../../../../packages/plugin-sdk/src/ai-account-reads.ts';
import { previousPacificDay } from '../../../../../packages/plugin-sdk/src/time.ts';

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

export function latestHistoryDate(providerId: string, now = Date.now()) {
  if (providerId === 'tavily') return tavilyLatestDate(now);
  if (providerId === 'pagerduty') return pagerdutyLatestDate(now);
  if (providerId === 'sendgrid') return sendGridLatestDate(now);
  if (providerId === 'convertapi') return convertapiReportingDate(new Date(now).toISOString());
  if (providerId === 'dynadot') return dynadotReportingDate(new Date(now).toISOString());
  if (providerId === 'namesilo') return nameSiloReportingDate(new Date(now).toISOString());
  if (providerId === 'mailtrap') return mailtrapReportingDate(new Date(now).toISOString());
  if (providerId === 'moonshot') return moonshotDailyPeriod(new Date(now).toISOString()).reportedDate;
  if (providerId === 'vercel') return previousPacificDay(new Date(now).toISOString()).date;
  const hours = providerId==='brevo' ? 12 : providerId==='postmark' ? 5 : 0;
  return new Date(now - dayMilliseconds - hours*3_600_000).toISOString().slice(0,10);
}

export function historyRange(from: unknown, to: unknown, providerId: string, now = Date.now()) {
  const cadence = providerHistoryCadence(providerId);
  if (!cadence || !historyDate(from) || !historyDate(to) || from > to || to > latestHistoryDate(providerId,now)) return null;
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
  neonDayCoverage?: 'covered' | 'empty' | null;
}

export function getBackfill(db: D1Database, connectionId: string, includeNeonCoverage = false): Promise<BackfillState | null> {
  return db.prepare(`SELECT next_date AS nextDate, end_date AS endDate, status, last_error AS error, after_resource AS afterResource
    ${includeNeonCoverage ? ', neon_day_coverage AS neonDayCoverage' : ''}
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
