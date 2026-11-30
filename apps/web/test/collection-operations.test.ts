import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { test } from 'node:test';
import { enqueueConnection, runScheduler, type CollectionJob } from '../src/lib/server/collector.ts';
import { getCollectionDiagnostics, saveDailyQueueLimit } from '../src/lib/server/collection-operations.ts';

const migrations = new URL('../../../packages/db/migrations/', import.meta.url);
const morning = Date.parse('2026-11-29T11:00:00.000Z');

function fixture() {
  const sqlite = new DatabaseSync(':memory:');
  for (const migration of readdirSync(migrations).filter((file) => file.endsWith('.sql')).sort()) {
    sqlite.exec(readFileSync(new URL(migration, migrations), 'utf8'));
  }
  function prepare(query: string, args: SQLInputValue[] = []) {
    const stmt = sqlite.prepare(query);
    return {
      bind: (...values: SQLInputValue[]) => prepare(query, values),
      run: async () => ({ meta: stmt.run(...args) }),
      first: async () => stmt.get(...args) ?? null,
      all: async () => ({ results: stmt.all(...args) })
    };
  }
  const db = {
    prepare,
    async batch(stmts: ReturnType<typeof prepare>[]) {
      sqlite.exec('BEGIN');
      try {
        const results = [];
        for (const stmt of stmts) results.push(await stmt.run());
        sqlite.exec('COMMIT');
        return results;
      } catch (error) {
        sqlite.exec('ROLLBACK');
        throw error;
      }
    }
  } as unknown as D1Database;
  const sent: CollectionJob[] = [];
  let failNextSend = false;
  const env = {
    DB: db,
    COLLECT_QUEUE: {
      async send(job: CollectionJob) {
        sent.push(job);
        if (failNextSend) {
          failNextSend = false;
          throw new Error('queue_delivery_uncertain');
        }
      }
    }
  } as Env;

  const add = (id: string, options: { status?: string; due?: number; lease?: number; lastCollection?: string } = {}) =>
    sqlite.prepare(`INSERT INTO connections(
      id, provider_id, label, status, created_at, due_at, lease_until, last_collected_at
    ) VALUES (?, 'fixture', 'Private connection', ?, '2026-11-01', ?, ?, ?)`)
      .run(id, options.status ?? 'connected', options.due ?? morning - 60_000, options.lease ?? null, options.lastCollection ?? null);

  return {
    sqlite, env, db, sent, add,
    failNextSend: () => { failNextSend = true; },
    snapshot: (sql: string) => sqlite.prepare(sql).all().map((row) => ({ ...row }))
  };
}

test('a daily limit below one job blocks the first reservation and the scheduler leaves due work waiting', async (t) => {
  t.mock.method(Date, 'now', () => morning);
  const { sqlite, db, env, sent, add, snapshot } = fixture();
  try {
    const initial = await getCollectionDiagnostics(db, morning);
    assert.equal(initial.queue.dailyLimit, 6000);
    assert.equal(await saveDailyQueueLimit(db, '0', '11'), 'saved');
    add('manual');
    add('scheduled');
    assert.equal(await enqueueConnection(env, 'manual', true), 'budget');
    await runScheduler(env);
    assert.deepEqual(sent, []);
    assert.deepEqual(snapshot('SELECT day, reserved_operations FROM queue_budget'), []);
    assert.deepEqual(snapshot("SELECT lease_token, last_attempt_at FROM connections WHERE id = 'scheduled'"),
      [{ lease_token: null, last_attempt_at: null }]);
    const { queue, collection } = await getCollectionDiagnostics(db, morning);
    assert.equal(queue.reservedOperations, 0);
    assert.equal(collection.due, 2);
    assert.equal(collection.inFlight, 0);
    assert.equal(collection.state, 'budget_blocked');
    assert.equal(queue.resetsAt, '2026-11-30T00:00:00.000Z');

    assert.equal(await saveDailyQueueLimit(db, '1', '12'), 'saved');
    await runScheduler(env);
    assert.equal(sent.length, 1);
    const resumed = await getCollectionDiagnostics(db, morning);
    assert.equal(resumed.queue.reservedOperations, 12);
    assert.equal(resumed.collection.due, 1);
    assert.equal(resumed.collection.inFlight, 1);
  } finally { sqlite.close(); }
});

test('concurrent enqueue attempts cannot exceed the UTC-day budget', async (t) => {
  let now = morning;
  t.mock.method(Date, 'now', () => now);
  const { sqlite, db, env, sent, add, snapshot } = fixture();
  try {
    assert.equal(await saveDailyQueueLimit(db, '0', '25'), 'saved');
    assert.equal(await saveDailyQueueLimit(db, '0', '6000'), 'changed');
    assert.equal(await saveDailyQueueLimit(db, '1', '6001'), 'invalid');
    for (const id of ['a', 'b', 'c', 'd', 'later']) add(id);
    const results = await Promise.all(['a', 'b', 'c', 'd'].map((id) => enqueueConnection(env, id)));
    assert.equal(results.filter((result) => result === 'queued').length, 2);
    assert.equal(results.filter((result) => result === 'budget').length, 2);
    assert.equal(sent.length, 2);
    assert.deepEqual(snapshot('SELECT day, reserved_operations FROM queue_budget'), [
      { day: '2026-11-29', reserved_operations: 24 }
    ]);
    now = Date.parse('2026-11-30T00:00:00.000Z');
    assert.equal(await enqueueConnection(env, 'later'), 'queued');
    assert.deepEqual(snapshot('SELECT day, reserved_operations FROM queue_budget ORDER BY day'), [
      { day: '2026-11-29', reserved_operations: 24 },
      { day: '2026-11-30', reserved_operations: 12 }
    ]);
  } finally { sqlite.close(); }
});

test('uncertain sends retain their reservations and diagnostics do not count leased or paused connections as due', async (t) => {
  t.mock.method(Date, 'now', () => morning);
  const { sqlite, db, env, add, failNextSend, snapshot } = fixture();
  try {
    assert.equal(await saveDailyQueueLimit(db, '0', '12'), 'saved');
    add('due', { lastCollection: '2026-11-29T09:00:00.000Z' });
    add('oldest', { due: morning - 120_000 });
    add('leased', { lease: morning + 60_000 });
    add('paused', { status: 'paused', due: morning - 300_000, lastCollection: '2026-11-29T10:00:00.000Z' });
    add('future', { due: morning + 120_000 });
    failNextSend();
    assert.equal(await enqueueConnection(env, 'due'), 'unavailable');
    const { queue, collection } = await getCollectionDiagnostics(db, morning);
    assert.equal(queue.dailyLimit, 12);
    assert.equal(queue.reservedOperations, 12);
    assert.deepEqual(collection, {
      due: 2, inFlight: 1, paused: 1,
      oldestDueAt: '2026-11-29T10:58:00.000Z',
      nextScheduledAt: '2026-11-29T11:02:00.000Z',
      lastCollectedAt: '2026-11-29T10:00:00.000Z', state: 'budget_blocked'
    });
    assert.deepEqual(snapshot("SELECT lease_token FROM connections WHERE id='due'"), [{ lease_token: null }]);
    assert.equal(await saveDailyQueueLimit(db, '1', '0'), 'saved');
    const lowered = await getCollectionDiagnostics(db, morning);
    assert.equal(lowered.queue.reservedOperations, 12);
    assert.equal(lowered.queue.remainingOperations, 0);
  } finally { sqlite.close(); }
});
