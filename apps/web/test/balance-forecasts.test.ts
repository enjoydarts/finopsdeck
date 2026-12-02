import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { mapCostRecords } from '../../../packages/providers/src/cost-mapping.ts';
import { costRecordWrites } from '../src/lib/server/cost-records.ts';
import { loadBalanceForecasts, matmulEmptyDayWrites } from '../src/lib/server/balance-forecasts.ts';

const observedAt = '2026-12-02T12:00:00.000Z';
const date = (offset: number) => new Date(Date.parse('2026-12-02') + offset * 86_400_000).toISOString().slice(0, 10);
const sources = JSON.stringify(['matmul-billing', 'matmul-ledger'].map(id => ({ id, status: 'available' })));
const money = (amount: string) => ({ amount, currency: 'USD' });
const metric = 'matmul_cloud.daily_posted_usage_cost';

function database() {
  const db = new DatabaseSync(':memory:');
  for (const name of ['0001_initial', '0014_collection_history', '0015_cost_records', '0037_reported_cost_dates']) {
    db.exec(readFileSync(new URL('../../../packages/db/migrations/' + name + '.sql', import.meta.url), 'utf8'));
  }
  return db;
}

function adapter(db: DatabaseSync) {
  return { prepare(sql: string) {
    return { bind(...args: (string | number | null)[]) {
      const statement = db.prepare(sql);
      return { all: async () => ({ results: statement.all(...args) }), run: () => statement.run(...args) };
    } };
  } } as unknown as D1Database;
}

function wallet(db: DatabaseSync, connectionId = 'a', amount = '80') {
  db.prepare(`INSERT INTO connections (id, provider_id, label, status, created_at, due_at, lease_token, last_collected_at, collection_sources)
    VALUES (?, 'matmul_cloud', ?, 'connected', '2026-01-01', 0, 'test', ?, ?)`).run(connectionId, 'Wallet ' + connectionId, observedAt, sources);
  const instant = db.prepare(`INSERT INTO metric_current (connection_id, resource_id, metric_id, kind, value, unit, currency, source,
    quality, coverage, completeness, observed_at) VALUES (?, 'account', ?, ?, ?, ?, ?, 'api', 'actual', 'account', 'complete', ?)`);
  instant.run(connectionId, 'matmul_cloud.credit_balance', 'balance', amount, 'money', 'USD', observedAt);
  instant.run(connectionId, 'matmul_cloud.account_frozen', 'gauge', '0', 'count', '', observedAt);
}

async function debit(db: DatabaseSync, offset: number, value: string, connectionId = 'a', receivedAt = date(offset + 1) + 'T00:00:00.000Z') {
  const record = await mapCostRecords('matmul_cloud', connectionId, [{ resourceId: 'account', metricId: metric, kind: 'cost', value, unit: 'money',
    currency: 'USD', source: 'api', quality: 'actual', coverage: 'account', completeness: 'complete', observedAt: receivedAt, reportedDate: date(offset) }]);
  assert.equal(record.length, 1);
  for (const statement of costRecordWrites(adapter(db), { connectionId, leaseToken: 'test', generation: 0 }, record)) await statement.run();
}

async function sample(db: DatabaseSync, amounts: string[], connectionId = 'a') {
  for (const [index, value] of amounts.entries()) {
    const offset = index - amounts.length;
    await debit(db, offset, value, connectionId, offset === -1 ? observedAt : undefined);
  }
}

async function load(db: DatabaseSync, now = observedAt, connectionId?: string) {
  db.exec('PRAGMA query_only=ON');
  try { return await loadBalanceForecasts(adapter(db), { now: new Date(now), connectionId }); }
  finally { db.exec('PRAGMA query_only=OFF'); }
}

