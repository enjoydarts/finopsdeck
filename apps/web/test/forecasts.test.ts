import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { anthropicAnalyticsCostRef, ociCostAnalysisRef } from '../../../packages/providers/src/cost-mapping.ts';
import { loadCurrentForecasts } from '../src/lib/server/forecasts.ts';

function database() {
  const db = new DatabaseSync(':memory:');
  const migrations = new URL('../../../packages/db/migrations/',import.meta.url);
  for (const name of readdirSync(migrations).filter(name => name.endsWith('.sql')).sort()) {
    db.exec(readFileSync(new URL(name,migrations),'utf8'));
  }
  db.exec(`INSERT INTO connections (id, provider_id, label, status, created_at, due_at) VALUES
    ('a','anthropic','Main','connected','2024-01-01T00:00:00.000Z',0),
    ('b','anthropic','Other','connected','2024-01-01T00:00:00.000Z',0),
    ('c','vercel','Fixed-fee report','connected','2024-01-01T00:00:00.000Z',0)`);
  return db;
}

function ociConnection(db: DatabaseSync, id = 'oci-one') {
  db.prepare(`INSERT INTO connections (id,provider_id,label,status,created_at,due_at)
    VALUES (?,'oci',?,'connected','2024-01-01T00:00:00.000Z',0)`).run(id,id);
}

function snapshot(db: DatabaseSync, connection: string, metric: string, day: number, value: string,
  collectedAt = day + 1, completeness = 'complete', hour = '12', options: {
    source?: string; revision?: string | null; key?: string; currency?: string; billed?: string; account?: string;
  } = {}) {
  const date = (d: number) => '2024-02-' + String(d).padStart(2, '0');
  const observedAt = date(collectedAt) + 'T' + hour + ':00:00.000Z';
  const start = date(day) + 'T00:00:00.000Z';
  const end = date(day + 1) + 'T00:00:00.000Z';
  db.prepare(`INSERT INTO observations (connection_id, resource_id, metric_id, kind, value, unit, currency, source,
    quality, coverage, completeness, observed_at, period_start, period_end)
    VALUES (?, 'account', ?, 'cost', ?, 'money', ?, 'api', 'actual', 'account', ?, ?, ?, ?)`)
    .run(connection, metric, value, options.currency ?? 'USD', completeness, observedAt, start, end);
  db.prepare(`INSERT INTO cost_records (connection_id,source_record_key,source_revision,mapping_version,source_type,source_ref,
    billing_currency,charge_period_start,charge_period_end,reported_cost,billed_cost,metric_id,grain,scope,completeness,observed_at,
    billing_account_key)
    VALUES (?,?,?,?,'provider_api',?,?,?,?,?, ?,?,'daily','account',?,?,?)`)
    .run(connection, options.key ?? JSON.stringify([metric, start, observedAt]),
      options.revision === undefined ? observedAt : options.revision, metric.split('.')[0] + '/1',
      options.source ?? anthropicAnalyticsCostRef, options.currency ?? 'USD', start, end,
      options.billed === undefined ? value : null, options.billed ?? null, metric, completeness, observedAt, options.account ?? null);
}

function ociDay(db: DatabaseSync, day: number, currency: string, amount: string, options: {
  id?:string; receiptDay?:number; hour?:string; account?:string; billed?:string; completeness?:string; source?:string; key?:string;
} = {}) {
  snapshot(db,options.id ?? 'oci-one','oci.daily_cost',day,amount,options.receiptDay ?? day + 3,
    options.completeness ?? 'complete',options.hour ?? '00',{
      account:options.account ?? 'one-tenancy',currency,billed:options.billed,revision:null,
      source:options.source ?? ociCostAnalysisRef,key:options.key ?? [day,currency,options.receiptDay ?? day+3,options.hour ?? '00'].join('/')
    });
}

function load(db: DatabaseSync, now = '2024-02-04T17:00:00.000Z', connectionId?: string, ociConnectionId?: string|null) {
  const adapter = { prepare(sql: string) {
    return { bind(...params: (string | number | null)[]) {
      return { all: async () => ({ results: db.prepare(sql).all(...params) }) };
    } };
  } } as unknown as D1Database;
  return loadCurrentForecasts(adapter, { now: new Date(now), connectionId, ociConnectionId });
}

