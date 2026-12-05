import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { anthropicAnalyticsCostRef, ociCostAnalysisRef, openaiOrganizationCostRef } from '../../../packages/providers/src/cost-mapping.ts';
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

function openaiConnection(db: DatabaseSync, id = 'openai-one') {
  db.prepare(`INSERT INTO connections(id,provider_id,label,status,created_at,due_at)
    VALUES (?,'openai',?,'connected','2024-01-01T00:00:00.000Z',0)`).run(id,id);
}

function openaiDay(db: DatabaseSync, day: number, amount: string, options: {
  id?:string; receiptDay?:number; hour?:string; currency?:string; completeness?:string; key?:string;
} = {}) {
  const id = options.id ?? 'openai-one';
  const collected = options.receiptDay ?? day + 2;
  const hour = options.hour ?? '00';
  const currency = options.currency ?? 'USD';
  snapshot(db,id,'openai.daily_cost',day,amount,collected,options.completeness ?? 'complete',hour,{
    source:openaiOrganizationCostRef,revision:null,currency,key:options.key ?? [day,collected,hour,currency].join('/')
  });
}

function load(db: DatabaseSync, now = '2024-02-04T17:00:00.000Z', connectionId?: string, ociConnectionId?: string|null,
  openaiConnectionId?: string|null, cloudflareConnectionId?: string|null) {
  const adapter = { prepare(sql: string) {
    return { bind(...params: (string | number | null)[]) {
      return { all: async () => ({ results: db.prepare(sql).all(...params) }) };
    } };
  } } as unknown as D1Database;
  return loadCurrentForecasts(adapter, { now: new Date(now), connectionId, ociConnectionId, openaiConnectionId, cloudflareConnectionId });
}

function cloudflareConnection(db: DatabaseSync, id: string) {
  db.prepare(`INSERT INTO connections(id,provider_id,label,status,created_at,due_at)
    VALUES (?,'cloudflare',?,'connected','2024-01-01T00:00:00.000Z',0)`).run(id,id);
}

function cloudflareDay(db: DatabaseSync, id: string, day: number, charges: Array<[string,string|null,string?,boolean?]>,
  {account = 'payer',at = `2024-02-${String(day + 1).padStart(2,'0')}T07:00:00.000Z`}: {account?:string;at?:string} = {}) {
  const receipt = charges.map(([currency,amount,anchor = '2024-02-01T00:00:00.000Z',adjustment]) =>
    [currency,'cloudflare.daily_billed_usage_cost',amount,anchor,adjustment ?? null]);
  db.prepare(`INSERT OR REPLACE INTO cloudflare_daily_billing_receipts
    (connection_id,charge_date,billing_account_key,observed_at,charges) VALUES (?,?,?,?,?)`)
    .run(id,`2024-02-${String(day).padStart(2,'0')}`,account,at,JSON.stringify(receipt));
}

test('Cloudflare forecasts exact metered cost from consecutive calendar-aligned receipts in each original currency', async () => {
  using db = database();
  cloudflareConnection(db,'cf');
  for (const day of [1,2,3,4]) cloudflareDay(db,'cf',day,[
    ['USD','0.00001',undefined,false],['EUR','0',undefined,false],['GBP','300','2024-01-15T00:00:00.000Z',false]
  ]);
  const before = await load(db,'2024-02-05T05:59:59.999Z');
  assert.equal(before.cloudflareCoverage.expectedThrough,'2024-02-04');
  assert.equal(before.rows.find(row=>row.currency === 'USD')?.observedDays,3);
  const missingLatest = await load(db,'2024-02-05T06:00:00.000Z');
  assert.equal(missingLatest.cloudflareCoverage.expectedThrough,'2024-02-05');
  assert.equal(missingLatest.rows.find(row=>row.currency === 'USD')?.reason,'incomplete_history');
  const report = await load(db,'2024-02-05T07:00:00.000Z');
  assert.deepEqual(report.cloudflareCoverage,{state:'ready',connection:{id:'cf',label:'cf'},
    expectedThrough:'2024-02-05',unavailableCurrencies:['GBP'],misalignedCurrencies:['GBP']});
  assert.deepEqual(report.rows.map(row=>[row.providerId,row.method,row.forecast]),[
    ['cloudflare','utc_daily_metered_cost_run_rate',{amount:'0',currency:'EUR'}],
    ['cloudflare','utc_daily_metered_cost_run_rate',{amount:'0.00029',currency:'USD'}]
  ]);
  assert.deepEqual(report.rows[1]?.backtest,{scoredDays:1,meanAbsoluteError:{amount:'0',currency:'USD'}});
  assert.deepEqual(report.rows[1]?.scenarioRange,{low:{amount:'0.00029',currency:'USD'},high:{amount:'0.00029',currency:'USD'}});
});

