import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { test } from 'node:test';
import { evaluateDailyCostAnomaly } from '../../../packages/pricing/src/index.ts';
import {
  acknowledgeCostAnomaly, activeCostAnomaly, applyCostAnomalyAssessment, costAnomalyPendingWrite,
  loadCostAnomalyIncidents, nextCostAnomalyPending
} from '../src/lib/server/cost-anomaly-incidents.ts';

const dayMs = 86_400_000;
const connectionId = 'anthropic-one';
const start = '2026-11-29';
const stamp = (date: string, hour = 12) => new Date(Date.parse(date) + dayMs + hour * 3_600_000).toISOString();
const dateAfter = (date: string, days: number) => new Date(Date.parse(date) + days * dayMs).toISOString().slice(0, 10);

function assessment(date: string, observed: string | null, baseline = '10') {
  return evaluateDailyCostAnomaly({
    date, currency: 'USD', minimumAbsoluteIncrease: '1', minimumRelativeIncreaseBps: 5000,
    samples: [{ date, amount: observed }, ...Array.from({ length: 7 }, (_, index) =>
      ({ date: dateAfter(date, -3 - index), amount: baseline }))]
  });
}

function fixture() {
  const sqlite = new DatabaseSync(':memory:');
  const migrations = new URL('../../../packages/db/migrations/', import.meta.url);
  for (const migration of readdirSync(migrations).filter(name => name.endsWith('.sql')).sort()) {
    sqlite.exec(readFileSync(new URL(migration, migrations), 'utf8'));
  }
  function prepare(query: string, args: SQLInputValue[] = []) {
    const statement = sqlite.prepare(query);
    return {
      bind: (...values: SQLInputValue[]) => prepare(query, values),
      first: async () => statement.get(...args) ?? null,
      all: async () => ({ results: statement.all(...args) }),
      run: () => ({ meta: statement.run(...args) })
    };
  }
  let beforeBatch: (() => void) | undefined;
  const db = {
    prepare,
    batch(statements: ReturnType<typeof prepare>[]) {
      const callback = beforeBatch;
      beforeBatch = undefined;
      callback?.();
      sqlite.exec('BEGIN');
      try {
        const results = statements.map((statement) => statement.run());
        sqlite.exec('COMMIT');
        return results;
      } catch (cause) {
        sqlite.exec('ROLLBACK');
        throw cause;
      }
    }
  } as unknown as D1Database;
  const connect = (id: string) => sqlite.prepare(`INSERT INTO connections
    (id,provider_id,label,status,created_at,due_at,lease_token)
    VALUES (?,'anthropic','Synthetic Anthropic','connected','2026-11-01',0,'lease')`).run(id);
  connect(connectionId);

  function markerWrite(date: string, options: { generation?: number; leaseToken?: string; hour?: number; historyDate?: string } = {}) {
    return costAnomalyPendingWrite(db, {
      connectionId, generation: options.generation ?? 0, leaseToken: options.leaseToken ?? 'lease',
      observedAt: stamp(date, options.hour), historyDate: options.historyDate
    }, date);
  }
  async function mark(date: string, options?: Parameters<typeof markerWrite>[1]) {
    await db.batch([markerWrite(date, options)]);
    return nextCostAnomalyPending(db, new Date(stamp(date)));
  }
  async function record(date: string, observed: string | null, baseline?: string) {
    const pending = await mark(date);
    assert.ok(pending, 'Expected work for ' + date);
    return applyCostAnomalyAssessment(db, pending, assessment(date, observed, baseline), { assessedAt: stamp(date) });
  }
  return {
    sqlite, db, connect, mark, markerWrite, record,
    beforeNextBatch: (callback: () => void) => { beforeBatch = callback; },
    [Symbol.dispose]: () => sqlite.close()
  };
}

