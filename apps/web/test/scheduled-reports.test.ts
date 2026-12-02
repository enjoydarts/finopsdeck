import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { test } from 'node:test';
import {
  buildScheduledReportWindow, deferScheduledReportFailure, enqueueScheduledReport, getScheduledReports, saveScheduledReport,
  rescheduleInvalidScheduledReport, scheduledReportDueQuery, type ScheduledReportDue
} from '../src/lib/server/scheduled-reports.ts';

const midnight = Date.parse('2026-12-02T00:00:00Z');
const day = 86_400_000;

function fixture() {
  const sqlite = new DatabaseSync(':memory:');
  const migrations = new URL('../../../packages/db/migrations/', import.meta.url);
  for (const file of readdirSync(migrations).filter(file => file.endsWith('.sql')).sort()) {
    sqlite.exec(readFileSync(new URL(file, migrations), 'utf8'));
  }
  function prepare(sql: string, args: SQLInputValue[] = []) {
    const statement = sqlite.prepare(sql);
    return {
      bind: (...values: SQLInputValue[]) => prepare(sql, values),
      first: () => statement.get(...args) ?? null,
      all: () => ({ results: statement.all(...args) }),
      run: () => ({ meta: statement.run(...args) })
    };
  }
  const db = {
    prepare,
    batch(statements: ReturnType<typeof prepare>[]) {
      sqlite.exec('BEGIN');
      try {
        const results = statements.map(statement => statement.run());
        sqlite.exec('COMMIT');
        return results;
      } catch (error) {
        sqlite.exec('ROLLBACK');
        throw error;
      }
    }
  } as unknown as D1Database;
  const admin = () => sqlite.exec("INSERT INTO admin VALUES (1,'hash','https://admin.example','ja','Asia/Tokyo','USD','2026-01-01')");
  const channels = () => sqlite.exec("INSERT INTO notification_channels(kind,revision,encrypted,enabled) VALUES ('slack','r1','cipher',1),('discord','r2','cipher',1)");
  const save = (patch: Partial<ScheduledReportDue> = {}, now = midnight - 1000) => saveScheduledReport(db,
    { cadence: 'daily', mode: 'active', severity: 'all', timeZone: 'UTC', revision: '', ...patch }, now);
  const due = (now = midnight) => scheduledReportDueQuery(db, now).first<ScheduledReportDue>();
  const reports = () => sqlite.prepare(`SELECT channel, scheduled_report_cadence AS cadence, scheduled_report_payload AS payload,
    locale, time_zone AS timeZone, due_at AS dueAt FROM notification_outbox
    WHERE scheduled_report_cadence IS NOT NULL ORDER BY channel`).all();
  return { sqlite, db, admin, channels, save, due, reports };
}

function reportDue(nextRunAt: string, patch: Partial<ScheduledReportDue> = {}): ScheduledReportDue {
  return {
    cadence: 'daily', mode: 'active', severity: 'all', timeZone: 'UTC', revision: 'r1',
    nextRunAt: Date.parse(nextRunAt), lastPeriodEnd: null, ...patch
  };
}

test('each cadence inherits the administrator timezone until it is explicitly set', async () => {
  const { sqlite, db, admin, save } = fixture();
  try {
    assert.deepEqual((await getScheduledReports(db)).map(({ mode, timeZone }) => [mode, timeZone]), [
      ['off', 'UTC'], ['off', 'UTC'], ['off', 'UTC']
    ]);
    admin();
    assert.deepEqual((await getScheduledReports(db)).map(report => report.timeZone), ['Asia/Tokyo', 'Asia/Tokyo', 'Asia/Tokyo']);
    assert.equal(await save({ timeZone: 'invalid' }), 'invalid');
    assert.equal(await save({ timeZone: '+05:00' }), 'invalid');
    assert.equal(await save({ timeZone: 'America/New_York' }), 'saved');
    const [daily, weekly, monthly] = await getScheduledReports(db);
    assert.equal(daily.nextRunAt, Date.parse('2026-12-02T05:00:00Z'));
    assert.ok(daily.revision);
    assert.equal(weekly.timeZone, 'Asia/Tokyo');
    assert.equal(monthly.nextRunAt, null);
    assert.equal(await save({ timeZone: 'America/New_York' }), 'conflict');
    sqlite.exec("UPDATE admin SET time_zone = 'Europe/London'");
    assert.deepEqual((await getScheduledReports(db)).map(report => report.timeZone),
      ['America/New_York', 'Europe/London', 'Europe/London']);
  } finally { sqlite.close(); }
});

