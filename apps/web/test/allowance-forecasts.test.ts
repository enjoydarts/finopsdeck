import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { test } from 'node:test';
import type { ProviderObservation } from '../../../packages/plugin-sdk/src/types.ts';
import { createToken, encryptCredentials } from '../../../packages/core/src/security.ts';
import { mapProviderQuotaWindows } from '../../../packages/providers/src/quota-mapping.ts';
import * as forecasts from '../src/lib/server/allowance-forecasts.ts';
import { runCollection } from '../src/lib/server/collector.ts';
import { quotaWindowWrites } from '../src/lib/server/quota-windows.ts';

const metricId = 'turso.organization_rows_read';
const accountId = 'b79542b8-4957-41a0-9a1a-804c0905ea45';
const connectionId = 'turso';
const scopeId = 'organization/scope';
const windowStart = '2028-02-01T00:00:00.000Z';
const resetAt = '2028-03-01T00:00:00.000Z';
const at = (date: number, time = '00:10') => '2028-02-' + String(date).padStart(2, '0') + 'T' + time + ':00.000Z';

function fixture(legacy = false) {
  const sqlite = new DatabaseSync(':memory:');
  const migrations = new URL('../../../packages/db/migrations/',import.meta.url);
  const names = readdirSync(migrations).filter(name=>name.endsWith('.sql')).sort();
  const files = legacy ? names.filter(name=>name < '0055_') : names;
  for (const name of files) {
    sqlite.exec(readFileSync(new URL(name,migrations),'utf8'));
  }
  sqlite.exec(`INSERT INTO connections(id,provider_id,label,status,created_at,due_at,lease_token) VALUES
    ('turso','turso','Scope','connected','2028-01-01',0,'lease'),
    ('other','turso','Other','connected','2028-01-01',0,'lease'),
    ('resend','resend','Resend team','connected','2028-01-01',0,'lease'),
    ('hostinger','hostinger','Hostinger account','connected','2028-01-01',0,'lease')`);
  function prepare(query:string,args:SQLInputValue[] = []) {
    const stmt = sqlite.prepare(query);
    return {bind:(...values:SQLInputValue[])=>prepare(query,values),all:()=>({results:stmt.all(...args)}),
      first:()=>stmt.get(...args) ?? null,run:()=>({meta:stmt.run(...args)}),
      execute:()=>stmt.columns().length ? {results:stmt.all(...args)} : {meta:stmt.run(...args)}};
  }
  const db = {prepare,batch(statements:ReturnType<typeof prepare>[]) {
    sqlite.exec('BEGIN');
    try {
      const results = statements.map(stmt=>stmt.execute());
      sqlite.exec('COMMIT');
      return results;
    } catch (error) {
      sqlite.exec('ROLLBACK');
      throw error;
    }
  } } as unknown as D1Database;

  function collect(observedAt: string, used: string, options: {
    id?: string; org?: string; plan?: string; limit?: string; lease?: string; generation?: number;
    missingPlan?: boolean; missingUsage?: boolean; bytes?: boolean;
  } = {}) {
    const id = options.id ?? connectionId;
    const job = { connectionId: id, leaseToken: options.lease ?? 'lease', generation: options.generation ?? 0 };
    const common = { source: 'api', quality: 'actual', completeness: 'complete', observedAt } as const;
    const unit = options.bytes ? 'bytes' : 'rows';
    const points: ProviderObservation[] = [];
    if (!options.missingUsage) points.push({ ...common, metricId:options.bytes ? 'turso.organization_bytes_synced' : metricId,
      resourceId: scopeId, value: used, kind: 'period_total', unit, coverage: 'account',
      periodStart: windowStart, periodEnd: resetAt, resetAt, quotaAccountId: options.org ?? accountId });
    if (!options.missingPlan) points.push(
      { ...common, metricId: 'turso.subscription_active_plan', resourceId: scopeId + '/plan/' + (options.plan ?? 'starter') + '/term/monthly',
        value: '1', kind: 'gauge', unit: 'count', coverage: 'resource' },
      { ...common, metricId: 'turso.subscription_overages_enabled', resourceId: scopeId, value: '0', kind: 'gauge', unit: 'count', coverage: 'account' },
      { ...common, metricId: options.bytes ? 'turso.active_plan_bytes_synced_limit' : 'turso.active_plan_rows_read_limit',
        resourceId: scopeId, value: options.limit ?? '100', kind: 'limit', unit, coverage: 'account', quotaLimitKind: 'finite',
        periodStart: windowStart, periodEnd: resetAt, resetAt });
    const quotas = mapProviderQuotaWindows('turso',id,points);
    for (const statement of [...forecasts.allowanceSampleWrites(db, job, quotas, points), ...quotaWindowWrites(db, job, quotas)]) {
      statement.run();
    }
  }
  function collectEmail(provider:'resend'|'hostinger',observedAt:string,used:string,{scopeId = 'account',limit='100',
    bounded=true,generation=0,lease='lease'}:{scopeId?:string;limit?:string;bounded?:boolean;generation?:number;lease?:string} = {}) {
    const job = {connectionId:provider,leaseToken:lease,generation};
    const common = {source:'api',quality:'actual',completeness:'complete',observedAt,unit:'emails',resourceId:scopeId,
      coverage:provider === 'resend' ? 'account' : 'resource',
      ...(bounded ? {periodStart:windowStart,periodEnd:resetAt,resetAt} : {})} as const;
    const points:ProviderObservation[] = provider === 'resend'
      ? [{...common,metricId:'resend.monthly_emails',value:used,kind:'gauge'},
        {...common,metricId:'resend.monthly_limit',value:limit,kind:'limit'}]
      : [{...common,metricId:'hostinger.reach_emails_used',value:used,kind:'gauge'},
        {...common,metricId:'hostinger.reach_emails_limit',value:limit,kind:'limit'}];
    const quotas = mapProviderQuotaWindows(provider,provider,points);
    assert.equal(quotas.length,1);
    for (const statement of [...forecasts.allowanceSampleWrites(db,job,quotas,points),...quotaWindowWrites(db,job,quotas)]) statement.run();
  }
  const upgrade = () => {
    for (const name of names.filter(name=>name >= '0055_')) {
      sqlite.exec(readFileSync(new URL(name,migrations),'utf8'));
    }
  };
  const forecast = (now: string, id = connectionId) => forecasts.loadAllowanceForecasts(db, { now: new Date(now), connectionId: id });
  const close = { [Symbol.dispose]: () => sqlite.close() };
  return { sqlite,db,collect,collectEmail,forecast,upgrade,close };
}