test('forecasts from seven complete posting days on one wallet and scores an earlier seven-day prediction', async () => {
  using db = database();
  wallet(db);
  await sample(db, ['6', '0', '1', '2', '3', '4', '5', '6', '7']);
  const { rows: [row], truncated } = await load(db);
  assert.equal(truncated, false);
  assert.equal(row?.reason, 'projected');
  assert.equal(row.connectionLabel, 'Wallet a');
  assert.equal(row.sourceRef, 'https://matmul.cloud/docs/api#billing');
  assert.equal(row.observedAt, observedAt);
  assert.deepEqual([row.sampleStart, row.sampleEnd, row.observedDays], ['2026-11-25', '2026-12-02', 7]);
  assert.deepEqual(row.balance, money('80'));
  assert.deepEqual(row.averageDailyDebit, money('4'));
  assert.equal(row.exhaustionAt, '2026-12-22T12:00:00.000Z');
  assert.deepEqual(row.scenarioRange, { earliestAt: '2026-12-13T22:17:08.572Z', latestAt: '2027-02-20T12:00:00.000Z' });
  assert.deepEqual(row.backtest, { date: '2026-12-01', absoluteError: money('4') });
  // The persisted ledger holds only the most recent receipt. A later revision cannot train a historical prediction.
  await debit(db, -3, '5', 'a', '2026-12-01T00:00:00.000Z');
  assert.equal((await load(db)).rows[0]?.backtest, null);
});

test('keeps explicit zero debits distinct from a gap and excludes other connections, current day and wallet movements', async () => {
  using db = database();
  wallet(db); wallet(db, 'b');
  await sample(db, Array(7).fill('0'));
  const zero = (await load(db, undefined, 'a')).rows[0]!;
  assert.equal(zero.reason, 'no_drain'); assert.deepEqual(zero.averageDailyDebit, money('0')); assert.equal(zero.exhaustionAt, null);
  await debit(db, -2, '7', 'a', date(-1) + 'T03:00:00.000Z');
  assert.deepEqual((await load(db, undefined, 'a')).rows[0]?.scenarioRange,
    { earliestAt: '2026-12-13T22:17:08.572Z', latestAt: null });
  db.prepare('DELETE FROM cost_records WHERE reported_date = ?').run(date(-3));
  await debit(db, -3, '1000', 'b');
  db.prepare(`UPDATE cost_records SET connection_id = 'a', metric_id = 'matmul_cloud.daily_refund', reported_cost = '-1000'
    WHERE connection_id = 'b'`).run();
  await debit(db, -3, '8', 'b');
  await debit(db, 0, '10000');
  const report = await load(db, undefined, 'a');
  assert.equal(report.rows.length, 1);
  assert.equal(report.rows[0]?.reason, 'incomplete_history'); assert.equal(report.rows[0]?.observedDays, 6);
  assert.equal(report.rows[0]?.averageDailyDebit, null); assert.equal(report.rows[0]?.exhaustionAt, null);
  assert.deepEqual((await load(db, undefined, 'absent')).rows, []);
});

test('requires exact provenance, closed posting dates and an as-of ledger receipt', async () => {
  using db = database(); wallet(db);
  await sample(db, Array(7).fill('2'));
  for (const replacement of ["completeness='partial'", "billing_currency='EUR'", "source_ref='other'", "source_type='estimate'",
    "mapping_version='matmul_cloud/0'", "resource_id='ins_other'", "scope='resource'", "billed_cost='7'", "charge_period_end='2026-12-01'",
    "observed_at='2026-11-25T23:59:59.000Z'", "reported_cost='2.005'", "reported_cost='-0.01'", "source_record_key='other-key'",
    "observed_at='2026-12-02T12:00:00.001Z'"]) {
    db.exec('SAVEPOINT change');
    db.prepare('UPDATE cost_records SET ' + replacement + ' WHERE reported_date=?').run(date(-7));
    const [row] = (await load(db)).rows;
    assert.equal(row?.reason, 'incomplete_history', replacement); assert.equal(row.observedDays, 6);
    db.exec('ROLLBACK TO change; RELEASE change');
  }
});