test('Cloudflare withholds mixed billing cycles, adjusted days and conflicted duplicate payer receipts', async () => {
  using db = database();
  cloudflareConnection(db,'cf');
  cloudflareConnection(db,'peer');
  const now = '2024-02-05T12:00:00.000Z';
  for (const day of [1,2,3,4]) cloudflareDay(db,'cf',day,[['USD','3',undefined,false],['EUR','7',undefined,false]]);
  assert.equal((await load(db,now)).cloudflareCoverage.state,'ambiguous_scope');
  assert.equal((await load(db,now,'a')).cloudflareCoverage.state,'no_connection');
  assert.equal((await load(db,now,undefined,undefined,undefined,'cf')).rows[1]?.forecast?.amount,'87');
  cloudflareDay(db,'cf',3,[['USD','3',undefined,false],['EUR','7','2024-02-03T00:00:00.000Z',false]]);
  cloudflareDay(db,'peer',2,[['USD','15',undefined,false],['EUR','7',undefined,false]],{at:'2024-02-03T09:00:00.000Z'});
  const report = await load(db,now,'cf');
  assert.deepEqual(report.cloudflareCoverage.misalignedCurrencies,['EUR']);
  assert.ok(report.rows.every(row=>row.forecast === null));
  cloudflareDay(db,'cf',2,[['USD','15',undefined,true],['EUR','7',undefined,false]],{at:'2024-02-05T11:00:00.000Z'});
  assert.ok((await load(db,now,'cf')).rows.every(row=>row.forecast === null));
  cloudflareDay(db,'cf',2,[['USD','15',undefined,false],['EUR','7',undefined,false]],{at:'2024-02-05T11:00:00.000Z'});
  const restored = (await load(db,now,'cf')).rows.find(row=>row.currency === 'USD');
  assert.deepEqual(restored?.forecast,{amount:'174',currency:'USD'});
  assert.equal(restored?.backtest,null);
  cloudflareDay(db,'cf',1,[],{at:'2024-02-05T11:00:00.000Z'});
  assert.equal((await load(db,now,'cf')).rows.find(row=>row.currency === 'USD')?.reason,'incomplete_history');
});

test('Cloudflare peer charge order leaves identical receipts comparable, but tied contrary receipts are withheld', async () => {
  using db = database();
  for (const id of ['cf','peer']) cloudflareConnection(db,id);
  const now = '2024-02-05T08:00:00.000Z';
  for (const day of [1,2,3,4]) cloudflareDay(db,'cf',day,[['USD','3',undefined,false],['EUR','7',undefined,false]]);
  cloudflareDay(db,'peer',2,[['EUR','7',undefined,false],['USD','3',undefined,false]]);
  assert.deepEqual((await load(db,now,'cf')).rows.map(row=>row.forecast?.amount),['203','87']);
  cloudflareDay(db,'peer',2,[['EUR','7',undefined,false],['USD','5',undefined,false]]);
  assert.deepEqual((await load(db,now,'cf')).rows.map(row=>row.reason),['projected','incomplete_history']);
});

test('an early dated report immediately withholds the forecast for a mixed-anchor currency', async () => {
  using db = database();
  cloudflareConnection(db,'cf');
  for (const day of [1,2,3]) cloudflareDay(db,'cf',day,[['USD','2',undefined,false]]);
  const now = '2024-02-05T04:00:00.000Z';
  assert.equal((await load(db,now)).rows[0]?.forecast?.amount,'58');
  const at = '2024-02-05T02:00:00.000Z';
  db.prepare(`INSERT INTO cloudflare_daily_billing_receipts
    (connection_id,charge_date,billing_account_key,observed_at,charges) VALUES ('cf','2024-02-04','payer',?,?)`)
    .run(at,JSON.stringify([
      ['USD','cloudflare.daily_workers_billed_usage_cost',null,'2024-02-01T00:00:00.000Z',false,'15'],
      ['USD','cloudflare.daily_r2_billed_usage_cost',null,'2024-02-03T00:00:00.000Z',false,'500']
    ]));
  const revised = await load(db,now);
  assert.equal(revised.cloudflareCoverage.expectedThrough,'2024-02-05');
  assert.deepEqual(revised.cloudflareCoverage.misalignedCurrencies,['USD']);
  assert.equal(revised.rows.length,0);
  cloudflareDay(db,'cf',4,[],{at});
  assert.equal((await load(db,now)).rows[0]?.reason,'incomplete_history');
});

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