test('forecasts the row allowance from consecutive in-scope daily changes and the latest receipt', async () => {
  const { sqlite, collect, forecast, close } = fixture();
  using _close = close;
  for (const day of [1, 2, 3, 4]) collect(at(day), String(10 * day));
  collect(at(4, '12:10'), '45');
  const [row] = (await forecast(at(4, '12:11'))).rows;
  assert.equal(row?.reason, 'projected');
  assert.equal(row?.projectedLimitAt, at(10));
  assert.equal(row?.observedDays, 3);
  assert.equal(row?.dailyUsage, '10');
  assert.equal(row?.observedAt, at(4, '12:10'));
  assert.equal(row?.resetAt, resetAt);
  assert.deepEqual(row?.scenarioRange, { earliestAt: at(10), latestAt: at(10) });
  assert.equal(row?.backtest?.meanAbsoluteError, '0');
  assert.equal(row?.projectedOverageCost, null);
  assert.equal(sqlite.prepare('SELECT count(*) AS count FROM allowance_forecast_samples').get()?.count, 4);
});

test('separates organization, plan, connection and generation and breaks on a corrected counter', async () => {
  const { sqlite, collect, forecast, close } = fixture();
  using _close = close;
  for (const day of [1, 2, 3, 4]) collect(at(day), String(10 * day));
  collect(at(4, '01:10'), '91', { id: 'other' });
  assert.equal((await forecast(at(4, '01:11'), 'other')).rows[0]?.reason, 'insufficient_history');
  collect(at(4, '02:10'), '70');
  collect(at(4, '03:10'), '65'); // Above the day's first sample, below the last receipt.
  assert.equal((await forecast(at(4, '03:11'))).rows[0]?.observedDays, 0);
  for (const day of [5, 6, 7, 8]) collect(at(day), String(60 + day));
  assert.equal((await forecast(at(8, '00:11'))).rows[0]?.reason, 'below_limit');
  collect(at(8, '01:10'), '70', { plan: 'scaler' });
  collect(at(8, '02:10'), '72', { plan: 'starter' });
  assert.equal((await forecast(at(8, '02:11'))).rows[0]?.observedDays, 0);
  collect(at(9), '75', { org: '79129592-0fed-4cf5-92dd-175266ecea43' });
  assert.equal((await forecast(at(9, '00:11'))).rows[0]?.observedDays, 0);
  sqlite.exec("UPDATE connections SET generation=1 WHERE id='turso'");
  assert.equal((await forecast(at(9, '00:20'))).rows[0]?.reason, 'insufficient_history');
  collect(at(9, '00:21'), '80', { generation: 1, lease: 'expired' });
  assert.equal((await forecast(at(9, '00:22'))).rows[0]?.observedAt, at(9));
});