test('projects eligible usage only and replaces each revised day without assuming missing usage', async () => {
  using db = database();
  for (const day of [1, 2, 3]) {
    snapshot(db, 'a', 'anthropic.daily_cost', day, '1');
    snapshot(db, 'c', 'vercel.daily_billed_cost', day, '10');
  }
  snapshot(db, 'a', 'anthropic.daily_cost', 2, '4', 4, 'complete', '14');
  snapshot(db, 'a', 'anthropic.daily_cost', 4, '50', 4, 'complete', '16');
  snapshot(db, 'b', 'anthropic.daily_cost', 1, '0');
  snapshot(db, 'b', 'anthropic.daily_cost', 3, '1');

  const report = await load(db);
  assert.equal(report.periodStart, '2024-02-01');
  assert.equal(report.periodEnd, '2024-03-01');
  assert.equal(report.rows.length, 2);
  assert.deepEqual(report.rows.find(r => r.connectionId === 'a')?.forecast, { amount: '58', currency: 'USD' });
  assert.equal(report.rows[0]?.sourceRef, anthropicAnalyticsCostRef);
  assert.equal(report.rows.find(r => r.connectionId === 'a')?.observedThrough, '2024-02-04');
  assert.equal(report.rows.find(r => r.connectionId === 'a')?.lastObservedAt, '2024-02-04T14:00:00.000Z');
  assert.equal(report.rows.find(r => r.connectionId === 'b')?.reason, 'incomplete_history');
  assert.equal(report.rows.find(r => r.connectionId === 'b')?.observedDays, 2);
  assert.deepEqual((await load(db, undefined, 'b')).rows.map(r => r.connectionId), ['b']);
});

test('withholds a forecast if its most recent revision is partial or its daily data is stale', async () => {
  using db = database();
  for (const day of [1, 2, 3]) snapshot(db, 'a', 'anthropic.daily_cost', day, '1');
  snapshot(db, 'a', 'anthropic.daily_cost', 1, '12', 4, 'partial', '14');
  const report = await load(db);
  assert.equal(report.rows[0]?.reason, 'incomplete_history');
  assert.equal(report.rows[0]?.forecast, null);
  const stale = await load(db, '2024-02-06T17:00:00.000Z');
  assert.equal(stale.rows[0]?.reason, 'stale_history');
  assert.equal(stale.rows[0]?.forecast, null);
  assert.equal(stale.rows[0]?.observedDays, 2);
  assert.equal(stale.rows[0]?.scenarioRange, null);
  assert.equal(stale.rows[0]?.backtest, null);
});

test('monthly forecast exposes an original-currency scenario and preceding-days-only backtest', async () => {
  using db = database();
  for (const day of [5,3,1,4,2]) snapshot(db, 'a', 'anthropic.daily_cost', day, String(day));
  const report = await load(db, '2024-02-06T17:00:00.000Z', 'a');
  assert.equal(report.rows[0]?.observedDays, 5);
  assert.deepEqual(report.rows[0]?.forecast, {amount:'87',currency:'USD'});
  assert.deepEqual(report.rows[0]?.scenarioRange, {low:{amount:'39',currency:'USD'},high:{amount:'135',currency:'USD'}});
  assert.deepEqual(report.rows[0]?.backtest, {scoredDays:2,meanAbsoluteError:{amount:'2.25',currency:'USD'}});
});

test('a newer compatibility report keeps the day out of the forecast', async () => {
  using db = database();
  for (const day of [1, 2, 3]) snapshot(db, 'a', 'anthropic.daily_cost', day, '2');
  snapshot(db, 'a', 'anthropic.daily_cost', 2, '500', 4, 'complete', '14', {
    source: 'https://platform.claude.com/docs/en/api/beta/organization/analytics/cost_report/list'
  });
  const [row] = (await load(db)).rows;
  assert.equal(row?.reason, 'incomplete_history');
  assert.equal(row?.forecast, null);
  assert.equal(row?.observedDays, 2);
});