test('concurrent consumers persist one immutable incident and reject replay of the assessed day', async () => {
  using f = fixture();
  const pending = await f.mark(start);
  assert.ok(pending);
  const reading = assessment(start, '17.12345678901234567890');
  const options = { assessedAt: stamp(start) };
  const results = await Promise.all([
    applyCostAnomalyAssessment(f.db, pending, reading, options),
    applyCostAnomalyAssessment(f.db, pending, reading, options)
  ]);
  assert.deepEqual(results.toSorted(), ['opened', 'stale']);
  const incident = await activeCostAnomaly(f.db, connectionId);
  assert.ok(incident);
  assert.equal(incident.recoveryThreshold, '10');
  assert.equal(incident.openedDay, start);
  assert.equal(incident.lastAnomalyDay, start);
  const stored = f.sqlite.prepare('SELECT opening_assessment FROM cost_anomaly_incidents WHERE id=?').get(incident.id)!;
  assert.deepEqual(JSON.parse(String(stored.opening_assessment)), reading);
  assert.equal(incident.observed, '17.1234567890123456789');
  assert.throws(() => f.sqlite.prepare("UPDATE cost_anomaly_incidents SET recovery_threshold='20' WHERE id=?")
    .run(incident.id), /immutable/);
  assert.equal(await f.mark(start), null);
  assert.equal(await applyCostAnomalyAssessment(f.db, pending, reading, options), 'stale');
  assert.equal(await f.mark(dateAfter(start, -1)), null);
});

test('recovery is inclusive at the frozen amount and does not overwrite acknowledgment or opening evidence', async () => {
  using f = fixture();
  assert.equal(await f.record(start, '16'), 'opened');
  const opened = await activeCostAnomaly(f.db, connectionId);
  assert.ok(opened);
  assert.equal(await acknowledgeCostAnomaly(f.db, opened.id, stamp(start, 13)), true);
  assert.equal(await acknowledgeCostAnomaly(f.db, opened.id, stamp(start, 14)), true);
  assert.equal((await activeCostAnomaly(f.db, connectionId))?.resolvedAt, null);

  assert.equal(await f.record(dateAfter(start, 1), '10.000001', '100'), 'assessed');
  assert.equal((await activeCostAnomaly(f.db, connectionId))?.healthyDays, 0);
  assert.equal(await f.record(dateAfter(start, 2), '10.000000001', '100'), 'assessed');
  const day = dateAfter(start, 3);
  assert.equal(await f.record(day, '10', '100'), 'assessed');
  assert.equal((await activeCostAnomaly(f.db, connectionId))?.healthyDays, 1);
  const resolvedDay = dateAfter(start, 4);
  const pending = await f.mark(resolvedDay);
  assert.ok(pending);
  assert.equal(await applyCostAnomalyAssessment(f.db, pending, assessment(resolvedDay, '10', '100'),
    { assessedAt: stamp(resolvedDay) }), 'resolved');
  assert.equal(await activeCostAnomaly(f.db, connectionId), null);
  assert.equal(await f.mark(resolvedDay), null);
  assert.equal(await applyCostAnomalyAssessment(f.db, pending, assessment(resolvedDay, '30'),
    { assessedAt: stamp(resolvedDay, 13) }), 'stale');
  const stored = f.sqlite.prepare(`SELECT opening_assessment,acknowledged_at,resolved_day,resolved_at
    FROM cost_anomaly_incidents WHERE id=?`).get(opened.id);
  assert.deepEqual({ ...stored }, {
    opening_assessment: JSON.stringify(assessment(start, '16')),
    acknowledged_at: stamp(start, 13), resolved_day: resolvedDay, resolved_at: stamp(resolvedDay)
  });
  assert.equal(await f.record(dateAfter(start, 5), '16'), 'opened');
  const entries = await loadCostAnomalyIncidents(f.db);
  assert.equal(entries.length, 2);
  assert.notEqual(entries[0].id, opened.id);
  assert.equal(entries[0].connectionLabel, 'Synthetic Anthropic');
  assert.equal(entries[0].kind, 'spike');
  assert.equal(entries[1].id, opened.id);
  assert.equal(entries[1].resolvedDay, resolvedDay);
});

test('missing and reset-gap days interrupt recovery and explicit zero can recover a new-spend incident', async () => {
  using f = fixture();
  assert.equal(await f.record(start, '2', '0'), 'opened');
  assert.equal((await activeCostAnomaly(f.db, connectionId))?.recoveryThreshold, '0');
  assert.equal(await f.record(dateAfter(start, 1), '0', '0'), 'assessed');
  assert.equal(await f.record(dateAfter(start, 2), null, '0'), 'assessed');
  assert.equal((await activeCostAnomaly(f.db, connectionId))?.healthyDays, 0);
  assert.equal(await f.record(dateAfter(start, 3), '0', '0'), 'assessed');
  assert.equal(await f.record(dateAfter(start, 5), '0', '0'), 'assessed');
  assert.equal((await activeCostAnomaly(f.db, connectionId))?.healthyDays, 1);
  assert.equal(await f.record(dateAfter(start, 6), '0', '0'), 'resolved');
});

