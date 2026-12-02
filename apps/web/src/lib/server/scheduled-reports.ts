import { preferredTimeZone } from '../ui/preference-options.ts';
import { measurementWindow } from './measurement-window.ts';

const dayMilliseconds = 86_400_000;
const snapshotRetryDelay = 15 * 60_000;
export const reportCadences = ['daily', 'weekly', 'monthly'] as const;
export type ReportCadence = typeof reportCadences[number];
export type ReportMode = 'off' | 'active' | 'muted';
export type ReportSeverity = 'all' | 'critical';

export interface ScheduledReportSettings {
  cadence: ReportCadence;
  mode: ReportMode;
  severity: ReportSeverity;
  timeZone: string;
  revision: string;
  nextRunAt: number | null;
}

export interface ScheduledReportDue extends ScheduledReportSettings {
  nextRunAt: number;
  lastPeriodEnd: string | null;
}

export interface ScheduledReportWindow {
  startDate: string;
  endDate: string;
  startAt: string;
  endAt: string;
  nextRunAt: number;
}

const reportColumns = 's.cadence, s.mode, s.severity, s.revision, s.next_run_at AS nextRunAt';
const lastPeriodColumn = 's.last_period_end AS lastPeriodEnd';

function dateLabel(day: number): string {
  return new Date(day).toISOString().slice(0, 10);
}

function calendarBoundary(cadence: ReportCadence, now: number, timeZone: string): number | null {
  let parts: Intl.DateTimeFormatPart[];
  try {
    parts = new Intl.DateTimeFormat('en', {
      timeZone, calendar: 'iso8601', numberingSystem: 'latn', year: 'numeric', month: '2-digit', day: '2-digit'
    }).formatToParts(now);
  } catch (error) {
    if (error instanceof RangeError) return null;
    throw error;
  }

  const year = parts.find(part => part.type === 'year')?.value.padStart(4, '0');
  const month = parts.find(part => part.type === 'month')?.value;
  const day = cadence === 'monthly' ? '01' : parts.find(part => part.type === 'day')?.value;
  const localDay = Date.parse(`${year}-${month}-${day}`);
  if (!Number.isFinite(localDay)) return null;
  if (cadence !== 'weekly') return localDay;
  const daysSinceMonday = (new Date(localDay).getUTCDay() + 6) % 7;
  return localDay - daysSinceMonday * dayMilliseconds;
}

function shiftBoundary(cadence: ReportCadence, day: number, step: -1 | 1): number {
  if (cadence === 'monthly') {
    const date = new Date(day);
    return date.setUTCMonth(date.getUTCMonth() + step);
  }
  return day + step * (cadence === 'weekly' ? 7 : 1) * dayMilliseconds;
}

function nextBoundary(cadence: ReportCadence, now: number, timeZone: string, lastPeriodEnd: string | null): number | null {
  let localDate = calendarBoundary(cadence, now, timeZone);
  if (localDate === null) return null;
  if (lastPeriodEnd) localDate = Math.max(localDate, Date.parse(lastPeriodEnd));
  while (Number.isFinite(localDate)) {
    localDate = shiftBoundary(cadence, localDate, 1);
    const boundary = measurementWindow(dateLabel(localDate), null, timeZone)?.from;
    if (!boundary) return null;
    const instant = Date.parse(boundary);
    if (instant > now) return instant;
  }
  return null;
}

export async function getScheduledReports(db: D1Database): Promise<ScheduledReportSettings[]> {
  const { results } = await db.prepare(`SELECT ${reportColumns}, COALESCE(s.time_zone, a.time_zone, 'UTC') AS timeZone
    FROM scheduled_report_settings s LEFT JOIN admin a ON a.id = 1`).all<ScheduledReportSettings>();
  return reportCadences.flatMap(cadence => results.filter(report => report.cadence === cadence));
}