test('a missed day, stale receipt and reset remain separate from explicit zero usage', async () => {
  const { collect, forecast, close } = fixture();
  using _close = close;
  for (const day of [24, 25, 27]) collect(at(day), '0');
  assert.equal((await forecast(at(27, '00:11'))).rows[0]?.reason, 'insufficient_history');
  for (const day of [28, 29]) collect(at(day), '0');
  assert.equal((await forecast(at(29, '00:11'))).rows[0]?.reason, 'insufficient_history');
  collect(at(29, '01:11'), '100');
  assert.equal((await forecast(at(29, '01:12'))).rows[0]?.reason, 'at_limit');
  assert.equal((await forecast(at(29, '03:12'))).rows[0]?.reason, 'stale');
  assert.deepEqual((await forecast(resetAt)).rows, []);
});

test('four explicit zero snapshots yield no burn, and a crossing exactly at the leap-month reset is excluded', async () => {
  const { collect, forecast, close } = fixture();
  using _close = close;
  for (const day of [25, 26, 27, 28]) collect(at(day, '00:00'), '0');
  assert.equal((await forecast(at(28, '00:01'))).rows[0]?.reason, 'no_usage');
  const other = fixture();
  using _otherClose = other.close;
  for (const day of [26, 27, 28, 29]) other.collect(at(day, '00:00'), String((day - 20) * 10));
  const [row] = (await other.forecast(at(29, '00:01'))).rows;
  assert.equal(row?.reason, 'below_limit');
  assert.equal(row?.projectedLimitAt, null);
});

test('normalizes scenario rates and retrospective error for uneven observation times', async () => {
  const { collect, forecast, close } = fixture();
  using _close = close;
  for (const day of [1, 2, 3]) collect(at(day), String((day - 1) * 10));
  collect(at(4, '12:10'), '50');
  const [row] = (await forecast(at(4, '12:11'))).rows;
  assert.equal(row?.projectedLimitAt, at(8));
  assert.deepEqual(row?.scenarioRange, { earliestAt: at(7), latestAt: at(9, '12:10') });
  assert.deepEqual(row?.backtest, { scoredDays: 1, meanAbsoluteError: '10' });
});

test('keeps exact integer counters and discards daily evidence outside its bounded retention window', async () => {
  const { sqlite, collect, forecast, close } = fixture();
  using _close = close;
  for (let day = 1; day <= 15; day++) {
    collect(at(day), String(10n ** 24n + BigInt(day)), { limit: String(10n ** 24n + 20n) });
  }
  assert.equal((await forecast(at(15,'00:11'))).rows[0]?.projectedLimitAt,at(20));
  assert.deepEqual(sqlite.prepare('SELECT count(*) AS count, min(sample_day) AS first FROM allowance_forecast_samples').get(),
    Object.assign(Object.create(null), { count: 9, first: '2028-02-07' }));
});