test('requires a current ready wallet, the actual balance, and its co-observed unfrozen flag', async () => {
  using db = database(); wallet(db); await sample(db, Array(7).fill('8'));
  const cases = [
    ["UPDATE connections SET status='paused'", 'connection_unavailable'],
    ["UPDATE connections SET status='pending'", 'connection_unavailable'],
    ["UPDATE connections SET status='partial'", 'connection_unavailable'],
    [`UPDATE connections SET collection_sources=json_set(collection_sources, '$[1].status', 'no_data')`, 'incomplete_history'],
    ["UPDATE connections SET collection_sources='[]'", 'connection_unavailable'],
    ["UPDATE connections SET last_collected_at='2026-12-02T12:00:01.000Z'", 'stale_balance'],
    ["UPDATE metric_current SET value='1' WHERE kind='gauge'", 'frozen'],
    ["UPDATE metric_current SET observed_at='2026-12-02T11:59:59.000Z' WHERE kind='gauge'", 'freeze_unknown'],
    ["UPDATE metric_current SET source='fixture' WHERE kind='balance'", 'missing_balance'],
    ["UPDATE metric_current SET completeness='partial' WHERE kind='balance'", 'missing_balance'],
    ["UPDATE metric_current SET currency='EUR' WHERE kind='balance'", 'missing_balance'],
    ["UPDATE metric_current SET value='0' WHERE kind='balance'", 'nonpositive_balance'],
    ["UPDATE metric_current SET value='-0.01' WHERE kind='balance'", 'nonpositive_balance'],
  ];
  for (const [mutation, reason] of cases) {
    db.exec('SAVEPOINT change'); db.exec(mutation!);
    const [row] = (await load(db)).rows;
    assert.equal(row?.reason, reason, mutation); assert.equal(row.exhaustionAt, null);
    if (reason === 'missing_balance') assert.equal(row.balance, null);
    if (reason === 'nonpositive_balance') assert.deepEqual(row.balance, money(mutation!.includes("'-0.01'") ? '-0.01' : '0'));
    db.exec('ROLLBACK TO change; RELEASE change');
  }
  assert.equal((await load(db, '2026-12-02T14:00:00.000Z')).rows[0]?.reason, 'stale_balance');
  assert.equal((await load(db, '2026-12-02T11:59:59.999Z')).rows[0]?.balance, null);
});

test('uses exact USD cents for projection and suppresses a point beyond the 365-day range', async () => {
  using db = database(); wallet(db, 'a', '9007199254740992.02');
  await sample(db, Array(7).fill('9007199254740992.01'));
  const [exact] = (await load(db)).rows;
  assert.equal(exact?.exhaustionAt, '2026-12-03T12:00:00.001Z');
  db.exec("UPDATE metric_current SET value='365.01' WHERE kind='balance'; UPDATE cost_records SET reported_cost='1'");
  const [far] = (await load(db)).rows;
  assert.equal(far?.reason, 'beyond_horizon'); assert.equal(far.exhaustionAt, null); assert.deepEqual(far.averageDailyDebit, money('1'));
});

test('returns a truncation marker for a global overflow and still serves an explicitly selected wallet', async () => {
  using db = database();
  for (let i = 0; i < 101; i++) wallet(db, String(i));
  assert.deepEqual(await load(db), { rows: [], truncated: true });
  const scoped = await load(db, undefined, '100');
  assert.equal(scoped.truncated, false);
  assert.deepEqual(scoped.rows.map(row => row.connectionId), ['100']);
  db.exec("UPDATE connections SET provider_id='other' WHERE id='100'");
  assert.deepEqual(await load(db, undefined, '100'), { rows: [], truncated: false });
});

