import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { anthropicAnalyticsCostRef, ociCostAnalysisRef, openaiOrganizationCostRef } from '../../../packages/providers/src/cost-mapping.ts';
import { loadCurrentForecasts, loadScopedUsageForecast } from '../src/lib/server/forecasts.ts';
import { captureCloudflareForecast } from '../src/lib/server/cloudflare-forecast-samples.ts';
import { loadCloudflareCostForecast } from '../src/lib/server/cloudflare-cost-forecast.ts';
import { openAIForecastScopeKey } from '../src/lib/server/openai-forecast-samples.ts';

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

function forecastDb(db:DatabaseSync,beforeWrite?:()=>void,beforeRead?:(params:readonly unknown[])=>void) {
  return { prepare(sql: string) {
    return { bind(...params: (string | number | null)[]) {
      return {
        all: async () => {beforeRead?.(params);return {results: db.prepare(sql).all(...params)};},
        first: async () => db.prepare(sql).get(...params) ?? null,
        run:()=>db.prepare(sql).run(...params)
      };
    } };
  },batch:async (stmts:{run:()=>unknown}[])=>{beforeWrite?.();return stmts.map(stmt=>stmt.run());} } as unknown as D1Database;
}

function load(db: DatabaseSync, now = '2024-02-04T17:00:00.000Z', connectionId?: string, ociConnectionId?: string|null,
  openaiConnectionId?: string|null, cloudflareConnectionId?: string|null) {
  return loadCurrentForecasts(forecastDb(db), { now: new Date(now), connectionId, ociConnectionId, openaiConnectionId, cloudflareConnectionId });
}

function cloudflareConnection(db: DatabaseSync, id: string) {
  db.prepare(`INSERT INTO connections(id,provider_id,label,status,created_at,due_at)
    VALUES (?,'cloudflare',?,'connected','2024-01-01T00:00:00.000Z',0)`).run(id,id);
}

const cloudflareSubscriptionScope='d'.repeat(64);

