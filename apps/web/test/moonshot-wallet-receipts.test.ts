import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { test } from 'node:test';
import { createToken, encryptCredentials } from '../../../packages/core/src/security.ts';
import type { CollectionPage, ProviderObservation } from '../../../packages/plugin-sdk/src/index.ts';
import { accountKey, mapCostRecords } from '../../../packages/providers/src/cost-mapping.ts';
import { syncProviderPage } from '../../../packages/providers/src/index.ts';
import { runCollection, type CollectionJob } from '../src/lib/server/collector.ts';
import { moonshotBillingWrites } from '../src/lib/server/moonshot-wallet-receipts.ts';

const day = '2026-12-02';
const requestedAt = '2026-12-03T22:59:59.999Z';
const observedAt = '2026-12-03T23:00:00.001Z';
const correction = '2026-12-04T00:00:00.000Z';
const lease = {connectionId:'wallet',generation:1,leaseToken:'claimed',observedAt:requestedAt};
const history = {...lease,historyDate:day};
const zero = {date:day,total_fee:0,recharge_fee:0,voucher_fee:0,model_details:[]};
const positive = {...zero,total_fee:123456,recharge_fee:123456};
const empty = {data:[],has_more:false,next:null};

function transport(region: 'china' | 'global', bill: unknown[], overrides?: Record<string,unknown>) {
  const calls: string[] = [];
  const replies: Record<string,unknown> = {organizations:{id:'readable-account-id'},account:{
    available_balance:0,total_consume:0,total_recharge_amount:15,total_voucher_amount:5},
    daily_bills:{...empty,data:bill},product_bills:empty,completions:empty,
    projects:{data:[]},rate_limits:{max_concurrency:1,max_requests_per_minute:10,max_token_per_minute:100,max_token_per_day:1000},
    ...overrides};
  const fetcher: typeof fetch = async input => {
    const url = new URL(String(input));
    assert.equal(url.origin,region === 'china' ? 'https://api.moonshot.cn' : 'https://api.moonshot.ai');
    const endpoint = url.pathname.split('/').at(-1)!;
    calls.push(endpoint);
    const reply = replies[endpoint];
    assert.notEqual(reply,undefined);
    return reply instanceof Response ? reply : Response.json(reply);
  };
  return {calls,fetcher};
}

async function read(region: 'china' | 'global', bill: unknown[], at = observedAt,
  options: {history?:boolean;overrides?:Record<string,unknown>} = {}) {
  const {calls,fetcher} = transport(region,bill,options.overrides);
  const page = await syncProviderPage('moonshot',{apiKey:'sk-admin-test',region},
    {...(options.history ? {kind:'history',date:day} as const : {kind:'snapshot'} as const),observedAt:requestedAt,receivedAt:()=>at},fetcher);
  assert.equal(calls.length,options.history ? 4 : 7);
  return page;
}

function fixture() {
  const sql = new DatabaseSync(':memory:');
  const migrations = new URL('../../../packages/db/migrations/',import.meta.url);
  for (const file of readdirSync(migrations).filter(file=>file.endsWith('.sql')).sort()) {
    sql.exec(readFileSync(new URL(file,migrations),'utf8'));
  }
  sql.exec(`INSERT INTO connections (id,provider_id,label,status,created_at,due_at,generation,lease_token)
    VALUES ('wallet','moonshot','Kimi','connected','2026-01-01',0,1,'claimed');
    INSERT INTO connection_backfills (connection_id,next_date,end_date,status)
    VALUES ('wallet','2026-12-02','2026-12-03','pending')`);
  function prepare(query:string,args:SQLInputValue[] = []) {
    const stmt = sql.prepare(query);
    const all = () => ({results:stmt.all(...args)});
    const run = () => ({meta:stmt.run(...args)});
    return {bind:(...values:SQLInputValue[])=>prepare(query,values),first:()=>stmt.get(...args) ?? null,
      all,run,execute:()=>stmt.columns().length ? all() : run()};
  }
  const db = {prepare,batch:(statements:ReturnType<typeof prepare>[])=>statements.map(stmt=>stmt.execute())} as unknown as D1Database;
  async function write(page:CollectionPage,stamp = observedAt,job:CollectionJob = lease,intake = requestedAt) {
    const records = await mapCostRecords('moonshot',job.connectionId,page.observations);
    for (const statement of await moonshotBillingWrites(db,job,page,records,stamp,intake)) await statement.run();
  }
  const wallet = () => sql.prepare('SELECT * FROM moonshot_wallet_receipts').get();
  const cost = () => sql.prepare('SELECT * FROM cost_records').get();
  return {sql,db,wallet,cost,write,[Symbol.dispose]:()=>sql.close()};
}

