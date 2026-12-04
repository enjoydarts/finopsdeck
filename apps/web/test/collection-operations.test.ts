import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { test } from 'node:test';
import { createToken, encryptCredentials } from '../../../packages/core/src/security.ts';
import { enqueueConnection, runCollection, runScheduler, type CollectionJob } from '../src/lib/server/collector.ts';
import { loadConnectionCapabilities } from '../src/lib/server/capabilities.ts';
import { getCollectionDiagnostics, saveDailyQueueLimit } from '../src/lib/server/collection-operations.ts';
import { getBackfill, queueBackfill } from '../src/lib/server/history.ts';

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

test('an empty authorized history page records availability and a later denial replaces earlier capability evidence', async (t) => {
  let now = morning;
  t.mock.method(Date,'now',() => now);
  const {sqlite,env,db,sent,add,snapshot} = fixture();
  using close = { [Symbol.dispose]:() => sqlite.close() };
  const id = 'clickhouse';
  const organizationId = '00000000-0000-4000-8000-000000000001';
  const encryptionKey = createToken();
  env.DATA_ENCRYPTION_KEY_V1 = encryptionKey;
  add(id,{due:morning+3_600_000});
  sqlite.prepare("UPDATE connections SET provider_id='clickhouse_cloud' WHERE id=?").run(id);
  const encrypted = await encryptCredentials(encryptionKey,id,{organizationId,keyId:'fixture-id',apiKey:'fixture-key'});
  sqlite.prepare('INSERT INTO credentials VALUES (?,?)').run(id,encrypted);
  let denied = false;
  t.mock.method(globalThis,'fetch',async () => denied ? new Response(null,{status:403}) :
    Response.json({status:200,result:{grandTotalCHC:0,costs:[]}}));
  assert.equal(await queueBackfill(db,id,{first:'2026-11-27',last:'2026-11-27'}),true);
  assert.equal(await enqueueConnection(env,id),'queued');
  assert.equal(sent[0]?.historyDate,'2026-11-27');
  await runCollection(env,sent.shift());
  assert.equal((await getBackfill(db,id))?.status,'completed');
  assert.equal((await loadConnectionCapabilities(db,id))?.historicalUsage,'supported');
  assert.equal((await loadConnectionCapabilities(db,id))?.billing,'supported');
  assert.deepEqual(snapshot('SELECT metric_id FROM observations'),[]);

  denied = true;
  now += 3_600_000;
  assert.equal(await enqueueConnection(env,id),'queued');
  await runCollection(env,sent.shift());
  const capabilities = await loadConnectionCapabilities(db,id);
  for (const capability of ['billing','usage','historicalUsage','balance','resources'] as const) {
    assert.equal(capabilities?.[capability],'permission_required',capability);
  }
  const [connection] = snapshot('SELECT status,last_error,collection_sources FROM connections');
  assert.deepEqual([connection?.status,connection?.last_error],['partial','unauthorized']);
  assert.deepEqual(JSON.parse(String(connection?.collection_sources)),['usage_cost','inference_usage_cost','credit_balances']
    .map(id => ({id,status:'unavailable',error:'unauthorized'})));
});

test('Sentry keeps the Stats API response receipt and retires headroom only after a valid replacement', async (t) => {
  let now = morning, clock = morning;
  t.mock.method(Date,'now',() => now);
  const {sqlite,env,sent,add,snapshot} = fixture();
  using close = { [Symbol.dispose]:() => sqlite.close() };
  const encryptionKey = createToken();
  env.DATA_ENCRYPTION_KEY_V1 = encryptionKey;
  add('sentry');
  sqlite.exec("UPDATE connections SET provider_id='sentry' WHERE id='sentry'");
  const encrypted = await encryptCredentials(encryptionKey,'sentry',{organization:'fixture-org',apiKey:'fixture-key'});
  sqlite.prepare('INSERT INTO credentials VALUES (?,?)').run('sentry',encrypted);
  let mode = 'reported';
  t.mock.method(globalThis,'fetch',async (input:URL) => {
    const url = new URL(input);
    if (url.pathname.endsWith('/projects/')) {
      const endLink = new URL(url);
      endLink.searchParams.set('cursor','0:0:0');
      return Response.json([],{headers:{Link:'<' + endLink.href + '>; rel="next"; results="false"'}});
    }
    const start = url.searchParams.get('start'), end = url.searchParams.get('end');
    const body = {start,end,intervals:[start],groups:[]};
    if (url.searchParams.get('category') !== 'error') return Response.json(body);
    if (mode === 'failed') return Response.json({...body,partial:true});
    if (mode === 'missing') return Response.json(body);
    clock = now + 1_000;
    const stream = new ReadableStream<Uint8Array>({pull(controller) {
      clock = now + 15_000;
      controller.enqueue(new TextEncoder().encode(JSON.stringify(body)));
      controller.close();
    }},{highWaterMark:0});
    return new Response(stream,{headers:{'Content-Type':'application/json','X-Sentry-Rate-Limit-Limit':'100',
      'X-Sentry-Rate-Limit-Remaining':'0','X-Sentry-Rate-Limit-Reset':'1795950060'}});
  });
  const collect = async () => {
    clock = now;
    assert.equal(await enqueueConnection(env,'sentry',true),'queued');
    await runCollection(env,sent.shift(),() => new Date(clock).toISOString());
  };
  const metrics = () => snapshot(`SELECT metric_id,resource_id,observed_at,reset_at,value,coverage
    FROM metric_current WHERE metric_id GLOB 'sentry.api_stats_*' ORDER BY metric_id`);
  const measurements = [['sentry.api_stats_request_limit','100'],['sentry.api_stats_requests_remaining','0']]
    .map(([metric_id,value]) => ({metric_id,resource_id:'organization/fixture-org/accessible-projects',coverage:'resource',
      observed_at:'2026-11-29T11:00:01.000Z',reset_at:'2026-11-29T11:01:00.000Z',value}));
  await collect();
  assert.deepEqual(metrics(),measurements);
  assert.deepEqual(snapshot('SELECT last_collected_at FROM connections'),[{last_collected_at:'2026-11-29T11:00:15.000Z'}]);
  assert.deepEqual(snapshot('SELECT * FROM quota_windows'),[]);

  now += 3_600_000;
  mode = 'failed';
  await collect();
  assert.deepEqual(metrics(),measurements);

  now += 3_600_000;
  mode = 'missing';
  await collect();
  assert.deepEqual(metrics(),[]);
  assert.deepEqual(snapshot('SELECT metric_id FROM observations ORDER BY metric_id'),measurements.map(({metric_id})=>({metric_id})));
});