function cloudflareDay(db: DatabaseSync, id: string, day: number, charges: Array<[string,string|null,string?,boolean?]>,
  {account = 'payer',at = `2024-02-${String(day + 1).padStart(2,'0')}T07:00:00.000Z`}: {account?:string;at?:string} = {}) {
  const receipt = charges.map(([currency,amount,anchor = '2024-02-01T00:00:00.000Z',adjustment]) =>
    [currency,'cloudflare.daily_billed_usage_cost',amount,anchor,adjustment ?? null]);
  const date = `2024-02-${String(day).padStart(2,'0')}`;
  db.prepare(`INSERT OR REPLACE INTO cloudflare_daily_billing_receipts
    (connection_id,charge_date,billing_account_key,observed_at,charges,subscription_scope) VALUES (?,?,?,?,?,?)`)
    .run(id,date,account,at,JSON.stringify(receipt),cloudflareSubscriptionScope);
  return {date,account,observedAt:at,charges:JSON.stringify(receipt),subscriptionScope:cloudflareSubscriptionScope};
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
  assert.equal(report.rows[1]?.backtest,null);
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

test('a same-payer peer correction after the outcome closes cannot create an earlier Cloudflare prediction', async () => {
  using db = database();
  for (const id of ['cf','peer']) cloudflareConnection(db,id);
  for (const day of [1,2,3]) cloudflareDay(db,'cf',day,[['USD','3',undefined,false]]);
  cloudflareDay(db,'peer',2,[['USD','15',undefined,false]],{at:'2024-02-03T09:00:00.000Z'});
  assert.equal((await load(db,'2024-02-04T23:59:59.999Z','cf')).rows[0]?.forecast,null);
  cloudflareDay(db,'cf',4,[['USD','9',undefined,false]]);
  cloudflareDay(db,'peer',2,[['USD','3',undefined,false]],{at:'2024-02-05T08:00:00.000Z'});
  const restored = (await load(db,'2024-02-05T08:01:00.000Z','cf')).rows[0]!;
  assert.equal(restored.forecast?.amount,'130.5');
  assert.equal(restored.backtest,null);
});

test('Cloudflare capture rechecks peer partitions at commit and scores the issued currency against a signed correction', async () => {
  using db = database();
  for (const id of ['cf','peer']) cloudflareConnection(db,id);
  const account = 'a'.repeat(64);
  const charges:Array<[string,string,string?,boolean?]> = [['USD','3',undefined,false],['EUR','4',undefined,false]];
  for (const day of [1,2]) cloudflareDay(db,'cf',day,charges,{account});
  const receipt = cloudflareDay(db,'cf',3,charges,{account});
  const issuedAt = '2024-02-04T07:30:00.000Z';
  const job = {connectionId:'cf',generation:0};
  const adapter = forecastDb(db,()=>cloudflareDay(db,'peer',1,[
    ['USD','33',undefined,false],['EUR','4',undefined,false]
  ],{account,at:'2024-02-04T07:29:00.000Z'}));
  await captureCloudflareForecast(adapter,job,receipt,()=>issuedAt);
  cloudflareDay(db,'cf',4,[['USD','10',undefined,false],['EUR','-0.25',undefined,true]],{account});
  const report = await load(db,'2024-02-05T08:00:00.000Z','cf');
  assert.equal(report.rows.find(row=>row.currency==='USD')?.backtest,null);
  const eur = report.rows.find(row=>row.currency==='EUR')!;
  assert.equal(eur.forecast,null);
  assert.deepEqual(eur.backtest,{scoredDays:1,meanAbsoluteError:{currency:'EUR',amount:'4.25'}});
  // Revising the training charges after issuance keeps the issued EUR 4 daily prediction.
  cloudflareDay(db,'cf',1,[['USD','33',undefined,false],['EUR','22',undefined,false]],
    {account,at:'2024-02-05T09:00:00.000Z'});
  const revised = await load(db,'2024-02-05T09:00:00.000Z','cf');
  assert.deepEqual(revised.rows.find(row=>row.currency==='EUR')?.backtest,eur.backtest);
  for (const day of [1,2,3]) cloudflareDay(db,'cf',day,[],{account,at:'2024-02-05T10:00:00.000Z'});
  const withdrawnTraining = await load(db,'2024-02-05T10:00:00.000Z','cf');
  assert.deepEqual(withdrawnTraining.rows.find(row=>row.currency==='EUR')?.backtest,eur.backtest);
});

test('a revised Cloudflare billing anchor blocks the month projection but only withdraws a daily score for its own date', async () => {
  using db = database();
  cloudflareConnection(db,'cf');
  const account = 'a'.repeat(64);
  const charges:Array<[string,string,string?,boolean?]> = [['USD','3',undefined,false]];
  for (const day of [1,2]) cloudflareDay(db,'cf',day,charges,{account});
  const receipt = cloudflareDay(db,'cf',3,charges,{account});
  await captureCloudflareForecast(forecastDb(db),{connectionId:'cf',generation:0},receipt,()=>receipt.observedAt);
  cloudflareDay(db,'cf',4,[['USD','9',undefined,false]],{account});
  const original = (await load(db,'2024-02-05T08:00:00.000Z','cf')).rows[0]!;
  assert.equal(original.forecast?.amount,'130.5');
  assert.deepEqual(original.backtest,{scoredDays:1,meanAbsoluteError:{currency:'USD',amount:'6'}});

  const otherAnchor = '2024-01-15T00:00:00.000Z';
  cloudflareDay(db,'cf',2,[['USD','3',otherAnchor,false]],{account,at:'2024-02-05T09:00:00.000Z'});
  const revised = await load(db,'2024-02-05T09:01:00.000Z','cf');
  assert.deepEqual(revised.cloudflareCoverage.misalignedCurrencies,['USD']);
  assert.deepEqual(revised.cloudflareCoverage.unavailableCurrencies,['USD']);
  assert.deepEqual(revised.rows[0]?.backtest,original.backtest);
  assert.equal(revised.rows[0]?.forecast,null);

  cloudflareDay(db,'cf',4,[['USD','9',otherAnchor,false]],{account,at:'2024-02-05T10:00:00.000Z'});
  const invalidOutcome = await load(db,'2024-02-05T10:01:00.000Z','cf');
  assert.equal(invalidOutcome.rows.length,0);
});

test('seven days remaining in a leap February scores the saved native Cloudflare forecasts on March 1', async () => {
  using db = database();
  cloudflareConnection(db,'cf');
  const account = 'a'.repeat(64);
  const charges:Array<[string,string,string?,boolean?]> = [['USD','3',undefined,false],['EUR','4',undefined,false]];
  for (let day=1;day<=21;day++) cloudflareDay(db,'cf',day,charges,{account});
  const receipt = cloudflareDay(db,'cf',22,charges,{account});
  const issuedAt = '2024-02-23T07:45:00.000Z';
  await captureCloudflareForecast(forecastDb(db),{connectionId:'cf',generation:0},receipt,()=>issuedAt);
  for (let day=23;day<=28;day++) cloudflareDay(db,'cf',day,charges,{account});
  const now = '2024-03-01T07:00:00.000Z';
  cloudflareDay(db,'cf',29,[['USD','-1',undefined,true],['EUR','1',undefined,false]],{account,at:now});
  const report = await load(db,now,'cf');
  assert.equal(report.cloudflareCoverage.state,'waiting_for_period');
  const scores = report.cloudflareCoverage.lastMonthBacktests!;
  assert.deepEqual(scores.map(s=>[s.forecast.currency,s.forecastDate,s.issuedAt,s.remainingDays,
    s.forecast.amount,s.actual.amount,s.absoluteError.amount]),[
    ['EUR','2024-02-23',issuedAt,7,'116','113','3'],
    ['USD','2024-02-23',issuedAt,7,'87','83','4']
  ]);
  const previousReadFailure = forecastDb(db,undefined,params=>{
    if (params[1]==='2024-02-01') throw new Error('previous receipts unavailable');
  });
  const current = await loadCloudflareCostForecast(previousReadFailure,new Date(now),'2024-03-01','2024-04-01','cf');
  assert.equal(current.coverage.state,'waiting_for_period');
  assert.equal(current.coverage.lastMonthBacktests,undefined);
  cloudflareDay(db,'cf',29,[['EUR','1',undefined,false]],{account,at:now});
  assert.deepEqual((await load(db,now,'cf')).cloudflareCoverage.lastMonthBacktests?.map(s=>s.actual.currency),['EUR']);
  db.prepare(`INSERT INTO cloudflare_daily_billing_receipts
    (connection_id,charge_date,billing_account_key,observed_at,charges)
    VALUES ('cf','2024-03-01',?,'2024-03-02T07:00:00.000Z','[]')`).run('b'.repeat(64));
  assert.equal((await load(db,'2024-03-02T08:00:00.000Z','cf')).cloudflareCoverage.lastMonthBacktests,undefined);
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
    (connection_id,charge_date,billing_account_key,observed_at,charges,subscription_scope) VALUES ('cf','2024-02-04','payer',?,?,?)`)
    .run(at,JSON.stringify([
      ['USD','cloudflare.daily_workers_billed_usage_cost',null,'2024-02-01T00:00:00.000Z',false,'15'],
      ['USD','cloudflare.daily_r2_billed_usage_cost',null,'2024-02-03T00:00:00.000Z',false,'500']
    ]),cloudflareSubscriptionScope);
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

test('monthly forecast exposes a native scenario and waits for issued Anthropic predictions', async () => {
  using db = database();
  for (const day of [5,3,1,4,2]) snapshot(db, 'a', 'anthropic.daily_cost', day, String(day));
  const report = await load(db, '2024-02-06T17:00:00.000Z', 'a');
  assert.equal(report.rows[0]?.observedDays, 5);
  assert.deepEqual(report.rows[0]?.forecast, {amount:'87',currency:'USD'});
  assert.deepEqual(report.rows[0]?.scenarioRange, {low:{amount:'39',currency:'USD'},high:{amount:'135',currency:'USD'}});
  assert.equal(report.rows[0]?.backtest,null,'a forecast read cannot create a historical prediction');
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

test('OCI late complete reports cannot create a historical daily forecast', async ()=>{
  using db = database();
  ociConnection(db);
  for (const [day,amount] of [[1,'1'],[2,'2'],[3,'3'],[4,'8']] as const) ociDay(db,day,'USD',amount);
  const report=await load(db,'2024-02-07T01:00:00.000Z');
  assert.deepEqual(report.rows[0]?.forecast,{amount:'101.5',currency:'USD'});
  assert.equal(report.rows[0]?.backtest,null);
});

test('mature forecast scoring waits for the issued target and rejects a changed OpenAI generation',async()=>{
  using db=database();
  ociConnection(db);
  openaiConnection(db);
  const payer='e'.repeat(64);
  const key=(metric:string,date:string)=>JSON.stringify([metric,'account','USD',date+'T00:00:00.000Z',
    new Date(Date.parse(date)+86_400_000).toISOString()]);
  const save=db.prepare(`INSERT INTO utc_forecast_samples(connection_id,forecast_date,currency,source,billing_account_key,
    captured_at,observed_days,daily_amount,month_end_amount,training_observed_at)
    VALUES (?,?,'USD',?,?,?,3,'1.25','36.25',?)`);
  save.run('oci-one','2024-02-06','oci_cost_analysis',payer,'2024-02-06T12:00:00.000Z',null);
  save.run('openai-one','2024-02-05','openai_organization_cost',await openAIForecastScopeKey('openai-one',0),
    '2024-02-05T12:00:00.000Z','2024-02-05T11:00:00.000Z');
  ociDay(db,6,'USD','-1.25',{account:payer,key:key('oci.daily_cost','2024-02-06')});
  openaiDay(db,5,'0',{key:key('openai.daily_cost','2024-02-05')});
  const score=async (provider:string,now:string)=>(await load(db,now)).rows.find(row=>row.providerId===provider)?.backtest ?? null;
  assert.equal(await score('openai','2024-02-06T23:59:59.999Z'),null);
  assert.equal(await score('oci','2024-02-08T23:59:59.999Z'),null);
  assert.deepEqual(await score('openai','2024-02-07T00:00:00.000Z'),{scoredDays:1,meanAbsoluteError:{amount:'1.25',currency:'USD'}});
  assert.deepEqual(await score('oci','2024-02-09T00:00:00.000Z'),{scoredDays:1,meanAbsoluteError:{amount:'2.5',currency:'USD'}});
  db.exec("UPDATE connections SET generation=generation+1 WHERE provider_id='openai'");
  assert.equal(await score('openai','2024-02-09T00:00:00.000Z'),null);
  assert.deepEqual(await score('oci','2024-02-09T00:00:00.000Z'),{scoredDays:1,meanAbsoluteError:{amount:'2.5',currency:'USD'}});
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
  assert.equal(ready?.backtest,null,'post-outcome receipts cannot create an earlier prediction');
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


function canonicalCostKey(metric: string, day: number, currency = 'USD') {
  const midnight = (date: number) => `2024-02-${String(date).padStart(2,'0')}T00:00:00.000Z`;
  return JSON.stringify([metric,'account',currency,midnight(day),midnight(day+1)]);
}

test('scoped OCI retains one tenancy, native currencies and the 48 hour maturity boundary',async()=>{
  using db=database();
  ociConnection(db);
  ociConnection(db,'oci-two');
  const metric='oci.daily_cost',account='a'.repeat(64);
  for (const day of [1,2,3]) {
    for (const [currency,amount] of [['USD','2.25'],['EUR','0']] as const) {
      ociDay(db,day,currency,amount,{account,key:canonicalCostKey(metric,day,currency)});
    }
    ociDay(db,day,'USD','999',{id:'oci-two',account:'b'.repeat(64),key:canonicalCostKey(metric,day)});
  }
  const loadScoped = (now:string)=>loadScopedUsageForecast(forecastDb(db),{
    providerId:'oci',connectionId:'oci-one',now:new Date(now)
  });
  const before=await loadScoped('2024-02-05T23:59:59.999Z');
  assert.equal(before.rows[1]?.reason,'insufficient_days');
  const ready=await loadScoped('2024-02-06T00:00:00.000Z');
  assert.equal(ready.coverage.connection?.id,'oci-one');
  assert.deepEqual(ready.rows.map(row=>[row.currency,row.observedSubtotal?.amount,row.estimatedRemainder?.amount,row.forecast?.amount]),
    [['EUR','0','0','0'],['USD','6.75','58.5','65.25']]);
  ociDay(db,3,'USD','8',{account:'c'.repeat(64),receiptDay:6,hour:'01'});
  const changed=await loadScoped('2024-02-06T02:00:00.000Z');
  assert.equal(changed.coverage.state,'ambiguous_scope');
  assert.deepEqual(changed.rows,[]);
});

test('scoped Anthropic uses a single bounded connection and preserves exact observed precision',async()=>{
  using db=database();
  const metric='anthropic.daily_cost';
  for (const [day,amount] of [[1,'0'],[2,'0.00000000000000000001'],[3,'0']] as const) {
    snapshot(db,'a',metric,day,amount,undefined,undefined,undefined,{key:canonicalCostKey(metric,day)});
    snapshot(db,'b',metric,day,'900',undefined,undefined,undefined,{key:canonicalCostKey(metric,day)});
  }
  const readParams: (readonly unknown[])[]=[];
  const read=forecastDb(db,undefined,params=>readParams.push(params));
  const {reportingPeriod,rows:[row]}=await loadScopedUsageForecast(read,{
    providerId:'anthropic',connectionId:'a',now:new Date('2024-02-05T17:00:00.000Z')
  });
  assert.deepEqual(reportingPeriod,{timeZone:'UTC',periodStart:'2024-02-01',periodEnd:'2024-03-01'});
  assert.equal(readParams.length,2);
  assert.ok(readParams.every(params=>params.includes('a')));
  assert.equal(row?.connectionId,'a');
  assert.equal(row.modelObservedThrough,'2024-02-04');
  assert.equal(row.observedDays,3);
  assert.deepEqual(row.observedSubtotal,{amount:'0.00000000000000000001',currency:'USD'});
  assert.deepEqual(row.estimatedRemainder,{amount:'0.00000000000000000009',currency:'USD'});
  assert.deepEqual(row.forecast,{amount:'0.0000000000000000001',currency:'USD'});
  assert.deepEqual(row.scenarioRange,{low:{amount:'0.00000000000000000001',currency:'USD'},
    high:{amount:'0.00000000000000000027',currency:'USD'}});
});

test('scoped Anthropic keeps the latest incompatible revision in its expected training window',async()=>{
  using db=database();
  const metric='anthropic.daily_cost';
  for (const day of [1,2,3,4]) {
    snapshot(db,'a',metric,day,'2',undefined,undefined,undefined,{key:canonicalCostKey(metric,day)});
  }
  snapshot(db,'a',metric,4,'15',5,'partial','14');
  const {rows:[row]}=await loadScopedUsageForecast(forecastDb(db),{
    providerId:'anthropic',connectionId:'a',now:new Date('2024-02-05T17:00:00.000Z')
  });
  assert.equal(row?.observedThrough,'2024-02-04');
  assert.equal(row.modelObservedThrough,'2024-02-05');
  assert.equal(row.reason,'incomplete_history');
  assert.equal(row.estimatedRemainder,null);
});

test('scoped OpenAI distinguishes a mature zero, a recent replacement, and a signed adjustment',async()=>{
  using db=database();
  openaiConnection(db);
  const metric='openai.daily_cost';
  for (const day of [1,2,3]) openaiDay(db,day,'0',{key:canonicalCostKey(metric,day)});
  const read=(now:string)=>loadScopedUsageForecast(forecastDb(db),{
    providerId:'openai',connectionId:'openai-one',now:new Date(now)
  });
  assert.equal((await read('2024-02-04T23:59:59.999Z')).rows[0]?.reason,'insufficient_days');
  const mature=await read('2024-02-05T00:00:00.000Z');
  const [zero]=mature.rows;
  assert.deepEqual(zero?.observedSubtotal,{amount:'0',currency:'USD'});
  assert.deepEqual(zero?.estimatedRemainder,{amount:'0',currency:'USD'});
  assert.deepEqual(zero?.forecast,{amount:'0',currency:'USD'});
  db.prepare('DELETE FROM cost_records WHERE source_record_key=?').run(canonicalCostKey(metric,2));
  openaiDay(db,2,'-0.005',{key:canonicalCostKey(metric,2),receiptDay:5,hour:'01'});
  const [adjusted]=(await read('2024-02-05T01:00:00.000Z')).rows;
  assert.equal(adjusted?.reason,'adjustments_present');
  assert.deepEqual(adjusted?.observedSubtotal,{amount:'-0.005',currency:'USD'});
  assert.equal(adjusted?.forecast,null);
  assert.equal(adjusted?.scenarioRange,null);
  assert.equal(adjusted?.estimatedRemainder,null);
  openaiDay(db,3,'10',{receiptDay:5,hour:'02',completeness:'partial'});
  const [replaced]=(await read('2024-02-05T02:00:00.000Z')).rows;
  assert.equal(replaced?.modelObservedThrough,'2024-02-04');
  assert.equal(replaced?.observedDays,2);
  assert.equal(replaced?.forecast,null);
});