test('independent proof of a counter reset or plan change invalidates history during a partial collection', async () => {
  for (const partial of [{ missingPlan: true }, { missingUsage: true, plan: 'scaler' }]) {
    const { collect, forecast, close } = fixture();
    using _close = close;
    for (const day of [1, 2, 3, 4]) collect(at(day), String(10 * day));
    assert.equal((await forecast(at(4,'00:11'))).rows[0]?.reason,'projected');
    collect(at(4,'01:10'),'35',partial);
    assert.equal((await forecast(at(4,'01:11'))).rows[0]?.reason,'insufficient_history');
    collect(at(4,'02:10'),'45');
    assert.equal((await forecast(at(4,'02:11'))).rows[0]?.observedDays,0);
  }
});

test('a newer partial increase cannot conceal a subsequent decrease', async () => {
  const { collect, forecast, close } = fixture();
  using _close = close;
  for (const day of [1, 2, 3, 4]) collect(at(day), String(10 * day));
  collect(at(4,'00:20'),'40',{missingPlan:true});
  assert.equal((await forecast(at(4,'00:21'))).rows[0]?.reason,'projected');
  collect(at(4,'01:10'),'70',{missingPlan:true});
  assert.equal((await forecast(at(4,'01:11'))).rows[0]?.reason,'insufficient_history');
  collect(at(4,'02:10'),'55');
  assert.equal((await forecast(at(4,'02:11'))).rows[0]?.observedDays,0);
});

test('forecasts independent Resend, Reach orders and Turso byte allowances after upgrading old Turso samples',async()=>{
  const {sqlite,collect,collectEmail,forecast,upgrade,close} = fixture(true);
  using _close = close;
  const rows = sqlite.prepare('SELECT * FROM allowance_forecast_samples ORDER BY sample_day');
  for (const day of [1,2,3,4]) collect(at(day),String(10*day));
  const existing = rows.all();
  upgrade();
  assert.deepEqual(rows.all(),existing);
  assert.equal((await forecast(at(4,'00:11'))).rows[0]?.projectedLimitAt,at(10));
  sqlite.prepare(`INSERT INTO collection_resources(connection_id,resource_id,name,seen_at) VALUES ('hostinger','reach-order/81','Store newsletter',?)`).run(at(4));
  for (const day of [1,2,3,4]) {
    collect(at(day),String(1_000_000*day),{bytes:true,limit:'10000000'});
    collectEmail('resend',at(day),String(10*day));
    collectEmail('hostinger',at(day),String(5*day),{scopeId:'reach-order/81'});
    collectEmail('hostinger',at(day),'2',{scopeId:'reach-order/82'});
  }
  const [resend] = (await forecast(at(4,'00:11'),'resend')).rows;
  assert.deepEqual([resend?.providerId,resend?.scopeId,resend?.scopeLabel,resend?.unit,resend?.projectedLimitAt],
    ['resend','account',null,'emails',at(10)]);
  const reach = (await forecast(at(4,'00:11'),'hostinger')).rows;
  assert.deepEqual(reach.map(row=>[row.scopeId,row.scopeLabel,row.metricId,row.reason,row.dailyUsage,row.projectedLimitAt]),[
    ['reach-order/81','Store newsletter','hostinger.reach_emails_used','projected','5',at(20)],
    ['reach-order/82',null,'hostinger.reach_emails_used','no_usage','0',null]
  ]);
  const bytes = (await forecast(at(4,'00:11'))).rows.find(row=>row.unit === 'bytes');
  assert.deepEqual([bytes?.metricId,bytes?.dailyUsage,bytes?.projectedLimitAt],['turso.organization_bytes_synced','1000000',at(10)]);
  assert.deepEqual([...reach,resend,bytes].map(row=>row?.projectedOverageCost),[null,null,null,null]);
});

test('withholds a newer unknown reset, then restarts continuity when a known email allowance reappears',async()=>{
  const {collectEmail,forecast,close} = fixture();
  using _close = close;
  for (const day of [1,2,3,4]) collectEmail('resend',at(day),String(10*day));
  assert.equal((await forecast(at(4,'00:11'),'resend')).rows[0]?.reason,'projected');
  collectEmail('resend',at(4,'01:10'),'45',{bounded:false});
  assert.deepEqual((await forecast(at(4,'01:11'),'resend')).rows,[]);
  collectEmail('resend',at(4,'02:10'),'46');
  assert.equal((await forecast(at(4,'02:11'),'resend')).rows[0]?.observedDays,0);
  collectEmail('resend',at(4,'02:20'),'46',{limit:'0'});
  const [zero] = (await forecast(at(4,'02:21'),'resend')).rows;
  assert.deepEqual([zero?.limit,zero?.reason,zero?.projectedLimitAt],['0','at_limit',null]);
  assert.deepEqual((await forecast(resetAt,'resend')).rows,[]);
});