test('uses local day boundaries through DST changes and skips a nonexistent day', () => {
  const spring = '2026-03-09T04:00:00Z';
  assert.deepEqual(buildScheduledReportWindow(reportDue(spring, { timeZone: 'America/New_York' }), Date.parse(spring)), {
    startDate: '2026-03-08', endDate: '2026-03-09', startAt: '2026-03-08T05:00:00.000Z', endAt: '2026-03-09T04:00:00.000Z',
    nextRunAt: Date.parse('2026-03-10T04:00:00Z')
  });
  const autumn = '2026-11-02T05:00:00Z';
  assert.deepEqual(buildScheduledReportWindow(reportDue(autumn, { timeZone: 'America/New_York' }), Date.parse(autumn)), {
    startDate: '2026-11-01', endDate: '2026-11-02', startAt: '2026-11-01T04:00:00.000Z', endAt: '2026-11-02T05:00:00.000Z',
    nextRunAt: Date.parse('2026-11-03T05:00:00Z')
  });
  const skipped = '2011-12-30T10:00:00Z';
  assert.deepEqual(buildScheduledReportWindow(reportDue(skipped, { timeZone: 'Pacific/Apia' }), Date.parse(skipped)), {
    startDate: '2011-12-29', endDate: '2011-12-30', startAt: '2011-12-29T10:00:00.000Z', endAt: '2011-12-30T10:00:00.000Z',
    nextRunAt: Date.parse('2011-12-31T10:00:00Z')
  });
});

test('after downtime picks only the last completed ISO week or calendar month', () => {
  const now = Date.parse('2026-12-03T10:00:00Z');
  const earlier = '2026-09-01T00:00:00Z';
  assert.deepEqual(buildScheduledReportWindow(reportDue(earlier, { cadence: 'weekly', timeZone: 'Asia/Tokyo' }), now), {
    startDate: '2026-11-23', endDate: '2026-11-30', startAt: '2026-11-22T15:00:00.000Z', endAt: '2026-11-29T15:00:00.000Z',
    nextRunAt: Date.parse('2026-12-06T15:00:00Z')
  });
  assert.deepEqual(buildScheduledReportWindow(reportDue(earlier, { cadence: 'monthly', timeZone: 'Asia/Tokyo' }), now), {
    startDate: '2026-11-01', endDate: '2026-12-01', startAt: '2026-10-31T15:00:00.000Z', endAt: '2026-11-30T15:00:00.000Z',
    nextRunAt: Date.parse('2026-12-31T15:00:00Z')
  });
});

test('a single due cadence enqueues atomically and retains one pending delivery per destination', async () => {
  const { sqlite, db, admin, channels, save, due, reports } = fixture();
  try {
    await save();
    assert.equal(await due(), null);
    channels();
    assert.equal(await due(), null);
    admin();
    sqlite.exec("UPDATE notification_channels SET enabled = 0 WHERE kind = 'discord'");
    const report = await due();
    assert.ok(report);
    const window = buildScheduledReportWindow(report, midnight);
    assert.ok(window);
    const queuedAt = midnight + 1000;
    assert.equal(await enqueueScheduledReport(db, report, window, '{"v":1}', midnight - 1), false);
    const enqueue = () => enqueueScheduledReport(db, report, window, '{"v":1}', queuedAt);
    await assert.rejects(enqueueScheduledReport(db, report, window, JSON.stringify('€'.repeat(3000)), queuedAt), /CHECK constraint failed/);
    assert.deepEqual(await due(), report);
    assert.equal(reports().length, 0);
    sqlite.exec(`CREATE TRIGGER stop_schedule BEFORE UPDATE OF last_period_end ON scheduled_report_settings
      WHEN NEW.last_period_end <> OLD.last_period_end OR OLD.last_period_end IS NULL
      BEGIN SELECT RAISE(ABORT,'interrupted'); END`);
    await assert.rejects(enqueue(), /interrupted/);
    assert.equal(reports().length, 0);
    assert.deepEqual(await due(), report);
    sqlite.exec('DROP TRIGGER stop_schedule');
    assert.deepEqual(await Promise.all([enqueue(), enqueue()]), [true, false]);
    assert.deepEqual(reports().map(row => ({ ...row })), [
      { channel: 'slack', cadence: 'daily', payload: '{"v":1}', locale: 'ja', timeZone: 'UTC', dueAt: queuedAt }
    ]);
    assert.equal(await due(), null);
    assert.equal(sqlite.prepare("SELECT last_test_at FROM notification_channels WHERE kind='slack'").get()?.last_test_at, null);
    sqlite.exec("INSERT INTO notification_outbox(channel, locale, time_zone, due_at) VALUES ('slack','ja','Asia/Tokyo',0)");
    assert.equal(await due(midnight + day), null);
    sqlite.exec("DELETE FROM notification_outbox WHERE scheduled_report_cadence='daily'");
    const next = await due(midnight + day);
    assert.ok(next);
    const nextWindow = buildScheduledReportWindow(next, midnight + day);
    assert.ok(nextWindow);
    assert.equal(await enqueueScheduledReport(db, next, nextWindow, '{"v":2}', midnight + day), true);
    assert.equal(reports().length, 1);
    assert.equal(reports()[0].payload, '{"v":2}');
    assert.equal(await due(midnight + day), null);
  } finally { sqlite.close(); }
});