test('unproved, precutoff, billed-only and non-USD readings supply no comparable amount', async () => {
  using db = database();
  snapshot(db, 'a', 'anthropic.daily_cost', 1, '100', 2, 'complete', '12', { revision: null });
  snapshot(db, 'a', 'anthropic.daily_cost', 2, '100', 3, 'complete', '12', { revision: '2024-02-02T23:59:59.000Z' });
  snapshot(db, 'a', 'anthropic.daily_cost', 3, '100', 4, 'complete', '12', { billed: '100' });
  snapshot(db, 'a', 'anthropic.daily_cost', 4, '100', 5, 'complete', '12', { currency: 'EUR' });
  const [row] = (await load(db, '2024-02-05T17:00:00.000Z')).rows;
  assert.equal(row?.reason, 'incomplete_history');
  assert.equal(row?.observedDays, 0);
});

test('equal-ranked duplicate evidence cannot become a forecast input', async () => {
  using db = database();
  for (const day of [1, 2, 3]) snapshot(db, 'a', 'anthropic.daily_cost', day, '0');
  assert.deepEqual((await load(db)).rows[0]?.forecast, { amount: '0', currency: 'USD' });
  db.exec(`INSERT INTO cost_records SELECT connection_id, 'duplicate', source_revision, mapping_version, focus_input_version,
    source_type, source_ref, billing_account_key, billing_currency, billing_period_start, billing_period_end, charge_period_start,
    charge_period_end, billed_cost, effective_cost, list_cost, contracted_cost, '90', estimated_cost, manual_cost, service_name,
    resource_id, metric_id, grain, scope, completeness, observed_at, reported_date
    FROM cost_records WHERE charge_period_start = '2024-02-02T00:00:00.000Z'`);
  const [row] = (await load(db)).rows;
  assert.equal(row?.forecast, null);
  assert.equal(row?.observedDays, 2);
});

test('raw observations without ledger provenance cannot fill a forecast gap', async () => {
  using db = database();
  for (const day of [1, 2, 3]) snapshot(db, 'a', 'anthropic.daily_cost', day, '2');
  db.exec("DELETE FROM cost_records WHERE charge_period_start = '2024-02-02T00:00:00.000Z'");
  const [row] = (await load(db)).rows;
  assert.equal(row?.reason, 'incomplete_history');
  assert.equal(row?.observedDays, 2);
});

test('OCI forecasts native-currency reported amounts at the 48-hour UTC boundary in a leap month', async () => {
  using db = database();
  ociConnection(db);
  for (const day of [1,2,3]) {
    ociDay(db,day,'EUR','0');
    ociDay(db,day,'USD','2.25');
    ociDay(db,day,'JPY','-1');
  }
  const before = await load(db,'2024-02-05T23:59:59.999Z');
  assert.equal(before.ociCoverage.expectedThrough,'2024-02-03');
  assert.ok(before.rows.every(row=>row.forecast === null && row.observedDays === 2));
  const report = await load(db,'2024-02-06T00:00:00.000Z');
  assert.equal(report.periodEnd,'2024-03-01');
  assert.deepEqual(report.ociCoverage,{state:'ready',connection:{id:'oci-one',label:'oci-one'},
    expectedThrough:'2024-02-04',unavailableCurrencies:[]});
  assert.deepEqual(report.rows.map(row=>[row.currency,row.forecast?.amount]),[['EUR','0'],['JPY','-29'],['USD','65.25']]);
  assert.ok(report.rows.every(row => row.method === 'utc_daily_reported_cost_run_rate' &&
    row.observedThrough === '2024-02-04' && row.lastObservedAt === '2024-02-06T00:00:00.000Z' &&
    row.sourceRef === ociCostAnalysisRef));
});

