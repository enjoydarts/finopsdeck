import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { test } from 'node:test';
import type { CostRecord, ProviderObservation } from '../../../packages/plugin-sdk/src/index.ts';
import { mapCostRecords } from '../../../packages/providers/src/cost-mapping.ts';
import { dimensionId } from '../../../packages/providers/src/usage-quantities.ts';
import { costRecordWrites } from '../src/lib/server/cost-records.ts';
import { githubCostProductReceiptWrites, loadGitHubCostProducts } from '../src/lib/server/github-cost-product-receipts.ts';
import { githubOrganizationAbsenceVersion } from '../src/lib/server/github-organization-cost-coverage.ts';

const periodStart = '2026-11-20T00:00:00.000Z';
const periodEnd = '2026-11-21T00:00:00.000Z';
const first = '2026-11-24T03:00:01.000Z';
const second = '2026-11-24T05:00:01.000Z';
const payer = 'user/1234';
const organizationPayer = 'organization-id/1234';
const job = {connectionId:'one',generation:3,leaseToken:'lease'};

function account(observedAt:string, amount:string, resourceId = payer,
  billingAccountId = resourceId === organizationPayer ? '1234' : resourceId): ProviderObservation {
  return {metricId:'github.daily_metered_cost',resourceId,kind:'cost',unit:'money',currency:'USD',value:amount,
    observedAt,periodStart,periodEnd,source:'api',quality:'actual',coverage:'account',completeness:'complete',
    costEvidence:{billingAccountId}};
}

function net(product:string, sku:string, amount:string, resourceId = payer): ProviderObservation {
  return {...account(periodEnd,amount,resourceId),metricId:'github.daily_net_cost',coverage:'resource',
    resourceId:dimensionId(resourceId,product,sku,'minutes')};
}

function expectedRead(record:CostRecord) {
  return {date:record.chargePeriodStart!.slice(0,10),amount:record.reportedCost!,currency:record.billingCurrency,projects:[],
    sourceRecordKey:record.sourceRecordKey,observedAt:record.observedAt,chargeStart:record.chargePeriodStart!,chargeEnd:record.chargePeriodEnd!};
}

function fixture() {
  const sql = new DatabaseSync(':memory:');
  const migrations = new URL('../../../packages/db/migrations/',import.meta.url);
  for (const name of readdirSync(migrations).filter(name=>name.endsWith('.sql')).sort()) {
    sql.exec(readFileSync(new URL(name,migrations),'utf8'));
  }
  sql.exec(`INSERT INTO connections (id,provider_id,label,status,created_at,due_at,generation,lease_token)
    VALUES ('one','github','one','connected','2026-01-01',0,3,'lease');
    INSERT INTO connection_backfills (connection_id,next_date,end_date,status)
    VALUES ('one','2026-11-20','2026-11-21','pending')`);
  const db = {prepare(query:string) {return {bind(...args:SQLInputValue[]) {return {
    run:() => sql.prepare(query).run(...args),all:() => ({results:sql.prepare(query).all(...args)})
  };}};}} as unknown as D1Database;
  async function save(total:ProviderObservation,points:readonly ProviderObservation[], options: {
    guard?: typeof job & {historyDate?:string}; ledger?: boolean; record?: Partial<CostRecord>
  } = {}) {
    const [mapped] = await mapCostRecords('github','one',[total]);
    assert.ok(mapped);
    const record = {...mapped,...options.record};
    const guard = options.guard ?? job;
    const statements = [...(options.ledger === false ? [] : costRecordWrites(db,guard,[record])),
      ...await githubCostProductReceiptWrites(db,guard,[record],[total,...points])];
    for (const statement of statements) await statement.run();
    return expectedRead(record);
  }
  return {sql,db,save,count:() => sql.prepare('SELECT count(*) AS n FROM github_cost_product_receipts').get()?.n,
    read:(...receipts:ReturnType<typeof expectedRead>[]) => loadGitHubCostProducts(db,'one',receipts),
    [Symbol.dispose]:() => sql.close()};
}