test('pending generation and unambiguous Anthropic scope are enforced at recording and consumption', async () => {
  using f = fixture();
  assert.equal(await f.mark(start, { leaseToken: 'stale' }), null);
  assert.equal(await f.mark(start, { historyDate: start }), null);
  const stale = await f.mark(start);
  assert.ok(stale);
  f.sqlite.exec("UPDATE connections SET generation=1 WHERE id='anthropic-one'");
  assert.equal(await nextCostAnomalyPending(f.db, new Date(stamp(start))), null);
  assert.equal(await applyCostAnomalyAssessment(f.db, stale, assessment(start, '20'), { assessedAt: stamp(start) }), 'stale');
  const pending = await f.mark(start, { generation: 1 });
  assert.ok(pending);
  f.connect('two');
  assert.equal(await nextCostAnomalyPending(f.db, new Date(stamp(start))), null);
  assert.equal(await applyCostAnomalyAssessment(f.db, pending, assessment(start, '20'), { assessedAt: stamp(start) }), 'stale');
  assert.equal(await activeCostAnomaly(f.db, connectionId), null);
});

test('a generation reset interrupts recovery even on adjacent control days', async () => {
  using f = fixture();
  await f.record(start, '20');
  await f.record(dateAfter(start, 1), '10');
  f.sqlite.exec("UPDATE connections SET generation=1 WHERE id='anthropic-one'");
  const date = dateAfter(start, 2);
  const pending = await f.mark(date, { generation: 1 });
  assert.ok(pending);
  assert.equal(await applyCostAnomalyAssessment(f.db, pending, assessment(date, '10'), { assessedAt: stamp(date) }), 'assessed');
  assert.equal((await activeCostAnomaly(f.db, connectionId))?.healthyDays, 1);
});

test('a scope change after the incident read still blocks the batch at its write guard', async () => {
  using f = fixture();
  const pending = await f.mark(start);
  assert.ok(pending);
  f.beforeNextBatch(() => f.connect('during-assessment'));
  assert.equal(await applyCostAnomalyAssessment(f.db, pending, assessment(start, '20'), { assessedAt: stamp(start) }), 'stale');
  assert.deepEqual(await loadCostAnomalyIncidents(f.db), []);
  f.sqlite.exec("DELETE FROM connections WHERE id='during-assessment'");
  assert.equal((await nextCostAnomalyPending(f.db, new Date(stamp(start))))?.token, pending.token);
});

test('coalesced work invalidates stale tokens and a failed batch leaves the incident and marker retryable', async () => {
  using f = fixture();
  const obsolete = await f.mark(start);
  const newerSameDay = await f.mark(start, { hour: 13 });
  assert.ok(obsolete && newerSameDay);
  assert.notEqual(obsolete.token, newerSameDay.token);
  assert.equal(await applyCostAnomalyAssessment(f.db, obsolete, assessment(start, '20'), { assessedAt: stamp(start) }), 'stale');

  const next = dateAfter(start, 1);
  const pending = await f.mark(next);
  assert.ok(pending);
  assert.equal(await f.mark(start, { hour: 14 }), null);
  assert.equal(await applyCostAnomalyAssessment(f.db, newerSameDay, assessment(start, '20'),
    { assessedAt: stamp(start, 13) }), 'stale');
  assert.equal(await applyCostAnomalyAssessment(f.db, pending, assessment(start, '20'),
    { assessedAt: stamp(next) }), 'stale');
  f.sqlite.exec(`CREATE TRIGGER simulate_failure BEFORE UPDATE OF last_assessed_day ON cost_anomaly_progress
    BEGIN SELECT RAISE(ABORT,'test_progress_failure'); END;`);
  await assert.rejects(applyCostAnomalyAssessment(f.db, pending, assessment(next, '20'),
    { assessedAt: stamp(next) }), /test_progress_failure/);
  assert.equal(await activeCostAnomaly(f.db, connectionId), null);
  assert.equal((await nextCostAnomalyPending(f.db, new Date(stamp(next))))?.token, pending.token);

  f.sqlite.exec('DROP TRIGGER simulate_failure');
  assert.equal(await applyCostAnomalyAssessment(f.db, pending, assessment(next, '20'), { assessedAt: stamp(next) }), 'opened');
  assert.equal(await nextCostAnomalyPending(f.db, new Date(stamp(next))), null);
});