test('OCI preserves missing trailing days instead of shortening the projected baseline', async () => {
  using db = database();
  ociConnection(db);
  for (const day of [1,2,3]) ociDay(db,day,'USD','2');
  ociDay(db,4,'USD','12',{receiptDay:6,hour:'23'});
  ociDay(db,4,'EUR','1');
  const report = await load(db,'2024-02-07T01:00:00.000Z');
  const usd = report.rows.find(row=>row.currency==='USD');
  assert.equal(report.ociCoverage.expectedThrough,'2024-02-05');
  assert.equal(usd?.observedThrough,'2024-02-04');
  assert.equal(usd?.forecast,null);
  assert.equal(usd?.reason,'incomplete_history');
  assert.equal(usd?.observedDays,3);
  ociDay(db,4,'USD','2',{receiptDay:7,hour:'01'});
  assert.deepEqual((await load(db,'2024-02-07T01:00:00.000Z')).rows.find(row=>row.currency==='USD')?.forecast,
    {amount:'58',currency:'USD'});
  db.exec(`INSERT INTO oci_cost_empty_receipts VALUES ('oci-one','2024-02-04','2024-02-07T02:00:00.000Z')`);
  assert.equal((await load(db,'2024-02-07T03:00:00.000Z')).rows.find(row=>row.currency==='USD')?.forecast,null);
});

test('OCI uses a single reporting tenancy and keeps selection separate from Anthropic', async () => {
  using db = database();
  for (const id of ['oci-one','oci-two']) ociConnection(db,id);
  for (const day of [1,2,3]) {
    ociDay(db,day,'USD','4',{id:'oci-two'});
    snapshot(db,'a','anthropic.daily_cost',day,'1',day+2);
  }
  const date = '2024-02-06T12:00:00.000Z';
  const unscoped = await load(db,date);
  assert.equal(unscoped.ociCoverage.state,'ambiguous_scope');
  assert.deepEqual(unscoped.rows.map(row=>row.providerId),['anthropic']);
  const explicit = await load(db,date,'oci-two');
  assert.deepEqual(explicit.rows.map(row=>row.forecast?.amount),['116']);
  const ociSelected = await load(db,date,undefined,'oci-two');
  assert.deepEqual(ociSelected.rows.map(row=>row.providerId),['anthropic','oci']);
  const ociSkipped = await load(db,date,undefined,null);
  assert.equal(ociSkipped.ociCoverage.state,'no_connection');
  assert.deepEqual(ociSkipped.rows.map(row=>row.providerId),['anthropic']);
  assert.equal((await load(db,date,'a')).ociCoverage.state,'no_connection');
  ociDay(db,3,'USD','4',{id:'oci-two',account:'changed-tenancy',receiptDay:6,hour:'08'});
  assert.equal((await load(db,date,'oci-two')).ociCoverage.state,'ambiguous_scope');
});

test('OCI waits for a mature day in the current month and reports incompatible evidence without inventing a date', async () => {
  using db = database();
  ociConnection(db);
  assert.deepEqual((await load(db,'2024-02-03T23:59:59.999Z')).ociCoverage,{
    state:'waiting_for_period',connection:{id:'oci-one',label:'oci-one'},expectedThrough:null,unavailableCurrencies:[]
  });
  ociDay(db,1,'USD','90',{billed:'90'});
  const report = await load(db,'2024-02-04T00:00:00.000Z');
  assert.deepEqual(report.ociCoverage,{state:'unavailable',connection:{id:'oci-one',label:'oci-one'},
    expectedThrough:'2024-02-02',unavailableCurrencies:['USD']});
  assert.deepEqual(report.rows,[]);
});

test('an invalid stored decimal leaves an OCI forecast gap instead of failing the report', async () => {
  using db = database();
  ociConnection(db);
  ociDay(db,1,'USD','2');
  ociDay(db,2,'USD','2');
  ociDay(db,3,'USD','NaN');
  const report = await load(db,'2024-02-06T00:00:00.000Z');
  assert.equal(report.rows[0]?.forecast,null);
  assert.equal(report.rows[0]?.observedDays,2);
  assert.equal(report.rows[0]?.observedThrough,'2024-02-03');
});

test('OCI exposes a currency removed from all the latest receipts without reusing its old amounts', async () => {
  using db = database();
  ociConnection(db);
  for (const day of [1,2,3]) {
    ociDay(db,day,'USD','2');
    ociDay(db,day,'EUR','1');
    ociDay(db,day,'USD','2',{receiptDay:6,hour:'01'});
  }
  const report = await load(db,'2024-02-06T02:00:00.000Z');
  assert.deepEqual(report.ociCoverage.unavailableCurrencies,['EUR']);
  assert.deepEqual(report.rows.map(({currency,forecast})=>[currency,forecast]),[['USD',{amount:'58',currency:'USD'}]]);
});
