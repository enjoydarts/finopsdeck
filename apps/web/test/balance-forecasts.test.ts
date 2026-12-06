import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { moonshotDailyPeriod, moonshotReportingDay } from '../../../packages/plugin-sdk/src/ai-account-reads.ts';
import { accountKey, mapCostRecords } from '../../../packages/providers/src/cost-mapping.ts';
import { discoverConnectionCapabilities } from '../../../packages/providers/src/provider-contract.ts';
import { costRecordWrites } from '../src/lib/server/cost-records.ts';
import { loadBalanceForecasts, matmulEmptyDayWrites } from '../src/lib/server/balance-forecasts.ts';
import { openRouterActivityMetric, openRouterActivitySourceRef, openRouterActivityWrites } from '../src/lib/server/openrouter-activity-evidence.ts';
import { capabilityWrite } from '../src/lib/server/capabilities.ts';
import { balanceRuleSettings } from '../src/lib/server/balance-rules.ts';
import { loadScopedResourceBalances, queryMetrics } from '../src/lib/server/data.ts';

const observedAt = '2026-12-02T12:00:00.000Z';
const date = (offset: number) => new Date(Date.parse('2026-12-02') + offset * 86_400_000).toISOString().slice(0, 10);
const sources = JSON.stringify(['matmul-billing', 'matmul-ledger'].map(id => ({ id, status: 'available' })));
const money = (amount: string) => ({ amount, currency: 'USD' });
const metric = 'matmul_cloud.daily_posted_usage_cost';

function database() {
  const db = new DatabaseSync(':memory:');
  for (const name of ['0001_initial', '0013_collection_inventory', '0014_collection_history', '0015_cost_records', '0037_reported_cost_dates',
    '0080_moonshot_wallet_receipts', '0083_openrouter_activity_receipts', '0124_issued_forecast_samples',
    '0127_aimlapi_wallet_forecast_receipts']) {
    db.exec(readFileSync(new URL('../../../packages/db/migrations/' + name + '.sql', import.meta.url), 'utf8'));
  }
  db.limits.exprDepth = 100;
  return db;
}