test('scoped calendar allowances filter candidates before the cap and do not revive an older reset', async () => {
  const {db,collect,collectEmail,close} = fixture();
  using _close = close;
  collect(at(4),'10');
  collect(at(4),'20',{bytes:true});
  collect(at(4),'30',{id:'other'});
  collectEmail('resend',at(4),'40');
  const bytes = await forecasts.loadAllowanceForecasts(db,{
    now:new Date(at(4,'00:15')),preview:{connectionIds:['other','resend','turso'],limit:1},
    sectionMetrics:{ids:['turso.organization_bytes_synced'],other:false},observedFrom:at(4),observedTo:at(4,'00:11')
  });
  assert.deepEqual(bytes.rows.map(row=>[row.connectionId,row.metricId,row.used]),[['turso','turso.organization_bytes_synced','20']]);
  assert.equal(bytes.truncated,false);

  const email = {connectionId:'resend',sectionMetrics:{ids:[],other:true},observedTo:at(4,'00:30')};
  assert.deepEqual((await forecasts.loadAllowanceForecasts(db,{...email,now:new Date(at(4,'00:20'))})).rows.map(row=>row.used),['40']);
  collectEmail('resend',at(4,'01:10'),'45',{bounded:false});
  assert.deepEqual((await forecasts.loadAllowanceForecasts(db,{...email,now:new Date(at(4,'01:11'))})).rows,[]);
});

test('a same-day quota update without corresponding sample cannot reuse the previous cap or lower counter',async()=>{
  const {sqlite,collect,collectEmail,forecast,close} = fixture();
  using _close = close;
  for (const day of [1,2,3,4]) {
    collect(at(day),String(10*day));
    collectEmail('resend',at(day),String(10*day));
  }
  sqlite.prepare(`UPDATE quota_windows SET observed_at=?,quota_limit='120' WHERE connection_id IN ('resend','turso')`).run(at(4,'01:10'));
  for (const id of ['resend','turso']) {
    assert.equal((await forecast(at(4,'01:11'),id)).rows[0]?.reason,'insufficient_history');
  }
  sqlite.prepare(`UPDATE quota_windows SET observed_at=?,quota_limit='100',used='20' WHERE connection_id IN ('resend','turso')`)
    .run(at(4,'02:10'));
  for (const id of ['resend','turso']) {
    assert.equal((await forecast(at(4,'02:11'),id)).rows[0]?.reason,'insufficient_history');
  }
});

test('Resend Queue collection preserves the previous allowance before retiring refreshed rows',async t=>{
  const {sqlite,db,forecast,close} = fixture();
  using _close = close;
  const secret = createToken();
  sqlite.prepare('INSERT INTO credentials(connection_id,encrypted) VALUES (?,?)')
    .run('resend',await encryptCredentials(secret,'resend',{apiKey:'re_fixture'}));
  let observedAt = at(1);
  let used = 0;
  t.mock.method(Date,'now',()=>Date.parse(observedAt));
  const calls:string[] = [];
  t.mock.method(globalThis,'fetch',async (input:RequestInfo|URL,request?:RequestInit)=>{
    const url = new URL(String(input));
    assert.equal(url.origin,'https://api.resend.com');
    assert.equal(request?.method,'GET');
    calls.push(url.pathname);
    return url.pathname === '/usage'
      ? Response.json({object:'usage',emails:{daily:{used:0,sent:0,received:0,limit:100},
        monthly:{used,sent:used-1,received:1,limit:100,resets_at:resetAt}}})
      : new Response(null,{status:403});
  });
  for (const day of [1,2,3,4]) {
    observedAt = at(day);
    used = 10*day;
    const leaseToken = `sample-lease-${day}`;
    sqlite.prepare('UPDATE connections SET lease_token=?,lease_until=?,processing_until=NULL WHERE id=\'resend\'')
      .run(leaseToken,Date.now()+60_000);
    await runCollection({DB:db,DATA_ENCRYPTION_KEY_V1:secret} as Env,
      {connectionId:'resend',generation:0,leaseToken,observedAt},()=>observedAt);
  }
  const [row] = (await forecast(at(4,'00:11'),'resend')).rows;
  assert.deepEqual([row?.used,row?.observedDays,row?.reason,row?.projectedLimitAt],['40',3,'projected',at(10)]);
  assert.equal(calls.length,12);
  assert.equal(calls.filter(path=>path==='/usage').length,4);
});