test('an OpenRouter evidence read failure leaves the other month-end forecasts usable', async context => {
  using db = database();
  context.mock.method(console,'warn',()=>{});
  for (const day of [1,2,3]) snapshot(db,'a','anthropic.daily_cost',day,'2');
  db.exec('DROP TABLE openrouter_activity_receipts');
  const report = await load(db);
  assert.deepEqual(report.rows.map(({providerId,forecast})=>[providerId,forecast]),
    [['anthropic',{amount:'58',currency:'USD'}]]);
  assert.deepEqual(report.openrouterCoverage,{state:'unavailable',connection:null,expectedThrough:null,
    unavailableCurrencies:[],missingDates:[],adjustmentDates:[]});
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

test('OpenAI forecasts exact reported costs at the one-day UTC maturity boundary', async () => {
  using db = database();
  openaiConnection(db);
  for (const [day,amount] of [[1,'0'],[2,'-0.000000000000000001'],[3,'3.000000000000000001']] as const) {
    openaiDay(db,day,amount);
  }
  const before = await load(db,'2024-02-04T23:59:59.999Z');
  assert.equal(before.openaiCoverage.expectedThrough,'2024-02-03');
  assert.deepEqual(before.rows.map(({forecast,reason}) => [forecast,reason]),[[null,'insufficient_days']]);
  const mature = await load(db,'2024-02-05T00:00:00.000Z');
  assert.deepEqual(mature.openaiCoverage,{state:'ready',connection:{id:'openai-one',label:'openai-one'},
    expectedThrough:'2024-02-04',unavailableCurrencies:[]});
  const [row] = mature.rows;
  assert.equal(mature.periodEnd,'2024-03-01');
  assert.deepEqual(row?.forecast,{amount:'29',currency:'USD'});
  assert.deepEqual(row?.scenarioRange,{low:{amount:'2.999999999999999974',currency:'USD'},
    high:{amount:'81.000000000000000026',currency:'USD'}});
  assert.equal(row?.method,'utc_daily_reported_cost_run_rate');
  assert.equal(row?.sourceRef,openaiOrganizationCostRef);
  assert.equal(row?.lastObservedAt,'2024-02-05T00:00:00.000Z');
});

test('OpenAI requires a mature receipt and leaves a trailing omission or replacement as a gap', async () => {
  using db = database();
  openaiConnection(db);
  for (const day of [1,2,3]) openaiDay(db,day,'2');
  openaiDay(db,4,'200',{receiptDay:5,hour:'23'});
  const now = '2024-02-06T17:00:00.000Z';
  const before = await load(db,now);
  assert.equal(before.openaiCoverage.expectedThrough,'2024-02-05');
  assert.equal(before.rows[0]?.reason,'incomplete_history');
  assert.equal(before.rows[0]?.observedDays,3);
  openaiDay(db,4,'0');
  const [ready] = (await load(db,now)).rows;
  assert.deepEqual(ready?.forecast,{amount:'43.5',currency:'USD'});
  assert.deepEqual(ready?.backtest,{scoredDays:1,meanAbsoluteError:{amount:'2',currency:'USD'}});
  db.exec("INSERT INTO openai_daily_cost_absences VALUES ('openai-one','2024-02-04','2024-02-06T01:00:00.000Z')");
  assert.equal((await load(db,now)).rows[0]?.forecast,null);
  openaiDay(db,4,'2',{receiptDay:6,hour:'02',currency:'EUR'});
  assert.deepEqual((await load(db,now)).rows.map(({currency,forecast,observedDays})=>[currency,forecast,observedDays]),
    [['EUR',null,1],['USD',null,3]]);
  openaiDay(db,4,'0',{receiptDay:6,hour:'03'});
  const restored = await load(db,now);
  assert.deepEqual(restored.openaiCoverage.unavailableCurrencies,['EUR']);
  assert.deepEqual(restored.rows.map(({currency,forecast})=>[currency,forecast]),[['USD',{amount:'43.5',currency:'USD'}]]);
});

test('OpenAI forecasts only the selected connection without changing the independent OCI scope', async () => {
  using db = database();
  for (const id of ['openai-one','openai-two']) openaiConnection(db,id);
  ociConnection(db);
  for (const day of [1,2,3,4]) openaiDay(db,day,'0',{id:'openai-two'});
  for (const day of [1,2,3]) ociDay(db,day,'USD','1');
  const now = '2024-02-06T00:00:00.000Z';
  assert.equal((await load(db,now)).openaiCoverage.state,'ambiguous_scope');
  assert.equal((await load(db,now,undefined,undefined,'unknown')).openaiCoverage.state,'no_connection');
  assert.equal((await load(db,now,'oci-one')).openaiCoverage.state,'no_connection');
  const both = await load(db,now,undefined,undefined,'openai-two');
  assert.deepEqual(both.rows.map(({providerId,forecast})=>[providerId,forecast?.amount]),[['oci','29'],['openai','0']]);
  const scoped = await load(db,now,'openai-two');
  assert.equal(scoped.ociCoverage.state,'no_connection');
  assert.deepEqual(scoped.rows.map(({connectionId,forecast})=>[connectionId,forecast?.amount]),[['openai-two','0']]);
});

test('forecast callers may select the same saved connection with uppercase UUID letters', async () => {
  using db = database();
  const id = 'aa000000-0000-4000-8000-000000000002';
  openaiConnection(db,id);
  for (const day of [1,2,3]) openaiDay(db,day,'1',{id});
  const now = '2024-02-05T00:00:00.000Z';
  const report = await load(db,now,id.toUpperCase());
  assert.equal(report.openaiCoverage.connection?.id,id);
  assert.deepEqual(report.rows.map(({forecast})=>forecast?.amount),['29']);
});