function adapter(db: DatabaseSync) {
  return { prepare(sql: string) {
    const statement = db.prepare(sql);
    const bound = (...args: (string | number | null)[]) => ({
      all: async () => ({ results: statement.all(...args) }),
      run: () => statement.run(...args)
    });
    return { ...bound(), bind: bound };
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

const aimlapiDebitAt = '2026-12-02T12:00:04.000Z';
const aimlapiCollectedAt = '2026-12-02T12:01:00.000Z';
const aimlapiFinishedAt = '2026-12-02T12:02:00.000Z';
const aimlapiRef = 'https://docs.aimlapi.com/api-references/service-endpoints/account-balance#get-account-transactions';

async function aimlapiWallet(db: DatabaseSync, id = 'ai', payer = '42', receivedAt = observedAt) {
  const sources = ['aimlapi-wallet','aimlapi-model-charges'].map(id => ({ id, status: 'available' }));
  db.prepare(`INSERT INTO connections(id,provider_id,label,status,created_at,due_at,lease_token,last_collected_at,collection_sources)
    VALUES (?,'aimlapi',?,'connected','2026-01-01',0,'test',?,?)`).run(id, id, aimlapiFinishedAt, JSON.stringify(sources));
  db.prepare(`INSERT INTO metric_current(connection_id,resource_id,metric_id,kind,value,unit,currency,source,
    quality,coverage,completeness,observed_at) VALUES (?,'account','aimlapi.wallet_balance','balance',
    '7.00000000000000000007','money','USD','api','actual','account','complete',?)`).run(id,receivedAt);
  db.prepare(`INSERT INTO aimlapi_wallet_forecast_receipts(connection_id,generation,billing_account_key,observed_at,
    collected_at,posting_date,debit_observed_at,auto_top_up_enabled) VALUES (?,0,?,?,?,?,?,1)`)
    .run(id,await accountKey('aimlapi',payer),receivedAt,aimlapiCollectedAt,date(-1),aimlapiDebitAt);
}

async function aimlapiDay(db: DatabaseSync, offset: number, id = 'ai', payer = '42', value = '1.00000000000000000001',
  receivedAt = offset === -1 ? aimlapiDebitAt : date(offset + 1) + 'T00:00:00.000Z') {
  const records = await mapCostRecords('aimlapi',id,[{resourceId:'account',metricId:'aimlapi.daily_reported_model_cost',
    kind:'cost',unit:'money',currency:'USD',source:'api',quality:'actual',coverage:'account',completeness:'complete',
    value,observedAt:receivedAt,reportedDate:date(offset),periodStart:date(offset)+'T00:00:00.000Z',
    periodEnd:date(offset+1)+'T00:00:00.000Z',costEvidence:{billingAccountId:payer}}]);
  assert.equal(records.length,1);
  for (const statement of costRecordWrites(adapter(db),{ connectionId:id,leaseToken:'test',generation:0 },records)) await statement.run();
}

test('AI/ML API uses exact closed-day USD charges and timestamps independent of management key completion', async () => {
  using db = database();
  await aimlapiWallet(db);
  for (let offset=-9; offset<0; offset++) await aimlapiDay(db,offset);
  const [row] = (await load(db,aimlapiFinishedAt)).rows;
  assert.deepEqual(row,{
    connectionId:'ai', connectionLabel:'ai', providerId:'aimlapi', resourceId:'account', metricId:'aimlapi.wallet_balance',
    currency:'USD',sourceRef:aimlapiRef,method:'posted_usage_no_funding',autoTopUpEnabled:true,
    balance:money('7.00000000000000000007'),observedAt,sampleStart:'2026-11-25',sampleEnd:'2026-12-02',sampleTimeZone:'UTC',
    observedDays:7,reason:'projected',averageDailyDebit:money('1.00000000000000000001'),exhaustionAt:'2026-12-09T12:00:00.000Z',
    scenarioRange:{earliestAt:'2026-12-09T12:00:00.000Z',latestAt:'2026-12-09T12:00:00.000Z'},
    backtest:{date:'2026-12-01',absoluteError:money('0')}
  });
  db.prepare('UPDATE aimlapi_wallet_forecast_receipts SET auto_top_up_enabled=0').run();
  assert.equal((await load(db,aimlapiFinishedAt)).rows[0]?.autoTopUpEnabled,false);
  db.prepare('UPDATE aimlapi_wallet_forecast_receipts SET auto_top_up_enabled=NULL').run();
  assert.equal('autoTopUpEnabled' in (await load(db,aimlapiFinishedAt)).rows[0]!,false);
  // The last attempt can start after the detail read when it finishes a management-key continuation.
  db.prepare("UPDATE connections SET status='partial',last_attempt_at=?").run(Date.parse(aimlapiCollectedAt)+1);
  db.prepare("UPDATE cost_records SET observed_at='2026-12-02T12:00:03.000Z' WHERE reported_date=?").run(date(-3));
  assert.equal((await load(db,aimlapiFinishedAt)).rows[0]?.reason,'projected');
});

test('AI/ML API withholds incomplete, mixed, superseded or stale wallet evidence', async () => {
  using db = database();
  await aimlapiWallet(db);
  for (let offset=-7; offset<0; offset++) await aimlapiDay(db,offset);
  for (const [sql,reason] of [
    ["UPDATE cost_records SET reported_cost='0'",'no_drain'],
    ["UPDATE metric_current SET value='-0.00000001'",'nonpositive_balance'],
    ["UPDATE metric_current SET observed_at='2026-12-02T12:00:01.000Z'",'missing_balance'],
    ["UPDATE metric_current SET value=CAST('1' AS BLOB)",'missing_balance'],
    ["UPDATE metric_current SET currency='EUR'",'missing_balance'],
    ["UPDATE connections SET status='partial',last_attempt_at=1796212920001",'connection_unavailable'],
    ["UPDATE connections SET collection_sources=json_set(collection_sources,'$[0].status','unavailable')",'connection_unavailable'],
    ["UPDATE connections SET collection_sources=json_set(collection_sources,'$[0].error','permission_required')",'connection_unavailable'],
    ["UPDATE connections SET collection_sources=json_set(collection_sources,'$[1].status','unavailable')",'incomplete_history'],
    ["UPDATE connections SET last_collected_at='2026-12-02T12:00:01.000Z'",'stale_balance'],
    ["UPDATE aimlapi_wallet_forecast_receipts SET posting_date='2026-11-30'",'incomplete_history'],
    ["UPDATE aimlapi_wallet_forecast_receipts SET debit_observed_at=NULL",'incomplete_history'],
    ["UPDATE cost_records SET observed_at='2026-12-02T12:00:05.000Z' WHERE reported_date='2026-12-01'",'incomplete_history'],
    ["UPDATE cost_records SET observed_at='2026-12-02T12:00:05.000Z' WHERE reported_date='2026-11-28'",'incomplete_history'],
    ["UPDATE cost_records SET reported_cost=CAST('1' AS BLOB) WHERE reported_date='2026-11-28'",'incomplete_history'],
    ["UPDATE cost_records SET billing_currency='EUR' WHERE reported_date='2026-11-28'",'incomplete_history'],
    ["UPDATE cost_records SET billing_account_key='other' WHERE reported_date='2026-11-28'",'incomplete_history'],
    ["UPDATE cost_records SET mapping_version='aimlapi/1' WHERE reported_date='2026-11-28'",'incomplete_history'],
    ["UPDATE cost_records SET resource_id='key/123' WHERE reported_date='2026-11-28'",'incomplete_history'],
    ["UPDATE cost_records SET source_ref='other' WHERE reported_date='2026-11-28'",'incomplete_history'],
    ["UPDATE cost_records SET billed_cost='2' WHERE reported_date='2026-11-28'",'incomplete_history'],
    ["UPDATE cost_records SET charge_period_end='2026-11-29T01:00:00.000Z' WHERE reported_date='2026-11-28'",'incomplete_history']
  ] as const) {
    db.exec('SAVEPOINT changed');
    db.exec(sql);
    const [row] = (await load(db,aimlapiFinishedAt)).rows;
    assert.equal(row?.reason,reason,sql);
    assert.equal(row.exhaustionAt,null,sql);
    db.exec('ROLLBACK TO changed; RELEASE changed');
  }
  assert.equal((await load(db,'2026-12-02T13:59:59.999Z')).rows[0]?.reason,'projected');
  assert.equal((await load(db,'2026-12-02T14:00:00.000Z')).rows[0]?.reason,'stale_balance');
  db.exec("UPDATE metric_current SET observed_at='2026-12-02T23:59:30.000Z'; UPDATE aimlapi_wallet_forecast_receipts SET observed_at='2026-12-02T23:59:30.000Z',collected_at='2026-12-02T23:59:40.000Z'; UPDATE connections SET last_collected_at='2026-12-02T23:59:40.000Z'");
  assert.equal((await load(db,'2026-12-03T00:00:00.000Z')).rows[0]?.reason,'stale_balance');
  db.exec("UPDATE connections SET generation=1");
  assert.deepEqual((await load(db,aimlapiFinishedAt)).rows,[]);
});

test('AI/ML API ranks wallets within the selection and never borrows a missing or contradicted day', async () => {
  using db = database();
  await aimlapiWallet(db,'a');
  await aimlapiWallet(db,'b','42','2026-12-02T12:00:01.000Z');
  await aimlapiWallet(db,'c','87');
  for (let offset=-7; offset<0; offset++) await aimlapiDay(db,offset,'a');
  const all = await load(db,aimlapiFinishedAt);
  assert.deepEqual(all.rows.map(row=>[row.connectionId,row.observedDays]),[['b',0],['c',0]]);
  const selected = () => load(db,aimlapiFinishedAt,'a');
  assert.equal((await selected()).rows[0]?.reason,'projected');
  const preview = await loadBalanceForecasts(adapter(db),{now:new Date(aimlapiFinishedAt),preview:{connectionIds:['a'],limit:1}});
  assert.deepEqual(preview.rows.map(row=>row.connectionId),['a']);
  await aimlapiDay(db,-4,'b','42','2','2026-12-02T12:01:01.000Z');
  assert.equal((await selected()).rows[0]?.observedDays,6);
  await aimlapiDay(db,-4,'b','42','1.00000000000000000001','2026-12-02T12:01:02.000Z');
  assert.equal((await selected()).rows[0]?.reason,'projected');
  db.exec("UPDATE aimlapi_wallet_forecast_receipts SET observed_at='2026-12-02T12:00:00.000Z' WHERE connection_id='b'");
  assert.deepEqual((await load(db,aimlapiFinishedAt)).rows.map(row=>row.connectionId),['a','c']);
});

test('AI/ML API chooses a published, available wallet even when a duplicate has a later receipt', async () => {
  using db = database();
  await aimlapiWallet(db,'active');
  await aimlapiWallet(db,'later','42','2026-12-02T12:00:01.000Z');
  const ids = async () => (await load(db,aimlapiFinishedAt)).rows.map(row=>row.connectionId);
  assert.deepEqual(await ids(),['later']);
  db.exec(`UPDATE aimlapi_wallet_forecast_receipts SET collected_at='2026-12-02T12:02:01.000Z' WHERE connection_id='later'`);
  assert.deepEqual(await ids(),['active']);
  assert.deepEqual((await load(db,aimlapiFinishedAt,'later')).rows,[]);
  db.exec(`UPDATE aimlapi_wallet_forecast_receipts SET collected_at='2026-12-02T12:01:00.000Z' WHERE connection_id='later';
    UPDATE connections SET status='partial',collection_sources=json_set(collection_sources,'$[0].status','unavailable')
    WHERE id='later'`);
  assert.deepEqual(await ids(),['active']);
  assert.equal((await load(db,aimlapiFinishedAt,'later')).rows[0]?.reason,'connection_unavailable');
});

function openRouterWallet(db: DatabaseSync, id = 'router', amounts = ['7.00000000000000000007', '17.00000000000000000007', '10']) {
  const diagnostics = JSON.stringify(['credits', 'activity'].map(id => ({ id, status: 'available' })));
  db.prepare(`INSERT INTO connections(id,provider_id,label,status,created_at,due_at,lease_token,last_collected_at,collection_sources)
    VALUES (?,'openrouter',?,'connected','2026-01-01',0,'test',?,?)`).run(id, id, observedAt, diagnostics);
  const insert = db.prepare(`INSERT INTO metric_current(connection_id,resource_id,metric_id,kind,value,unit,currency,source,
    quality,coverage,completeness,observed_at)
    VALUES (?,'account',?, ?, ?,'money','USD','api','actual','account','complete',?)`);
  for (const [index, metric] of ['remaining_credits', 'credits_purchased', 'credits_used'].entries()) {
    insert.run(id, 'openrouter.' + metric, index === 0 ? 'balance' : 'counter', amounts[index]!, observedAt);
  }
}

async function openRouterActivity(db: DatabaseSync, offset: number, amount: string | null, connectionId = 'router',
  receivedAt = offset === -1 ? observedAt : date(offset + 1) + 'T00:01:00.000Z') {
  const observations = amount === null ? [] : [{
    metricId: openRouterActivityMetric, resourceId: 'account', kind: 'cost' as const, unit: 'money' as const,
    value: amount, currency: 'USD', source: 'api' as const, quality: 'actual' as const, coverage: 'account' as const,
    completeness: 'complete' as const, observedAt: receivedAt,
    periodStart: date(offset) + 'T00:00:00.000Z', periodEnd: date(offset + 1) + 'T00:00:00.000Z'
  }];
  const records = await mapCostRecords('openrouter', connectionId, observations);
  assert.equal(records.length, observations.length);
  const job = { connectionId, generation: 0, leaseToken: 'test', observedAt: receivedAt };
  for (const statement of costRecordWrites(adapter(db), job, records)) await statement.run();
  const statements = openRouterActivityWrites(adapter(db), job, {
    observations, openRouterActivityDate: date(offset), sources: [
      { id: 'credits', status: 'available' }, { id: 'activity', status: amount === null ? 'no_data' : 'available' }
    ]
  }, records);
  assert.equal(statements.length, 2);
  for (const statement of statements) await statement.run();
}

async function openRouterWeek(db: DatabaseSync, amount: string, days = 7) {
  for (let offset = -days; offset < 0; offset++) await openRouterActivity(db, offset, amount);
}

test('forecasts OpenRouter USD depletion and error from validated activity at the original precision', async () => {
  using db = database();
  openRouterWallet(db);
  await openRouterWeek(db, '1.00000000000000000001', 9);
  const [row] = (await load(db)).rows;
  assert.deepEqual(row, {
    connectionId: 'router', connectionLabel: 'router', providerId: 'openrouter', resourceId: 'account',
    metricId: 'openrouter.remaining_credits', currency: 'USD', sourceRef: openRouterActivitySourceRef,
    method: 'daily_credit_usage_no_funding', reason: 'projected',
    balance: money('7.00000000000000000007'), observedAt,
    sampleStart: date(-7), sampleEnd: date(0), sampleTimeZone: 'UTC', observedDays: 7,
    averageDailyDebit: money('1.00000000000000000001'), exhaustionAt: '2026-12-09T12:00:00.000Z',
    scenarioRange: { earliestAt: '2026-12-09T12:00:00.000Z', latestAt: '2026-12-09T12:00:00.000Z' },
    backtest: { date: date(-1), absoluteError: money('0') }
  });
});

test('OpenRouter separates explicit zero, independent connections and withdrawn or revised dates', async () => {
  using db = database();
  openRouterWallet(db);
  openRouterWallet(db, 'other');
  await openRouterWeek(db, '0');
  const read = async (now = observedAt) => (await load(db, now, 'router')).rows[0]!;
  assert.deepEqual([(await read()).reason, (await read()).averageDailyDebit], ['no_drain', money('0')]);
  await openRouterActivity(db, -4, '2', 'other');
  await openRouterActivity(db, -4, null, 'router', '2026-12-01T06:00:00.000Z');
  assert.deepEqual([(await read()).reason, (await read()).observedDays], ['incomplete_history', 6]);
  await openRouterActivity(db, -4, '2', 'router', '2026-12-01T07:00:00.000Z');
  assert.equal((await read()).reason, 'projected');
  await openRouterActivity(db, -1, '0.01', 'router', '2026-12-02T12:01:00.000Z');
  const revised = await read('2026-12-02T12:02:00.000Z');
  assert.deepEqual([revised.reason, revised.observedDays, revised.averageDailyDebit], ['incomplete_history', 6, null]);
});

test('OpenRouter never rounds a positive recurring daily debit to zero', async () => {
  using db = database();
  openRouterWallet(db, 'router', ['0.00000000000000000001', '1.00000000000000000001', '1']);
  await openRouterWeek(db, '0');
  await openRouterActivity(db, -2, '0.00000000000000000001', 'router', '2026-12-01T06:00:00.000Z');
  const [row] = (await load(db)).rows;
  assert.equal(row?.reason, 'projected');
  assert.deepEqual(row.averageDailyDebit, money('0.0000000000000000000014'));
  assert.equal(row.exhaustionAt, '2026-12-09T12:00:00.000Z');
});

test('OpenRouter withholds projections without a fresh snapshot, matched credits and exact source evidence', async () => {
  using db = database();
  openRouterWallet(db);
  await openRouterWeek(db, '1');
  const read = async (now = observedAt) => (await load(db, now, 'router')).rows[0]!;
  const cases = [
    [`UPDATE connections SET status='partial',last_attempt_at=${Date.parse(observedAt) + 1}`, 'connection_unavailable'],
    [`UPDATE connections SET collection_sources=json_set(collection_sources,'$[1].status','no_data')`, 'incomplete_history'],
    [`UPDATE metric_current SET source='fixture' WHERE kind='balance'`, 'missing_balance'],
    [`UPDATE metric_current SET observed_at='2026-12-02T11:00:00.000Z' WHERE metric_id='openrouter.credits_purchased'`, 'inconsistent_credits'],
    [`UPDATE metric_current SET value='17.00000000000000000008' WHERE metric_id='openrouter.credits_purchased'`, 'inconsistent_credits'],
    [`UPDATE metric_current SET value=CASE metric_id WHEN 'openrouter.credits_used' THEN '1' ELSE '8.00000000000000000007' END
      WHERE kind='counter'`, 'inconsistent_credits'],
    [`UPDATE metric_current SET value=CASE kind WHEN 'balance' THEN '0' ELSE '10' END`, 'nonpositive_balance'],
    [`UPDATE metric_current SET value='0'`, 'inconsistent_credits'],
    [`DELETE FROM openrouter_activity_receipts WHERE charge_date='${date(-4)}'`, 'incomplete_history'],
    [`UPDATE openrouter_activity_receipts SET credit_amount='2' WHERE charge_date='${date(-4)}'`, 'incomplete_history'],
    [`UPDATE cost_records SET billed_cost='1' WHERE charge_period_start='${date(-4)}T00:00:00.000Z'`, 'incomplete_history'],
    [`UPDATE cost_records SET billing_currency='EUR' WHERE charge_period_start='${date(-4)}T00:00:00.000Z'`, 'incomplete_history'],
    [`UPDATE cost_records SET reported_cost='-1'; UPDATE openrouter_activity_receipts SET credit_amount='-1'`, 'incomplete_history']
  ];
  for (const [sql, reason] of cases) {
    db.exec('SAVEPOINT change');
    db.exec(sql!);
    const row = await read();
    assert.equal(row.reason, reason, sql);
    assert.equal(row.exhaustionAt, null);
    db.exec('ROLLBACK TO change; RELEASE change');
  }
  assert.equal((await read('2026-12-02T13:59:59.999Z')).reason, 'projected');
  assert.equal((await read('2026-12-02T14:00:00.000Z')).reason, 'stale_balance');
  db.prepare("UPDATE connections SET last_collected_at='2026-12-02T23:59:59.999Z'").run();
  db.prepare("UPDATE metric_current SET observed_at='2026-12-02T23:59:59.999Z'").run();
  await openRouterActivity(db, -1, '1', 'router', '2026-12-02T23:59:59.999Z');
  assert.equal((await read('2026-12-03T00:00:00.000Z')).reason, 'stale_balance');
});

test('OpenRouter cannot project from an Activity request for the old date that completed after midnight', async () => {
  using db = database();
  openRouterWallet(db);
  await openRouterWeek(db, '1');
  const nextDay = '2026-12-03T00:00:00.001Z';
  db.prepare('UPDATE connections SET last_collected_at=?').run(nextDay);
  db.prepare('UPDATE metric_current SET observed_at=?').run(nextDay);
  await openRouterActivity(db, -1, '1', 'router', nextDay);
  const [row] = (await load(db, nextDay)).rows;
  assert.deepEqual([row?.reason, row?.observedDays, row?.sampleEnd, row?.exhaustionAt],
    ['incomplete_history', 6, '2026-12-03', null]);
  await openRouterActivity(db, 0, '1', 'router', nextDay);
  assert.equal((await load(db, nextDay)).rows[0]?.reason, 'projected');
});

test('OpenRouter recognizes a newer history authorization denial without disabling the saved evidence', async () => {
  using db = database();
  openRouterWallet(db);
  await openRouterWeek(db, '1');
  const checkedAt = '2026-12-02T12:01:00.000Z';
  const later = '2026-12-02T12:02:00.000Z';
  const check = async (observedAt: string, status: 'available' | 'unavailable') => {
    const sources = [
      { id: 'credits', status: 'available' as const },
      { id: 'activity', status, ...(status === 'unavailable' ? { error: 'unauthorized' as const } : {}) }
    ];
    const report = discoverConnectionCapabilities('openrouter', { observations: [], sources }, 'history');
    await capabilityWrite(adapter(db), { connectionId: 'router', generation: 0, leaseToken: 'test', observedAt }, report).run();
  };
  await check('2026-12-02T11:59:59.000Z', 'unavailable');
  assert.equal((await load(db)).rows[0]?.reason, 'projected');
  await check(checkedAt, 'unavailable');
  assert.equal((await load(db)).rows[0]?.reason, 'projected');
  const [denied] = (await load(db, checkedAt)).rows;
  assert.deepEqual([denied?.reason, denied?.exhaustionAt], ['connection_unavailable', null]);
  await check(later, 'available');
  assert.equal((await load(db, later)).rows[0]?.reason, 'projected');
});

async function moonshotWallet(db:DatabaseSync,id:string,currency:'USD'|'CNY',balance='7.00007',receivedAt=observedAt) {
  const account = (currency === 'USD' ? 'global' : 'china') + '/fixture-' + id;
  const billingAccountKey = await accountKey('moonshot',account);
  const latest = moonshotDailyPeriod(receivedAt).reportedDate;
  const diagnostics = JSON.stringify(['moonshot-admin-account','moonshot-admin-organization','moonshot-admin-daily-bills']
    .map(id=>({id,status:'available'})));
  db.prepare(`INSERT INTO connections(id,provider_id,label,status,created_at,due_at,lease_token,last_collected_at,collection_sources)
    VALUES (?,'moonshot',?,'connected','2026-01-01',0,'test',?,?)`).run(id,id,receivedAt,diagnostics);
  db.prepare(`INSERT INTO metric_current(connection_id,resource_id,metric_id,kind,value,unit,currency,source,
    quality,coverage,completeness,observed_at)
    VALUES (?,'account','moonshot.admin_available_balance','balance',?,'money',?,'api','actual','account','complete',?)`)
    .run(id,balance,currency,receivedAt);
  db.prepare('INSERT INTO moonshot_wallet_receipts VALUES (?,0,?,?,?,?)').run(id,billingAccountKey,currency,receivedAt,latest);
  const bills = async (amounts:string[])=>{
    for (const [index,value] of amounts.entries()) {
      const offset = index-amounts.length+1;
      const date = new Date(Date.parse(latest)+86_400_000*offset).toISOString().slice(0,10);
      const {periodStart,periodEnd,readyAt} = moonshotReportingDay(date);
      const records = await mapCostRecords('moonshot',id,[{resourceId:'account',metricId:'moonshot.daily_billed_fee',kind:'cost',
        value,unit:'money',currency,source:'api',quality:'actual',coverage:'account',completeness:'complete',
        observedAt:offset === 0 ? receivedAt : readyAt,reportedDate:date,periodStart,periodEnd,costEvidence:{billingAccountId:account}}]);
      assert.equal(records.length,1);
      for (const write of costRecordWrites(adapter(db),{connectionId:id,generation:0,leaseToken:'test'},records)) await write.run();
    }
  };
  return {latest,bills,billingAccountKey,receivedAt};
}

test('Kimi projects exact native currencies independently from the seven most recent ready billing days',async()=>{
  using db = database();
  const china = await moonshotWallet(db,'china','CNY');
  await china.bills(Array(9).fill('1.00001'));
  const international = await moonshotWallet(db,'global','USD','4.00004');
  await international.bills(Array(7).fill('2.00002'));
  const {rows} = await load(db);
  assert.equal(rows.length,2);
  const [cn,us] = rows;
  assert.deepEqual([cn?.providerId,cn?.method,cn?.sampleTimeZone,cn?.sampleStart,cn?.sampleEnd,cn?.observedDays],
    ['moonshot','daily_bill_usage_no_funding','Asia/Shanghai','2026-11-25','2026-12-02',7]);
  assert.deepEqual(cn?.balance,{amount:'7.00007',currency:'CNY'});
  assert.deepEqual(cn?.averageDailyDebit,{amount:'1.00001',currency:'CNY'});
  assert.equal(cn?.exhaustionAt,'2026-12-09T12:00:00.000Z');
  assert.deepEqual(cn?.backtest,{date:'2026-12-01',absoluteError:{amount:'0',currency:'CNY'}});
  assert.deepEqual([us?.currency,us?.averageDailyDebit,us?.exhaustionAt],
    ['USD',{amount:'2.00002',currency:'USD'},'2026-12-04T12:00:00.000Z']);
});

test('Kimi withholds a forecast for the wrong payer, an absent or unconfirmed day, and an expired wallet proof',async()=>{
  using db = database();
  const {bills,latest} = await moonshotWallet(db,'scope','CNY');
  await bills(Array(7).fill('0'));
  const noDrain = (await load(db)).rows[0];
  assert.deepEqual([noDrain?.reason,noDrain?.observedDays,noDrain?.exhaustionAt],['no_drain',7,null]);
  const snapshots = [
    ["UPDATE cost_records SET billing_account_key='different' WHERE reported_date='2026-11-27'",'incomplete_history'],
    ["UPDATE cost_records SET mapping_version='moonshot/empty_daily_bill',reported_cost=NULL WHERE reported_date='2026-11-27'",'incomplete_history'],
    ["UPDATE cost_records SET billing_currency='USD' WHERE reported_date='2026-11-27'",'incomplete_history'],
    ["UPDATE cost_records SET charge_period_end='2026-11-27T16:00:00.001Z' WHERE reported_date='2026-11-27'",'incomplete_history'],
    ["UPDATE cost_records SET observed_at='2026-11-27T22:59:59.999Z' WHERE reported_date='2026-11-27'",'incomplete_history'],
    [`UPDATE cost_records SET observed_at='2026-12-02T11:59:59.000Z' WHERE reported_date='${latest}'`,'incomplete_history'],
    ["UPDATE connections SET collection_sources=json_set(collection_sources,'$[2].status','unavailable')",'incomplete_history'],
    ["UPDATE connections SET status='paused'",'connection_unavailable']
  ];
  for (const [mutation,reason] of snapshots) {
    db.exec('SAVEPOINT change');
    db.exec(mutation!);
    const [row] = (await load(db)).rows;
    assert.equal(row?.reason,reason,mutation); assert.equal(row?.exhaustionAt,null);
    db.exec('ROLLBACK TO change; RELEASE change');
  }
  assert.equal((await load(db,'2026-12-02T14:00:00.000Z')).rows[0]?.reason,'stale_balance');
  db.exec('UPDATE connections SET generation=1');
  assert.deepEqual((await load(db)).rows,[]);
});

test('Kimi withholds a former payer wallet after a confirmed switch and a failed balance read',async()=>{
  using db = database();
  const id = 'changed-payer';
  const {bills,billingAccountKey,latest} = await moonshotWallet(db,id,'CNY');
  await bills(Array(7).fill('1'));
  const savePayer = db.prepare(`INSERT INTO moonshot_forecast_payers(connection_id,billing_account_key,currency,observed_at)
    VALUES (?1,?2,'CNY',?3) ON CONFLICT(connection_id) DO UPDATE SET
    billing_account_key=excluded.billing_account_key, observed_at=excluded.observed_at`);
  savePayer.run(id,billingAccountKey,observedAt);
  const [before] = (await load(db,observedAt,id)).rows;
  assert.deepEqual(before?.balance,{amount:'7.00007',currency:'CNY'});
  assert.equal(before?.reason,'projected');

  const partialAt = '2026-12-02T12:15:00.000Z';
  db.prepare(`UPDATE connections SET status='partial',last_collected_at=?1,last_attempt_at=?2,last_error='timeout',
    collection_sources=json_set(collection_sources,'$[0].status','unavailable','$[0].error','timeout')
    WHERE id=?3`).run(partialAt,Date.parse(partialAt)-1,id);
  // A failed balance read for the same payer retains its previous amount and withholds the projection.
  const [samePayer] = (await load(db,partialAt,id)).rows;
  assert.deepEqual(samePayer?.balance,before.balance);
  assert.equal(samePayer?.exhaustionAt,null);

  // The organization call succeeds independently, so only the payer proof advances on the partial read.
  const replacement = await accountKey('moonshot','china/replacement');
  savePayer.run(id,replacement,partialAt);
  const [overlappingRead] = (await load(db,'2026-12-02T12:14:59.999Z',id)).rows;
  assert.equal(overlappingRead?.balance ?? null,null);
  assert.equal(overlappingRead?.exhaustionAt ?? null,null);
  const [switched] = (await load(db,partialAt,id)).rows;
  const [unscoped] = (await load(db,partialAt)).rows;

  // A successful later balance from the new payer can be shown. Its projection still needs that payer's own ledger.
  const recoveredAt = '2026-12-02T12:30:00.000Z';
  db.prepare(`UPDATE moonshot_wallet_receipts SET billing_account_key=?1,observed_at=?2,latest_bill_day=?3
    WHERE connection_id=?4`).run(replacement,recoveredAt,latest,id);
  db.prepare(`UPDATE metric_current SET value='17.00001',observed_at=?1
    WHERE connection_id=?2 AND metric_id='moonshot.admin_available_balance'`).run(recoveredAt,id);
  db.prepare(`UPDATE connections SET status='connected',last_collected_at=?1,last_error=NULL,
    collection_sources=json_remove(json_set(collection_sources,'$[0].status','available'),'$[0].error')
    WHERE id=?2`).run(recoveredAt,id);
  const [recovered] = (await load(db,recoveredAt,id)).rows;
  assert.deepEqual(recovered?.balance,{amount:'17.00001',currency:'CNY'});
  assert.equal(recovered?.reason,'incomplete_history');

  for (const row of [switched,unscoped]) {
    assert.deepEqual([row?.balance ?? null,row?.averageDailyDebit ?? null,row?.exhaustionAt ?? null],[null,null,null]);
  }
});

test('Kimi current reads require a wallet from the current payer association while history stays accessible',async t=>{
  using sql = new DatabaseSync(':memory:');
  const migrations = new URL('../../../packages/db/migrations/',import.meta.url);
  for (const migration of readdirSync(migrations).filter(file=>file.endsWith('.sql')).sort()) {
    sql.exec(readFileSync(new URL(migration,migrations),'utf8'));
  }
  sql.limits.exprDepth = 100;
  const db = adapter(sql);
  const id = 'wallet';
  const walletMetric = 'moonshot.admin_available_balance';
  const {billingAccountKey,latest} = await moonshotWallet(sql,id,'CNY');
  sql.exec(`INSERT INTO observations(connection_id,resource_id,metric_id,kind,value,unit,currency,source,quality,coverage,completeness,observed_at)
    SELECT connection_id,resource_id,metric_id,kind,value,unit,currency,source,quality,coverage,completeness,observed_at FROM metric_current;
    INSERT INTO balance_rules(connection_id,revision,resource_id,metric_id,currency,threshold)
    VALUES ('wallet','saved','account','moonshot.admin_available_balance','CNY','5')`);
  const query = {connectionId:id,metricId:walletMetric,limit:10};
  const current = async () => (await queryMetrics(db,query)).map(row=>row.value);
  const archive = async () => (await queryMetrics(db,{...query,history:true})).map(row=>row.value);
  const settings = async () => {
    const [row] = await balanceRuleSettings(db);
    return [row?.rule?.revision,row?.targets.map(target=>target.value)] as const;
  };
  const savePayer = sql.prepare(`INSERT INTO moonshot_forecast_payers(connection_id,billing_account_key,currency,observed_at)
    VALUES (?1,?2,'CNY',?3) ON CONFLICT(connection_id) DO UPDATE SET
    billing_account_key=excluded.billing_account_key, observed_at=excluded.observed_at`);
  savePayer.run(id,billingAccountKey,observedAt);
  const failWalletRead = (at: string) => sql.prepare(`UPDATE connections SET status='partial',last_collected_at=?1,
    last_attempt_at=?2,last_error='timeout',collection_sources=json_set(collection_sources,'$[0].status','unavailable','$[0].error','timeout')
    WHERE id=?3`).run(at,Date.parse(at)-1,id);

  // The same verified association can still show its last known balance after a failed refresh.
  const failedAt = '2026-12-02T12:10:00.000Z';
  failWalletRead(failedAt);
  assert.deepEqual(await current(),['7.00007']);
  assert.deepEqual(await settings(),['saved',['7.00007']]);

  const switchedAt = '2026-12-02T12:20:00.000Z';
  savePayer.run(id,await accountKey('moonshot','china/replacement'),switchedAt);
  failWalletRead(switchedAt);
  await t.test('a different payer withholds the old current measurement',async()=>{
    assert.deepEqual(await current(),[]);
  });
  await t.test('a different payer withholds the old balance target and keeps the saved rule',async()=>{
    assert.deepEqual(await settings(),['saved',[]]);
  });
  assert.deepEqual(await archive(),['7.00007']);

  const returnedAt = '2026-12-02T12:30:00.000Z';
  savePayer.run(id,billingAccountKey,returnedAt);
  failWalletRead(returnedAt);
  await t.test('returning to the original payer does not revive its old wallet',async()=>{
    const [forecast] = (await load(sql,returnedAt,id)).rows;
    assert.deepEqual([await current(),await settings(),forecast?.balance ?? null],[[],['saved',[]],null]);
  });
  await t.test('an earlier forecast clock cannot ignore the saved return to the original payer',async()=>{
    const [forecast] = (await load(sql,'2026-12-02T12:25:00.000Z',id)).rows;
    assert.deepEqual([forecast?.balance ?? null,forecast?.exhaustionAt ?? null],[null,null]);
  });
  assert.deepEqual(await archive(),['7.00007']);

  const refreshedAt = '2026-12-02T12:40:00.000Z';
  sql.prepare('UPDATE moonshot_wallet_receipts SET observed_at=?,latest_bill_day=? WHERE connection_id=?').run(refreshedAt,latest,id);
  sql.prepare('UPDATE metric_current SET value=?,observed_at=? WHERE connection_id=? AND metric_id=?')
    .run('21.00001',refreshedAt,id,walletMetric);
  sql.prepare(`UPDATE connections SET status='connected',last_collected_at=?1,last_error=NULL,
    collection_sources=json_remove(json_set(collection_sources,'$[0].status','available'),'$[0].error')
    WHERE id=?2`).run(refreshedAt,id);
  assert.deepEqual(await current(),['21.00001']);
  assert.deepEqual(await settings(),['saved',['21.00001']]);
});

test('Kimi does not reuse the prior reporting day when a collection finishes across 07:00 in Shanghai',async()=>{
  using db = database();
  const before = '2026-12-02T22:59:59.999Z';
  const cutoff = '2026-12-02T23:00:00.000Z';
  const {latest,bills} = await moonshotWallet(db,'one','USD','7',before);
  await bills(Array(7).fill('1'));
  assert.equal(latest,'2026-12-01');
  assert.equal((await load(db,before,'one')).rows[0]?.reason,'projected');
  db.prepare('UPDATE connections SET last_collected_at=?').run(cutoff);
  db.prepare('UPDATE moonshot_wallet_receipts SET observed_at=?').run(cutoff);
  db.prepare('UPDATE metric_current SET observed_at=?').run(cutoff);
  db.prepare('UPDATE cost_records SET observed_at=? WHERE reported_date=?').run(cutoff,latest);
  assert.deepEqual([(await load(db,cutoff,'one')).rows[0]?.reason,(await load(db,cutoff,'one')).rows[0]?.averageDailyDebit],
    ['incomplete_history',null]);
  const current = await moonshotWallet(db,'fresh','USD','7',cutoff);
  assert.equal(current.latest,'2026-12-02');
  await current.bills(Array(7).fill('1'));
  assert.equal((await load(db,cutoff,'fresh')).rows[0]?.exhaustionAt,'2026-12-09T23:00:00.000Z');
});

test('Kimi rejects a superseded day when a second connection has newer evidence for the same payer',async()=>{
  using db = database();
  const {latest,bills} = await moonshotWallet(db,'payer','CNY');
  await bills(Array(7).fill('1.00001'));
  db.exec(`INSERT INTO connections(id,provider_id,label,status,created_at,due_at,lease_token)
    VALUES ('peer','moonshot','Other key','connected','2026-01-01',0,'test')`);
  const {periodStart,periodEnd} = moonshotReportingDay(latest);
  const revisedAt = '2026-12-02T12:30:00.000Z';
  const [original] = await mapCostRecords('moonshot','peer',[{resourceId:'account',metricId:'moonshot.daily_billed_fee',kind:'cost',
    value:'1.00001',unit:'money',currency:'CNY',source:'api',quality:'actual',coverage:'account',completeness:'complete',
    observedAt:revisedAt,reportedDate:latest,periodStart,periodEnd,costEvidence:{billingAccountId:'china/fixture-payer'}}]);
  assert.ok(original);
  const write = async (revision:typeof original) => {
    for (const statement of costRecordWrites(adapter(db),{connectionId:'peer',generation:0,leaseToken:'test'},[revision])) await statement.run();
  };
  await write(original);
  assert.equal((await load(db,revisedAt,'payer')).rows[0]?.reason,'projected');
  await write({...original,observedAt:'2026-12-02T12:31:00.000Z',mappingVersion:'moonshot/empty_daily_bill',
    completeness:'unknown',reportedCost:null});
  assert.equal((await load(db,revisedAt,'payer')).rows[0]?.reason,'projected');
  assert.equal((await load(db,'2026-12-02T12:31:01.000Z','payer')).rows[0]?.reason,'incomplete_history');
});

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


test('wallet preview filters the native currency and category before the candidate limit',async()=>{
  using db = database();
  wallet(db,'a-usd');
  openRouterWallet(db,'b-router');
  await moonshotWallet(db,'z-cny','CNY');
  const now = new Date(observedAt);
  const preview = {connectionIds:['a-usd','b-router','z-cny'],limit:1};
  const cny = await loadBalanceForecasts(adapter(db),{now,preview,scope:{currency:'CNY'}});
  assert.deepEqual(cny.rows.map(row=>[row.connectionId,row.currency]),[['z-cny','CNY']]);
  assert.equal(cny.truncated,false);
  const router = await loadBalanceForecasts(adapter(db),{now,preview,scope:{
    currency:'USD',sectionMetrics:{ids:['openrouter.remaining_credits'],other:false}
  }});
  assert.deepEqual(router.rows.map(row=>row.connectionId),['b-router']);
  assert.equal(router.truncated,false);
  const inverse = await loadBalanceForecasts(adapter(db),{now,preview,scope:{
    currency:'USD',sectionMetrics:{ids:['matmul_cloud.credit_balance'],other:true}
  }});
  assert.deepEqual(inverse.rows.map(row=>row.connectionId),['b-router']);
});

test('wallet preview requires an exact observed balance within the inclusive start and exclusive end before the limit',async()=>{
  using db = database();
  await moonshotWallet(db,'a-old','CNY','3','2026-12-02T10:59:59.999Z');
  await moonshotWallet(db,'b-end','CNY','4','2026-12-02T12:00:00.000Z');
  await moonshotWallet(db,'z-in-window','CNY','5','2026-12-02T11:00:00.000Z');
  db.exec("UPDATE metric_current SET observed_at='2026-12-02T11:00:00.000Z' WHERE connection_id='a-old'");
  const report = await loadBalanceForecasts(adapter(db),{now:new Date(observedAt),
    preview:{connectionIds:['a-old','b-end','z-in-window'],limit:1},scope:{
      observedFrom:'2026-12-02T11:00:00.000Z',observedTo:observedAt
    }});
  assert.deepEqual(report.rows.map(row=>[row.connectionId,row.balance]),[['z-in-window',{amount:'5',currency:'CNY'}]]);
  assert.equal(report.truncated,false);
});

test('scoped raw balances preserve exact values for a provider without a wallet forecast',async()=>{
  using db = database();
  const id = 'selected';
  db.exec(`INSERT INTO connections(id,provider_id,label,status,created_at,due_at) VALUES
    ('selected','digitalocean','Selected account','connected','2026-01-01',0),
    ('other','digitalocean','Other account','connected','2026-01-01',0)`);
  const insert = db.prepare(`INSERT INTO metric_current(connection_id,resource_id,metric_id,kind,value,unit,currency,source,
    quality,coverage,completeness,observed_at) VALUES (?1,?2,?3,'balance',?4,?5,?6,?7,'actual','resource','complete',?8)`);
  const exact = '9007199254740993.000000000000000001';
  const metricId = 'digitalocean.account_balance';
  const before = '2026-12-02T10:59:59.999Z';
  const within = '2026-12-02T11:00:00.000Z';
  const future = '2026-12-02T12:00:00.001Z';
  insert.run(id,'only-matching',metricId,exact,'money','USD','api',within);
  insert.run(id,'outside-end',metricId,'3','money','USD','api',observedAt);
  insert.run(id,'outside-start',metricId,'4','money','USD','api',before);
  insert.run(id,'in-future',metricId,'5','money','USD','api',future);
  insert.run(id,'wrong-source',metricId,'6','money','USD','fixture','2026-12-02T11:59:00.000Z');
  insert.run(id,'wrong-category','digitalocean.month_to_date_balance','7','money','USD','api','2026-12-02T11:58:00.000Z');
  insert.run(id,'unit-balance',metricId,'8','credits','','api','2026-12-02T11:57:00.000Z');
  insert.run(id,'wrong-currency',metricId,'9','money','EUR','api','2026-12-02T11:56:00.000Z');
  insert.run('other','same-resource',metricId,'10','money','USD','api','2026-12-02T11:55:00.000Z');
  const scope = {connectionId:id,providerId:'digitalocean',now:new Date(observedAt),currency:'USD',
    sectionMetrics:{ids:[metricId],other:false},observedFrom:within,observedTo:observedAt,limit:1};
  const [row] = await loadScopedResourceBalances(adapter(db),scope);
  assert.deepEqual([row?.connectionId,row?.resourceId,row?.currency,row?.value,row?.observedAt],
    [id,'only-matching','USD',exact,within]);
  const [quantity] = await loadScopedResourceBalances(adapter(db),{...scope,currency:undefined});
  assert.deepEqual([quantity?.resourceId,quantity?.currency,quantity?.unit],['unit-balance',null,'credits']);
});

test('scoped raw Kimi balances honor a saved payer switch even when the request clock comes first',async()=>{
  using db = database();
  const {billingAccountKey} = await moonshotWallet(db,'wallet','CNY');
  const save = db.prepare(`INSERT INTO moonshot_forecast_payers VALUES ('wallet',?,'CNY',?)
    ON CONFLICT(connection_id) DO UPDATE SET billing_account_key=excluded.billing_account_key,observed_at=excluded.observed_at`);
  save.run(billingAccountKey,observedAt);
  const scope = {connectionId:'wallet',providerId:'moonshot',now:new Date(observedAt),currency:'CNY'};
  assert.deepEqual((await loadScopedResourceBalances(adapter(db),scope)).map(row=>row.value),['7.00007']);
  save.run(await accountKey('moonshot','china/other'),'2026-12-02T12:15:00.000Z');
  assert.deepEqual(await loadScopedResourceBalances(adapter(db),scope),[]);
});