test('Hostinger Queue detail snapshots retain one independent history per collected Reach order',async t=>{
  const {sqlite,db,forecast,close} = fixture();
  using _close = close;
  const secret = createToken();
  sqlite.prepare('INSERT INTO credentials(connection_id,encrypted) VALUES (?,?)')
    .run('hostinger',await encryptCredentials(secret,'hostinger',{apiKey:'fixture'}));
  const insertOrder = sqlite.prepare('INSERT INTO collection_resources(connection_id,resource_id,name,seen_at) VALUES (?,?,?,?)');
  const profiles = ['550e8400-e29b-41d4-a716-446655440000','550e8400-e29b-41d4-a716-446655440001'];
  insertOrder.run('hostinger','reach-order/81','Newsletter',at(1));
  insertOrder.run('hostinger','reach-order/82','Campaigns',at(1));
  let observedAt = at(1);
  let day = 1;
  t.mock.method(Date,'now',()=>Date.parse(observedAt));
  const calls:string[] = [];
  t.mock.method(globalThis,'fetch',async (input:RequestInfo|URL,request?:RequestInit)=>{
    const url = new URL(String(input));
    assert.equal(url.origin,'https://developers.hostinger.com');
    assert.equal(request?.method,'GET');
    calls.push(url.pathname);
    if (url.pathname === '/api/reach/v1/profiles') {
      return Response.json(profiles.map((uuid,i)=>({resource_id:i+81,profiles:[{uuid}]})));
    }
    const index = profiles.findIndex(uuid=>url.pathname === `/api/reach/v1/profiles/${uuid}/limits`);
    assert.notEqual(index,-1);
    const used = day*(index+1)*5;
    const metric = day === 5 && index === 0 ? 'recipients' : 'emails';
    return Response.json({[metric]:{used,limit:100,remaining:100-used},period_start:windowStart,period_end:'2028-02-29T23:59:59Z'});
  });
  const collectOrderBatch = async (date:number) => {
    day = date;
    observedAt = at(day);
    const leaseToken = `reach-lease-${day}`;
    sqlite.prepare(`UPDATE connections SET lease_token=?,lease_until=?,processing_until=NULL,
      collection_cursor='vps/',collection_started_at=? WHERE id='hostinger'`)
      .run(leaseToken,Date.now()+60_000,observedAt);
    await runCollection({DB:db,DATA_ENCRYPTION_KEY_V1:secret} as Env,
      {connectionId:'hostinger',generation:0,leaseToken,observedAt},()=>observedAt);
  };
  for (const date of [1,2,3,4]) await collectOrderBatch(date);
  const {rows} = await forecast(at(4,'00:11'),'hostinger');
  assert.deepEqual(rows.map(row=>[row.scopeId,row.scopeLabel,row.dailyUsage,row.projectedLimitAt]),[
    ['reach-order/81','Newsletter','5',at(20)],['reach-order/82','Campaigns','10',at(10)]
  ]);
  await collectOrderBatch(5);
  assert.deepEqual((await forecast(at(5,'00:11'),'hostinger')).rows.map(row=>row.scopeId),['reach-order/82']);
  await collectOrderBatch(6);
  assert.deepEqual((await forecast(at(6,'00:11'),'hostinger')).rows.map(row=>[row.scopeId,row.reason,row.observedDays]),[
    ['reach-order/81','insufficient_history',0],['reach-order/82','projected',5]
  ]);
  assert.equal(calls.length,18);
});