test('GitHub attributes the same receipt’s precise signed and explicit zero net amounts to products',async () => {
  using f = fixture();
  const receipt = await f.save(account(first,'-1.249999999999999999'),[
    net('Actions / CI','linux','5.000000000000000001'),net('actions / ci','mac','-5'),
    net('Codespaces','compute','-1.25'),net('Packages','storage','0')
  ]);
  assert.deepEqual(await f.read(receipt),[[
    {id:'product/actions%20%2F%20ci',label:'Actions / CI',amount:'0.000000000000000001'},
    {id:'product/codespaces',label:'Codespaces',amount:'-1.25'},
    {id:'product/packages',label:'Packages',amount:'0'}
  ]]);
  assert.equal(await f.read({...receipt,amount:'0'}),null);
  assert.equal(await f.read({...receipt,currency:'EUR'}),null);
});

test('GitHub product reads withhold stale and conflicting breakdowns after ledger revisions',async () => {
  using f = fixture();
  const original = await f.save(account(first,'2'),[net('Actions','linux','2')]);
  assert.ok(await f.read(original));
  const revised = await f.save(account(second,'2'),[net('Packages','storage','2')]);
  await f.save(account(first,'2'),[net('Actions','linux','2')]);
  assert.equal(await f.read(original),null);
  assert.deepEqual(await f.read(revised),[[{id:'product/packages',label:'Packages',amount:'2'}]]);
  const patch = f.sql.prepare('UPDATE github_cost_product_receipts SET details = ?');
  patch.run(JSON.stringify([['product/packages','Packages','3']]));
  assert.equal(await f.read(revised),null);
  patch.run(JSON.stringify([['product/packages','Packages','2']]));
  await f.save(account(second,'2'),[]);
  assert.equal(await f.read(revised),null);
  patch.run(JSON.stringify([['product/packages','Packages','2']]));
  await f.save(account(second,'2'),[net('Codespaces','compute','2')]);
  assert.equal(await f.read(revised),null);
});

test('verified GitHub organization product receipts reconcile exact amounts to their own payer',async () => {
  using f = fixture();
  const organization = await f.save(account(first,'1.000000000000000003',organizationPayer),[
    net('Actions','linux','2.000000000000000003',organizationPayer),net('Packages','storage','-1',organizationPayer)
  ]);
  assert.deepEqual(await f.read(organization),[[
    {id:'product/actions',label:'Actions',amount:'2.000000000000000003'},
    {id:'product/packages',label:'Packages',amount:'-1'}
  ]]);
  const individual = await f.save(account(first,'4'),[net('Codespaces','compute','4')]);
  assert.deepEqual(await f.read(individual),[[{id:'product/codespaces',label:'Codespaces',amount:'4'}]]);
  assert.equal(await f.read(organization,individual),null);

  const amendLedger = f.sql.prepare('UPDATE cost_records SET billing_account_key=? WHERE source_record_key=?');
  const personalKey = f.sql.prepare('SELECT billing_account_key FROM cost_records WHERE source_record_key=?').get(individual.sourceRecordKey);
  assert.equal(typeof personalKey?.billing_account_key,'string');
  amendLedger.run(personalKey.billing_account_key!,organization.sourceRecordKey);
  assert.equal(await f.read(organization),null);
});

test('verified GitHub organization products require matching SKU scope, receipt time, and history lease',async () => {
  using f = fixture();
  const total = account(first,'0',organizationPayer);
  const zero = net('Actions','linux','0',organizationPayer);
  for (const products of [[],[net('Actions','linux','0')],[{...zero,observedAt:second}],[{...zero,completeness:'partial' as const}]]) {
    assert.equal(await f.read(await f.save(total,products)),null);
    assert.equal(f.count(),0);
  }
  for (const guard of [{...job,generation:2},{...job,leaseToken:'old'},{...job,historyDate:'2026-11-19'}]) {
    await f.save(total,[zero],{guard,ledger:false});
    assert.equal(f.count(),0);
  }
  const active = await f.save(total,[zero],{guard:{...job,historyDate:'2026-11-20'},ledger:false});
  assert.deepEqual(await f.read(active),[[{id:'product/actions',label:'Actions',amount:'0'}]]);
});