test('Kimi zero balance and zero charge retain their region, verified account, receipt and original day across release time',async t=>{
  for (const region of ['china','global'] as const) {
    using f = fixture();
    const key = createToken();
    f.sql.prepare('INSERT INTO credentials VALUES (?,?)').run('wallet',
      await encryptCredentials(key,'wallet',{apiKey:'sk-admin-test',region}));
    f.sql.prepare('UPDATE connections SET lease_until=?').run(Date.now()+60_000);
    const vendor = transport(region,[zero]);
    const mock = t.mock.method(globalThis,'fetch',vendor.fetcher);
    const env = {DB:f.db,DATA_ENCRYPTION_KEY_V1:key} as Env;
    const intake = [requestedAt];
    await runCollection(env,lease,()=>intake.shift() ?? observedAt);
    assert.equal(vendor.calls.length,7);
    mock.mock.restore();
    const hash = await accountKey('moonshot',region+'/readable-account-id');
    const currency = region === 'china' ? 'CNY' : 'USD';
    assert.deepEqual({...f.wallet()},{connection_id:'wallet',generation:1,billing_account_key:hash,currency,
      observed_at:observedAt,latest_bill_day:day});
    const cost = f.cost()!;
    assert.equal(cost.source_record_key,JSON.stringify(['moonshot.daily_billed_fee',hash,day]));
    assert.equal(cost.mapping_version,'moonshot/1');
    assert.equal(cost.reported_cost,'0');
    assert.equal(cost.billed_cost,null);
    assert.equal(cost.billing_currency,currency);
    assert.equal(cost.observed_at,observedAt);
    assert.equal(cost.reported_date,day);
    assert.ok(!JSON.stringify([f.wallet(),cost]).includes('readable-account-id'));
    f.sql.prepare("UPDATE connections SET lease_token='claimed',lease_until=?,processing_until=NULL").run(Date.now()+60_000);
    const emptyHistory = transport(region,[]);
    const historicalMock = t.mock.method(globalThis,'fetch',emptyHistory.fetcher);
    await runCollection(env,history,()=>correction);
    historicalMock.mock.restore();
    assert.equal(emptyHistory.calls.length,4);
    assert.equal(f.cost()?.mapping_version,'moonshot/empty_daily_bill');
    assert.equal(f.cost()?.observed_at,correction);
    assert.equal(f.wallet()?.observed_at,observedAt);
  }
});

test('Kimi malformed, denied and out-of-position history preserves charges, while an explicit empty day supersedes earlier fees',async()=>{
  using f = fixture();
  await f.write(await read('china',[positive]));
  for (const daily of [{data:[],has_more:false,next:'dangling'},new Response(null,{status:403}),{...empty,data:[{...positive,total_fee:null}]}]) {
    const page = await read('china',[],correction,{history:true,overrides:{daily_bills:daily}});
    await f.write(page,correction,history);
    assert.equal(f.cost()?.reported_cost,'1.23456');
  }
  const emptyPage = await read('china',[],correction,{history:true});
  const denied = await read('china',[],correction,{history:true,overrides:{organizations:new Response(null,{status:403})}});
  await f.write(denied,correction,history);
  for (const bad of [{...history,generation:0},{...history,leaseToken:'stale'},{...history,historyDate:'2026-11-30'}]) {
    await f.write(emptyPage,correction,bad);
  }
  f.sql.exec("UPDATE connection_backfills SET next_date='2026-12-03'");
  await f.write(emptyPage,correction,history);
  assert.equal(f.cost()?.reported_cost,'1.23456');
  f.sql.exec("UPDATE connection_backfills SET next_date='2026-12-02'");
  await f.write(emptyPage,correction,history);
  const row = f.cost()!;
  assert.equal(row.mapping_version,'moonshot/empty_daily_bill');
  for (const axis of ['reported_cost','billed_cost','estimated_cost','manual_cost','effective_cost','list_cost','contracted_cost']) {
    assert.equal(row[axis],null);
  }
  assert.equal(row.completeness,'unknown');
  assert.equal(row.reported_date,day);
  assert.equal(row.charge_period_start,'2026-12-01T16:00:00.000Z');
  assert.equal(row.charge_period_end,'2026-12-02T16:00:00.000Z');
  assert.equal(row.source_ref,'https://platform.kimi.com/docs/admin-api/billing-daily-bills');
  assert.equal(f.wallet()?.observed_at,observedAt);
  for (const at of [observedAt,correction]) await f.write(await read('china',[zero],at,{history:true}),at,history);
  assert.equal(f.cost()?.mapping_version,'moonshot/empty_daily_bill');
  const newer = '2026-12-04T01:00:00.000Z';
  await f.write(await read('china',[zero],newer,{history:true}),newer,history);
  assert.equal(f.cost()?.reported_cost,'0');
  assert.equal(f.cost()?.mapping_version,'moonshot/1');
});