test('a partial run can use two successful billing reads while an offer read fails, until a subsequent failed attempt', async () => {
  using db = database(); wallet(db); await sample(db, Array(7).fill('8'));
  const evidence = [...JSON.parse(sources), { id: 'matmul-offers', status: 'unavailable', error: 'upstream_error' }];
  db.prepare("UPDATE connections SET status='partial', last_attempt_at=?, collection_sources=?")
    .run(Date.parse(observedAt) - 1000, JSON.stringify(evidence));
  assert.equal((await load(db)).rows[0]?.reason, 'projected');
  db.prepare('UPDATE connections SET last_attempt_at=?').run(Date.parse(observedAt) + 1000);
  assert.equal((await load(db, '2026-12-02T12:01:00.000Z')).rows[0]?.reason, 'connection_unavailable');
});

test('a confirmed empty posting day retires only the prior amount until a newer complete receipt restores it', async () => {
  using db = database(); wallet(db); wallet(db,'b');
  await sample(db, Array(7).fill('8')); await debit(db,-3,'100','b');
  const job = { connectionId:'a', generation:0, leaseToken:'test' };
  const postingDate = date(-3);
  db.prepare("INSERT INTO connection_backfills (connection_id,next_date,end_date,status) VALUES ('a',?,?,'pending')").run(postingDate,postingDate);
  const previousReceipt = date(-2) + 'T00:00:00.000Z';
  const emptyReceipt = date(-2) + 'T12:00:00.000Z';
  const record = () => db.prepare('SELECT reported_cost,observed_at FROM cost_records WHERE connection_id=? AND reported_date=?').get('a', postingDate);
  async function withdraw(receipt: string, args: typeof job & {historyDate?:string} = job, reportedDate=postingDate) {
    const omission = {metricId:metric,resourceId:'account',reportedDate,observedAt:receipt};
    for (const statement of matmulEmptyDayWrites(adapter(db),args,{withdrawnCosts:[omission]})) await statement.run();
  }
  await withdraw(emptyReceipt,{...job,leaseToken:'expired'});
  await withdraw(emptyReceipt,{...job,generation:1});
  await withdraw(emptyReceipt,{...job,historyDate:date(-4)});
  await withdraw(date(-3)+'T12:00:00.000Z');
  assert.equal(record()?.reported_cost, '8');
  db.prepare(`INSERT INTO observations (connection_id, resource_id, metric_id, kind, value, unit, currency, source,
    quality, coverage, completeness, observed_at, reported_date) VALUES ('a','account',?,'cost','8','money','USD','api','actual','account','complete',?,?)`).run(metric,previousReceipt,postingDate);
  await withdraw(emptyReceipt,{...job,historyDate:postingDate});
  assert.deepEqual([record()?.reported_cost,record()?.observed_at], [null,emptyReceipt]);
  assert.equal(db.prepare('SELECT value FROM observations WHERE connection_id=? AND reported_date=?').get('a',postingDate)?.value,'8');
  assert.equal(db.prepare('SELECT reported_cost FROM cost_records WHERE connection_id=? AND reported_date=?').get('b',postingDate)?.reported_cost,'100');
  assert.equal((await load(db,undefined,'a')).rows[0]?.reason,'incomplete_history');
  await withdraw(emptyReceipt);
  await debit(db,-3,'20','a',previousReceipt);
  await debit(db,-3,'20','a',emptyReceipt);
  assert.equal(record()?.reported_cost,null);
  const laterEmpty = date(-1)+'T00:00:00.000Z';
  await withdraw(laterEmpty);
  await debit(db,-3,'20','a',date(-2)+'T18:00:00.000Z');
  assert.deepEqual([record()?.reported_cost,record()?.observed_at],[null,laterEmpty]);
  await withdraw(date(-1)+'T00:00:00.000Z', job, date(-20));
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM cost_records WHERE reported_date=?').get(date(-20))?.n,0);
  const recoveredAt = date(-1)+'T11:00:00.000Z';
  await debit(db,-3,'0','a',recoveredAt);
  await withdraw(emptyReceipt);
  assert.deepEqual([record()?.reported_cost,record()?.observed_at], ['0',recoveredAt]);
  assert.equal((await load(db,undefined,'a')).rows[0]?.reason,'projected');
});