test('a pending destination defers its next complete report without advancing the shared period', async () => {
  const { sqlite, db, admin, channels, save, due, reports } = fixture();
  try {
    admin();
    channels();
    await save();
    const daily = await due();
    assert.ok(daily);
    const first = buildScheduledReportWindow(daily, midnight);
    assert.ok(first);
    assert.equal(await enqueueScheduledReport(db, daily, first, '{"v":1}', midnight), true);
    sqlite.exec("DELETE FROM notification_outbox WHERE channel='discord' AND scheduled_report_cadence='daily'");
    const blocked = {...daily,nextRunAt:midnight+day,lastPeriodEnd:first.endDate};
    const second = buildScheduledReportWindow(blocked,midnight+day);
    assert.ok(second);
    assert.equal(await enqueueScheduledReport(db,blocked,second,'{"v":2}',midnight+day),false);
    assert.equal(await due(midnight+day),null);
    assert.deepEqual(reports().map(row=>row.payload),['{"v":1}']);
    sqlite.exec("DELETE FROM notification_outbox WHERE channel='slack' AND scheduled_report_cadence='daily'");
    assert.deepEqual({...await due(midnight+day)},blocked);
    assert.equal(await enqueueScheduledReport(db,blocked,second,'{"v":2}',midnight+day),true);
    assert.deepEqual(reports().map(row=>row.payload),['{"v":2}','{"v":2}']);
  } finally { sqlite.close(); }
});

test('schedule changes cancel pending deliveries and preserve the completed local date across timezone changes', async () => {
  const { sqlite, db, admin, channels, save, due, reports } = fixture();
  try {
    admin();
    channels();
    await save({ timeZone: 'Asia/Tokyo' }, Date.parse('2026-12-01T03:00:00Z'));
    const report = await due();
    assert.ok(report);
    const window = buildScheduledReportWindow(report, midnight);
    assert.ok(window);
    assert.equal(window.endDate, '2026-12-02');
    assert.equal(await enqueueScheduledReport(db, report, window, '{}', midnight), true);
    sqlite.exec("UPDATE notification_outbox SET lease_token='leased'");
    assert.equal(await save({ timeZone: report.timeZone, revision: report.revision }, midnight), 'saved');
    assert.equal(reports().length, 2);
    assert.equal(await save({ timeZone: 'America/Los_Angeles', revision: report.revision }, midnight), 'saved');
    assert.equal(reports().length, 0);
    const [updated] = await getScheduledReports(db);
    assert.equal(updated.nextRunAt, Date.parse('2026-12-03T08:00:00Z'));
    assert.equal(await due(Date.parse('2026-12-02T08:00:00Z')), null);
    assert.equal(await enqueueScheduledReport(db, report, window, '{}', midnight), false);
    assert.equal(await save({ mode: 'muted', timeZone: updated.timeZone, revision: updated.revision }, midnight), 'saved');
    const [muted] = await getScheduledReports(db);
    assert.equal(muted.nextRunAt, null);
    const resumeAt = midnight + 30 * day + 10 * 60 * 60_000;
    assert.equal(await due(resumeAt), null);
    assert.equal(await save({ timeZone: muted.timeZone, revision: muted.revision }, resumeAt), 'saved');
    assert.equal(await due(resumeAt), null);
    assert.equal((await getScheduledReports(db))[0].nextRunAt, Date.parse('2027-01-02T08:00:00Z'));
  } finally { sqlite.close(); }
});

test('an unavailable stored timezone defers its cadence without blocking other due reports', async () => {
  const { sqlite, db, admin, channels, save, due } = fixture();
  try {
    admin();
    channels();
    await save();
    await save({ cadence: 'weekly' }, Date.parse('2026-11-29T00:00:00Z'));
    sqlite.exec("UPDATE scheduled_report_settings SET time_zone = 'Unavailable/Zone' WHERE cadence = 'weekly'");

    const first = await due();
    assert.ok(first);
    assert.equal(first.cadence, 'weekly');
    assert.equal(buildScheduledReportWindow(first, midnight), null);
    await rescheduleInvalidScheduledReport(db, first, midnight);
    assert.equal((await due())?.cadence, 'daily');
  } finally { sqlite.close(); }
});

test('a failed snapshot can retry its period after the other due cadence runs', async () => {
  const { sqlite, db, admin, channels, save, due } = fixture();
  try {
    admin();
    channels();
    await save();
    await save({ cadence: 'weekly' }, Date.parse('2026-11-29T00:00:00Z'));
    const weekly = await due();
    assert.ok(weekly);
    assert.equal(weekly.cadence, 'weekly');
    await deferScheduledReportFailure(db, weekly, midnight);
    const daily = await due();
    assert.ok(daily);
    assert.equal(daily.cadence, 'daily');
    const dailyWindow = buildScheduledReportWindow(daily, midnight);
    assert.ok(dailyWindow);
    assert.equal(await enqueueScheduledReport(db, daily, dailyWindow, '{}', midnight), true);
    const retryAt = midnight + 15 * 60_000;
    assert.equal(await due(retryAt - 1), null);
    assert.deepEqual(await due(retryAt), weekly);
  } finally { sqlite.close(); }
});