test('Kimi binds wallet evidence to one actual, unbounded admin reading with matching sources, period, generation and receipt',async()=>{
  using f = fixture();
  const page = await read('global',[zero]);
  const change = (patch:Partial<ProviderObservation>) => ({...page,observations:page.observations.map(point =>
    point.metricId === 'moonshot.admin_available_balance' ? {...point,...patch} : point)});
  for (const patch of [{source:'fixture'},{quality:'estimated'},{completeness:'partial'},{value:'NaN'},{value:'0.000001'},
    {periodEnd:observedAt},{periodStart:observedAt},{reportedDate:day},{providerUpdatedAt:observedAt},{resetAt:observedAt},
    {resourceId:'project/one'},{coverage:'resource'},{kind:'cost'},{unit:'count'},{currency:'CNY'},{observedAt:requestedAt}] as const) {
    await f.write(change(patch));
  }
  await f.write({...page,sources:page.sources?.filter(source=>source.id!=='moonshot-admin-account')});
  await f.write({...page,moonshotBillingEvidence:{...page.moonshotBillingEvidence!,currency:'CNY'}});
  await f.write({...page,moonshotBillingEvidence:{...page.moonshotBillingEvidence!,reportedDate:'2026-12-03'}});
  await f.write(page,observedAt,history);
  await f.write(page,observedAt,{...lease,leaseToken:'old'});
  await f.write(page,observedAt,{...lease,generation:0});
  assert.equal(f.wallet(),undefined);
  await f.write(page);
  assert.equal(f.wallet()?.observed_at,observedAt);
  assert.equal(f.cost()?.reported_cost,'0');
});

test('Kimi queues only the selected normal collection’s winning daily bill while its Shanghai day is current',async()=>{
  using f = fixture();
  const page = await read('global',[positive],requestedAt);
  const key = await accountKey('moonshot','global/readable-account-id');
  const current = () => f.sql.prepare('SELECT * FROM cost_anomaly_progress').get();
  await f.write(page,requestedAt);
  assert.equal(current(),undefined);
  f.sql.exec("UPDATE cost_anomaly_notification_settings SET moonshot_connection_id='wallet'");
  await f.write(page,requestedAt,history);
  await f.write(page,requestedAt,{...lease,leaseToken:'stale'});
  await f.write(page,requestedAt,{...lease,generation:2});
  await f.write({...page,sources:page.sources?.filter(source=>source.id!=='moonshot-admin-organization')},requestedAt);
  await f.write(await read('global',[],observedAt),observedAt);
  assert.equal(current(),undefined);
  // A newer empty revision won the ledger. The older positive copy cannot reserve it.
  await f.write(page,requestedAt);
  assert.equal(current(),undefined);
  await f.write(await read('global',[zero],correction),correction);
  assert.equal(f.cost()?.reported_cost,'0');
  assert.equal(current(),undefined);
  // Replay a fresh independent fixture's normal bill before the next Shanghai release.
  using live = fixture();
  live.sql.exec("UPDATE cost_anomaly_notification_settings SET moonshot_connection_id='wallet'");
  await live.write(page,requestedAt);
  const marker = () => live.sql.prepare('SELECT * FROM cost_anomaly_progress').get();
  const first = marker()!;
  assert.deepEqual([first.pending_day,first.pending_reported_cost,first.pending_at,first.currency,first.pending_billing_account_key,
    first.pending_source_record_key],[day,'1.23456',requestedAt,'USD',key,JSON.stringify(['moonshot.daily_billed_fee',key,day])]);
  await live.write(page,requestedAt);
  assert.equal(marker()?.pending_token,first.pending_token);
});

test('a verified new organization revokes an old pending bill even when balance and billing are unavailable',async()=>{
  using f = fixture();
  f.sql.exec("UPDATE cost_anomaly_notification_settings SET moonshot_connection_id='wallet'");
  await f.write(await read('global',[positive],requestedAt),requestedAt);
  const marker = () => f.sql.prepare('SELECT pending_token FROM cost_anomaly_progress').get()?.pending_token;
  const original = marker();
  assert.ok(original);

  const later = '2026-12-03T22:59:59.999Z';
  const failure = () => new Response(null,{status:403});
  const otherPayer = await read('global',[],later,{overrides:{organizations:{id:'different-account-id'},
    account:failure(),daily_bills:failure()}});
  await f.write(otherPayer,later,{...lease,leaseToken:'expired'});
  assert.equal(marker(),original);
  await f.write(otherPayer,later);
  assert.equal(marker(),null);
  assert.equal(f.cost()?.reported_cost,'1.23456');
  assert.equal(f.wallet()?.billing_account_key,await accountKey('moonshot','global/readable-account-id'));
});