export async function saveScheduledReport(db: D1Database, input: {
  cadence: unknown; mode: unknown; severity: unknown; timeZone: unknown; revision: unknown;
}, now = Date.now()): Promise<'saved' | 'invalid' | 'conflict'> {
  const { cadence, mode, severity, revision } = input;
  if ((cadence !== 'daily' && cadence !== 'weekly' && cadence !== 'monthly')
      || (mode !== 'off' && mode !== 'active' && mode !== 'muted')
      || (severity !== 'all' && severity !== 'critical') || typeof revision !== 'string'
      || typeof input.timeZone !== 'string' || !/^[A-Za-z]/.test(input.timeZone)) return 'invalid';
  let timeZone: string;
  try {
    timeZone = preferredTimeZone(input.timeZone);
  } catch (error) {
    if (error instanceof RangeError) return 'invalid';
    throw error;
  }

  // Cron can advance the last completed boundary while an edit is being saved.
  for (let attempt = 0; attempt < 2; attempt++) {
    const current = await db.prepare(`SELECT ${reportColumns}, s.time_zone AS timeZone, ${lastPeriodColumn}
      FROM scheduled_report_settings s WHERE s.cadence = ? AND s.revision = ?`)
      .bind(cadence, revision).first<Omit<ScheduledReportSettings, 'timeZone'> & { timeZone: string | null; lastPeriodEnd: string | null }>();
    if (!current) return 'conflict';
    if (current.mode === mode && current.severity === severity && current.timeZone === timeZone) return 'saved';

    const preserveBoundary = mode === 'active' && current.mode === mode && current.timeZone === timeZone;
    const nextRunAt = mode === 'active'
      ? (preserveBoundary ? current.nextRunAt : nextBoundary(cadence, now, timeZone, current.lastPeriodEnd))
      : null;
    if (mode === 'active' && nextRunAt === null) return 'invalid';

    const { meta } = await db.prepare(`UPDATE scheduled_report_settings
      SET mode = ?, severity = ?, time_zone = ?, revision = ?, next_run_at = ?, retry_not_before = 0
      WHERE cadence = ? AND revision = ? AND last_period_end IS ? AND next_run_at IS ?`)
      .bind(mode, severity, timeZone, crypto.randomUUID(), nextRunAt, cadence, revision, current.lastPeriodEnd, current.nextRunAt).run();
    if (meta.changes) return 'saved';
  }
  return 'conflict';
}

const availableDestination = `EXISTS (SELECT 1 FROM admin WHERE id = 1)
  AND EXISTS (SELECT 1 FROM notification_channels WHERE enabled = 1)`;
const noPendingDeliveries = `NOT EXISTS (SELECT 1 FROM notification_channels dest WHERE dest.enabled = 1
  AND EXISTS (SELECT 1 FROM notification_outbox pending WHERE pending.channel = dest.kind AND pending.state = 'pending'
    AND pending.scheduled_report_cadence = s.cadence))`;

export function scheduledReportDueQuery(db: D1Database, now: number): D1PreparedStatement {
  return db.prepare(`SELECT ${reportColumns}, s.time_zone AS timeZone, ${lastPeriodColumn}
    FROM scheduled_report_settings s WHERE s.mode = 'active' AND s.next_run_at <= ?1 AND s.retry_not_before <= ?1
      AND ${availableDestination} AND ${noPendingDeliveries}
    ORDER BY s.next_run_at, CASE s.cadence WHEN 'daily' THEN 0 WHEN 'weekly' THEN 1 ELSE 2 END LIMIT 1`).bind(now);
}