test('a sibling GitHub organization absence withholds a previously matched product breakdown',async () => {
  using f = fixture();
  const organization = await f.save(account(first,'2',organizationPayer),[net('Actions','linux','2',organizationPayer)]);
  assert.ok(await f.read(organization));
  f.sql.exec(`INSERT INTO connections (id,provider_id,label,status,created_at,due_at)
    VALUES ('sibling','github','sibling','connected','2026-01-01',0)`);
  f.sql.prepare(`INSERT INTO cost_records (connection_id,source_record_key,mapping_version,source_type,source_ref,
    billing_account_key,billing_currency,charge_period_start,charge_period_end,resource_id,metric_id,grain,scope,completeness,observed_at)
    SELECT 'sibling',json_array(?,billing_account_key,charge_period_start),?,source_type,source_ref,billing_account_key,
      billing_currency,charge_period_start,charge_period_end,?,metric_id,grain,scope,'unknown',?
    FROM cost_records WHERE source_record_key=?`).run(githubOrganizationAbsenceVersion,githubOrganizationAbsenceVersion,
      organizationPayer,second,organization.sourceRecordKey);
  assert.equal(await f.read(organization),null);
  assert.deepEqual(await loadGitHubCostProducts(f.db,'one',[organization],first),
    [[{id:'product/actions',label:'Actions',amount:'2'}]]);
  assert.equal(await loadGitHubCostProducts(f.db,'one',[organization],second),null);
  const restored = await f.save(account('2026-11-24T06:00:01.000Z','0',organizationPayer),[net('Actions','linux','0',organizationPayer)]);
  assert.deepEqual(await f.read(restored),[[{id:'product/actions',label:'Actions',amount:'0'}]]);
});

test('GitHub withholds incomplete, foreign, oversized, or unanchored product receipts',async () => {
  using f = fixture();
  const total = account(first,'0');
  const zero = net('Actions','linux','0');
  for (const products of [
    [],
    [{...zero,value:'1'}],
    [zero,{...zero,resourceId:'user/5678/Actions/linux/minutes'}],
    [{...zero,resourceId:'user/1234/%41ctions/linux/minutes'}],
    [zero,zero],
    Array.from({length:129},(_,index)=>net('Product '+index,'sku','0')),
    Array.from({length:10},(_,index)=>net('Product '+index+'猫'.repeat(200),'sku','0'))
  ]) {
    assert.equal(await f.read(await f.save(total,products)),null);
    assert.equal(f.count(),0);
  }
  for (const guard of [{...job,generation:2},{...job,leaseToken:'old'},{...job,historyDate:'2026-11-19'}]) {
    await f.save(total,[zero],{guard,ledger:false});
    assert.equal(f.count(),0);
  }
  await f.save(total,[zero],{record:{billingAccountKey:'f'.repeat(64)}});
  assert.equal(f.count(),0);
  const organization = 'organization/example';
  await f.save(account(first,'0',organization),[net('Actions','linux','0',organization)]);
  assert.equal(f.count(),0);
  f.sql.exec("UPDATE connection_backfills SET next_date='2026-11-21'");
  await f.save(total,[zero],{guard:{...job,historyDate:'2026-11-20'},ledger:false});
  assert.equal(f.count(),0);
  f.sql.exec("UPDATE connection_backfills SET next_date='2026-11-20'");
  const active = await f.save(total,[zero],{guard:{...job,historyDate:'2026-11-20'},ledger:false});
  assert.deepEqual(await f.read(active),[[{id:'product/actions',label:'Actions',amount:'0'}]]);
});

test('GitHub product lookups withhold a comparison above the aggregate receipt byte cap',async () => {
  using f = fixture();
  const products = Array.from({length:8},(_,index)=>net('Product '+index+'a'.repeat(900),'sku','0'));
  const receipts: ReturnType<typeof expectedRead>[] = [];
  for (let index = 0; index < 38; index++) {
    const start = new Date(Date.UTC(2026,9,index+1)).toISOString();
    const end = new Date(Date.UTC(2026,9,index+2)).toISOString();
    receipts.push(await f.save({...account(first,'0'),periodStart:start,periodEnd:end},products.map(point =>
      ({...point,periodStart:start,periodEnd:end,observedAt:end}))));
  }
  assert.equal(f.count(),38);
  assert.equal((await f.read(...receipts.slice(0,30)))?.length,30);
  assert.equal(await f.read(...receipts),null);
});

test('GitHub product lookups do not fail the monetary comparison on a database error',async () => {
  const [record] = await mapCostRecords('github','one',[account(first,'2')]);
  const db = {prepare() {return {bind() {return {
    async all() {throw new Error('fixture product receipt read failure');}
  };}};}} as unknown as D1Database;
  assert.equal(await loadGitHubCostProducts(db,'one',[expectedRead(record!)]),null);
});