export function buildScheduledReportWindow(due: ScheduledReportDue, now: number): ScheduledReportWindow | null {
  if (due.mode !== 'active' || now < due.nextRunAt) return null;
  const { cadence, timeZone, lastPeriodEnd } = due;
  let endDay = calendarBoundary(cadence, now, timeZone);
  if (endDay === null) return null;
  const nextRunAt = nextBoundary(cadence, now, timeZone, lastPeriodEnd);
  if (nextRunAt === null) return null;

  // The two boundaries surrounding a skipped local date can be the same instant.
  for (let attempt = 0; attempt < 2; attempt++) {
    const startDay = shiftBoundary(cadence, endDay, -1);
    const startDate = dateLabel(startDay);
    const endDate = dateLabel(endDay);
    const bounds = measurementWindow(startDate, dateLabel(endDay - dayMilliseconds), timeZone);
    if (!bounds?.from || !bounds.to) return null;
    const endAt = Date.parse(bounds.to);
    if (bounds.from === bounds.to || endAt > now) {
      endDay = startDay;
      continue;
    }
    if (endAt < due.nextRunAt || (lastPeriodEnd !== null && endDate <= lastPeriodEnd)) return null;
    return { startDate, endDate, startAt: bounds.from, endAt: bounds.to, nextRunAt };
  }
  return null;
}

const currentDue = "s.cadence = ?1 AND s.revision = ?2 AND s.next_run_at = ?3 AND s.last_period_end IS ?4 AND s.mode = 'active'";

export async function rescheduleInvalidScheduledReport(db: D1Database, due: ScheduledReportDue, now: number): Promise<void> {
  const retryAt = nextBoundary(due.cadence, now, due.timeZone, due.lastPeriodEnd) ?? now + dayMilliseconds;
  await db.prepare(`UPDATE scheduled_report_settings AS s SET next_run_at = ?5, retry_not_before = 0 WHERE ${currentDue}`)
    .bind(due.cadence, due.revision, due.nextRunAt, due.lastPeriodEnd, retryAt).run();
}

export async function deferScheduledReportFailure(db: D1Database, due: ScheduledReportDue, now: number): Promise<void> {
  await db.prepare(`UPDATE scheduled_report_settings AS s SET retry_not_before = ?5
    WHERE ${currentDue} AND s.retry_not_before <= ?6`)
    .bind(due.cadence, due.revision, due.nextRunAt, due.lastPeriodEnd, now + snapshotRetryDelay, now).run();
}

export async function enqueueScheduledReport(
  db: D1Database, due: ScheduledReportDue, window: ScheduledReportWindow, payload: string, queuedAt = Date.now()
): Promise<boolean> {
  const endAt = Date.parse(window.endAt);
  const startAt = Date.parse(window.startAt);
  if (!Number.isSafeInteger(queuedAt) || !Number.isSafeInteger(window.nextRunAt)
      || !(startAt < endAt && endAt >= due.nextRunAt && endAt < window.nextRunAt && endAt <= queuedAt && window.startDate < window.endDate)) {
    return false;
  }
  const guard = `${currentDue} AND (s.last_period_end IS NULL OR s.last_period_end < ?5)`;
  const args = [due.cadence, due.revision, due.nextRunAt, due.lastPeriodEnd, window.endDate] as const;
  const [, advanced] = await db.batch([
    db.prepare(`INSERT INTO notification_outbox
      (channel, scheduled_report_cadence, scheduled_report_period_end, scheduled_report_payload, locale, time_zone, due_at)
      SELECT n.kind, s.cadence, ?5, ?6, a.locale, s.time_zone, ?7
      FROM scheduled_report_settings s CROSS JOIN notification_channels n CROSS JOIN admin a
      WHERE ${guard} AND n.enabled = 1 AND a.id = 1 AND ${noPendingDeliveries}`)
      .bind(...args, payload, queuedAt),
    db.prepare(`UPDATE scheduled_report_settings AS s SET last_period_end = ?5, next_run_at = ?6, retry_not_before = 0
      WHERE ${guard} AND EXISTS (SELECT 1 FROM notification_channels dest WHERE dest.enabled = 1
        AND EXISTS (SELECT 1 FROM notification_outbox queued WHERE queued.channel = dest.kind AND queued.state = 'pending'
          AND queued.scheduled_report_cadence = s.cadence AND queued.scheduled_report_period_end = ?5))`)
      .bind(...args, window.nextRunAt)
  ]);
  return Boolean(advanced.meta.changes);
}
