import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { test } from 'node:test';
import type { CostRecord, ProviderObservation } from '../../../packages/plugin-sdk/src/index.ts';
import { mapCostRecords } from '../../../packages/providers/src/cost-mapping.ts';
import { dimensionId } from '../../../packages/providers/src/usage-quantities.ts';
import { costRecordWrites } from '../src/lib/server/cost-records.ts';
import { githubCostProductReceiptWrites, loadGitHubCostProducts, loadGitHubSkuCostReceipts } from '../src/lib/server/github-cost-product-receipts.ts';
import { githubPersonalAbsenceVersion } from '../src/lib/server/github-cost-coverage.ts';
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

function skuPoint(product:string,sku:string,amount:string,fields:NonNullable<ProviderObservation['costEvidence']>['githubSku'] = {},
  resourceId = payer,unit = 'minutes'): ProviderObservation {
  return {...net(product,sku,amount,resourceId),resourceId:dimensionId(resourceId,product,sku,unit),costEvidence:{githubSku:fields}};
}

async function readSkus(db:D1Database,receipts:ReturnType<typeof expectedRead>[],observedThrough = second) {
  const rows = await loadGitHubSkuCostReceipts(db,'one',receipts,observedThrough);
  assert.ok(rows !== 'too_many');
  return rows;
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
    const guard = options.guard ?? job;
    const [mapped] = await mapCostRecords('github',guard.connectionId,[total]);
    assert.ok(mapped);
    const record = {...mapped,...options.record};
    const statements = [...(options.ledger === false ? [] : costRecordWrites(db,guard,[record])),
      ...await githubCostProductReceiptWrites(db,guard,[record],[total,...points])];
    for (const statement of statements) await statement.run();
    return expectedRead(record);
  }
  return {sql,db,save,count:() => sql.prepare("SELECT count(*) AS n FROM github_cost_product_receipts WHERE details <> '[]'").get()?.n,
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

test('GitHub SKU receipts keep exact signed amounts, identities, missing fields, and explicit zero',async () => {
  using f = fixture();
  const receipt = await f.save(account(first,'1.000000000000000003'),[
    skuPoint('Actions / CI','ARM_Linux','2.000000000000000003',{gross:'3.000000000000000003',discount:'1',quantity:'1000',rate:'0.003000000000000000003'}),
    skuPoint('Packages','Storage','-1',{gross:'-1'},payer,'GB-hours'),
    skuPoint('Packages','Storage','0',{gross:'0',discount:'0',quantity:'0',rate:'0'},payer,'GB-days')
  ]);
  assert.deepEqual(await readSkus(f.db,[receipt]),[[
    {product:'Actions / CI',sku:'ARM_Linux',unit:'minutes',net:'2.000000000000000003',gross:'3.000000000000000003',discount:'1',quantity:'1000',rate:'0.003000000000000000003'},
    {product:'Packages',sku:'Storage',unit:'GB-days',net:'0',gross:'0',discount:'0',quantity:'0',rate:'0'},
    {product:'Packages',sku:'Storage',unit:'GB-hours',net:'-1',gross:'-1',discount:null,quantity:null,rate:null}
  ]]);
  for (const change of [{amount:'1'},{date:'2026-11-19'},{chargeEnd:first},{observedAt:second},{currency:'EUR'},
    {sourceRecordKey:receipt.sourceRecordKey.replace('1234','5678')}]) {
    assert.equal(await readSkus(f.db,[{...receipt,...change}]),null);
  }
  assert.equal(await readSkus(f.db,[receipt],periodEnd),null);
});

test('equal-time SKU disagreements clear only SKU receipts and later reports can restore them',async () => {
  using f = fixture();
  const original = skuPoint('Actions','linux','2',{gross:'2',quantity:'2',rate:'1'});
  const revised = skuPoint('Actions','linux','2',{gross:'2',quantity:'1',rate:'2'});
  const extra = skuPoint('Packages','storage','0',{rate:'0'});
  const receipt = await f.save(account(first,'2'),[original,extra]);
  await f.save(account(first,'2'),[extra,original]);
  assert.equal((await readSkus(f.db,[receipt]))?.[0]?.[0]?.rate,'1');
  await f.save(account(first,'2'),[revised,extra]);
  assert.equal(await readSkus(f.db,[receipt]),null);
  assert.deepEqual(await f.read(receipt),[[{id:'product/actions',label:'Actions',amount:'2'},{id:'product/packages',label:'Packages',amount:'0'}]]);
  await f.save(account(first,'2'),[original,extra]);
  assert.equal(await readSkus(f.db,[receipt]),null);
  const updated = await f.save(account(second,'2'),[revised,extra]);
  await f.save(account(first,'2'),[revised,extra]);
  assert.equal((await readSkus(f.db,[updated]))?.[0]?.[0]?.rate,'2');
  assert.equal(await readSkus(f.db,[receipt]),null);
});

test('a product receipt revised by an older worker cannot reuse SKU evidence from before the revision',async () => {
  using f = fixture();
  const receipt = await f.save(account(first,'2'),[skuPoint('Actions','linux','2',{rate:'2'})]);
  assert.equal((await readSkus(f.db,[receipt]))?.[0]?.[0]?.rate,'2');
  f.sql.prepare('UPDATE cost_records SET observed_at=? WHERE connection_id=? AND source_record_key=?')
    .run(second,'one',receipt.sourceRecordKey);
  f.sql.prepare('UPDATE github_cost_product_receipts SET observed_at=?,details=? WHERE connection_id=? AND source_record_key=?')
    .run(second,JSON.stringify([['product/actions','Actions','2']]),'one',receipt.sourceRecordKey);
  const revised = {...receipt,observedAt:second};
  assert.deepEqual(await f.read(revised),[[{id:'product/actions',label:'Actions',amount:'2'}]]);
  assert.equal(await readSkus(f.db,[revised]),null);
});

test('legacy, invalid, and oversized SKU receipts leave valid product totals usable',async () => {
  using f = fixture();
  const legacy = await f.save(account(first,'0'),[net('Actions','linux','0')]);
  assert.equal(await readSkus(f.db,[legacy]),null);
  await f.save(account(first,'0'),[skuPoint('Actions','linux','0')]);
  assert.equal(await readSkus(f.db,[legacy]),null);
  for (const [index,points] of [
    [skuPoint('Actions','linux','0',{quantity:'-1'})],
    [skuPoint('Actions','linux','0',{discount:'01'})],
    [skuPoint('Actions','linux','0',{rate:'0.0'})],
    Array.from({length:129},(_,i) => skuPoint('Actions','sku'+i,'0')),
    Array.from({length:16},(_,i) => skuPoint('Actions','sku'+i+'猫'.repeat(400),'0'))
  ].entries()) {
    const observedAt = new Date(Date.parse(first) + index + 1).toISOString();
    const receipt = await f.save(account(observedAt,'0'),points);
    assert.equal(await readSkus(f.db,[receipt]),null);
    assert.deepEqual(await f.read(receipt),[[{id:'product/actions',label:'Actions',amount:'0'}]]);
  }
});

test('SKU comparisons withhold evidence above the aggregate row budget and preserve receipt order',async () => {
  using f = fixture();
  const receipts: ReturnType<typeof expectedRead>[] = [];
  for (let index = 0; index < 40; index++) {
    const start = new Date(Date.UTC(2026,8,index+1)).toISOString();
    const end = new Date(Date.UTC(2026,8,index+2)).toISOString();
    const points = Array.from({length:105},(_,i) => ({...skuPoint('Actions',String(index)+'-'+i,'0'),
      periodStart:start,periodEnd:end,observedAt:end}));
    receipts.push(await f.save({...account(first,'0'),periodStart:start,periodEnd:end},points));
  }
  const reversed = await readSkus(f.db,[receipts[1]!,receipts[0]!]);
  assert.ok(reversed?.[0]?.[0]?.sku.startsWith('1-'));
  assert.ok(reversed?.[1]?.[0]?.sku.startsWith('0-'));
  assert.equal((await readSkus(f.db,receipts.slice(0,9)))?.length,9);
  assert.equal(await loadGitHubSkuCostReceipts(f.db,'one',receipts.slice(0,10),second),'too_many');
  assert.equal((await f.read(...receipts))?.length,40);
});

test('SKU comparisons identify an aggregate byte overflow with fewer than 1,024 rows',async () => {
  using f = fixture();
  const receipts: ReturnType<typeof expectedRead>[] = [];
  for (let index = 0; index < 16; index++) {
    const start = new Date(Date.UTC(2026,8,index+1)).toISOString();
    const end = new Date(Date.UTC(2026,8,index+2)).toISOString();
    const points = Array.from({length:9},(_,i) => ({...skuPoint('Actions',i+'x'.repeat(900),'0'),
      periodStart:start,periodEnd:end,observedAt:end}));
    receipts.push(await f.save({...account(first,'0'),periodStart:start,periodEnd:end},points));
  }
  assert.equal((await readSkus(f.db,receipts.slice(0,14)))?.length,14);
  assert.equal(await loadGitHubSkuCostReceipts(f.db,'one',receipts,second),'too_many');
  assert.equal(await loadGitHubSkuCostReceipts(f.db,'one',[...receipts,{...receipts[0]!,date:'2026-11-22'}],second),null);
  assert.equal((await f.read(...receipts))?.length,16);
});

test('GitHub SKU receipts respect a same-time personal absence on another credential',async () => {
  using f = fixture();
  const receipt = await f.save(account(first,'2'),[skuPoint('Actions','linux','2',{rate:'1'})]);
  assert.ok(await readSkus(f.db,[receipt]));
  f.sql.exec(`INSERT INTO connections (id,provider_id,label,status,created_at,due_at)
    VALUES ('sibling','github','sibling','connected','2026-01-01',0)`);
  f.sql.prepare(`INSERT INTO cost_records (connection_id,source_record_key,mapping_version,source_type,source_ref,
    billing_account_key,billing_currency,charge_period_start,charge_period_end,resource_id,metric_id,grain,scope,completeness,observed_at)
    SELECT 'sibling',json_array(?,billing_account_key,charge_period_start),?,source_type,source_ref,billing_account_key,
      billing_currency,charge_period_start,charge_period_end,?,metric_id,grain,scope,'unknown',?
    FROM cost_records WHERE source_record_key=?`).run(githubPersonalAbsenceVersion,githubPersonalAbsenceVersion,
      payer,first,receipt.sourceRecordKey);
  assert.equal(await readSkus(f.db,[receipt],first),null);
  assert.ok(await f.read(receipt));
});

test('GitHub SKU receipts ignore an absence with a stale payer hash when the owner or marker does not match',async () => {
  using f = fixture();
  const receipt = await f.save(account(first,'2'),[skuPoint('Actions','linux','2',{rate:'1'})]);
  f.sql.exec(`INSERT INTO connections (id,provider_id,label,status,created_at,due_at)
    VALUES ('foreign','oci','foreign','connected','2026-01-01',0),('sibling','github','sibling','connected','2026-01-01',0)`);
  const insert = f.sql.prepare(`INSERT INTO cost_records (connection_id,source_record_key,mapping_version,source_type,source_ref,
    billing_account_key,billing_currency,charge_period_start,charge_period_end,resource_id,metric_id,grain,scope,completeness,observed_at)
    SELECT ?,json_array(?,billing_account_key,charge_period_start),?,source_type,source_ref,billing_account_key,
      billing_currency,charge_period_start,charge_period_end,?,metric_id,grain,scope,?,?
    FROM cost_records WHERE connection_id='one' AND source_record_key=?`);
  for (const [connectionId,key,resource,completeness,observedAt] of [
    ['foreign',githubPersonalAbsenceVersion,payer,'unknown',first],
    ['sibling',githubPersonalAbsenceVersion,'user/9999','unknown',first],
    ['sibling','fake-marker',payer,'unknown',first],
    ['sibling',githubPersonalAbsenceVersion,payer,'complete',first],
    ['sibling',githubPersonalAbsenceVersion,payer,'unknown',first.replace('.000Z','.0000Z')]
  ]) {
    insert.run(connectionId!,key!,githubPersonalAbsenceVersion,resource!,completeness!,observedAt!,receipt.sourceRecordKey);
    assert.equal((await readSkus(f.db,[receipt]))?.[0]?.[0]?.rate,'1');
    f.sql.prepare('DELETE FROM cost_records WHERE connection_id=?').run(connectionId!);
  }
});

test('GitHub SKU receipts check competing payer amounts on both organization and personal credentials',async () => {
  for (const resource of [payer,organizationPayer]) {
    using f = fixture();
    const row = await f.save(account(first,'2',resource),[skuPoint('Actions','linux','2',{rate:'1'},resource)]);
    assert.ok(await readSkus(f.db,[row]));
    f.sql.exec(`INSERT INTO connections (id,provider_id,label,status,created_at,due_at)
      VALUES ('sibling','github','sibling','connected','2026-01-01',0)`);
    f.sql.prepare(`INSERT INTO cost_records (connection_id,source_record_key,mapping_version,source_type,source_ref,
      billing_account_key,billing_currency,charge_period_start,charge_period_end,resource_id,metric_id,
      grain,scope,completeness,observed_at,reported_cost)
      SELECT 'sibling',source_record_key,mapping_version,source_type,source_ref,billing_account_key,
        billing_currency,charge_period_start,charge_period_end,resource_id,metric_id,grain,scope,completeness,?,'3'
      FROM cost_records WHERE source_record_key=?`).run(second,row.sourceRecordKey);
    assert.ok(await readSkus(f.db,[row],first));
    assert.equal(await readSkus(f.db,[row],second),null);
    f.sql.prepare("UPDATE cost_records SET observed_at = ? WHERE connection_id = 'sibling'").run(first);
    assert.equal(await readSkus(f.db,[row],first),null);
  }
});

test('an unusable product split cannot seed SKU evidence on a same-time replay',async () => {
  for (const hasPreviousReceipt of [false,true]) {
    using f = fixture();
    const valid = [skuPoint('Actions','linux','0',{rate:'0'})];
    if (hasPreviousReceipt) await f.save(account('2026-11-24T02:00:01.000Z','0'),valid);
    const overflow = Array.from({length:129},(_,index) => skuPoint('Product '+index,'sku','0'));
    const original = await f.save(account(first,'0'),overflow);
    assert.equal(await readSkus(f.db,[original]),null);
    assert.equal(await f.read(original),null);
    const replay = await f.save(account(first,'0'),valid);
    assert.equal(await readSkus(f.db,[replay]),null);
    assert.deepEqual(await f.read(replay),[[{id:'product/actions',label:'Actions',amount:'0'}]]);
    const updated = await f.save(account(second,'0'),valid);
    assert.equal((await readSkus(f.db,[updated]))?.[0]?.[0]?.rate,'0');
  }
});

test('equal-time sibling SKU disagreement withholds evidence for the same payer and net amount',async () => {
  for (const resource of [payer,organizationPayer]) {
    using f = fixture();
    const points = [skuPoint('Actions','linux','2',{rate:'1'},resource)];
    const row = await f.save(account(first,'2',resource),points);
    f.sql.exec(`INSERT INTO connections (id,provider_id,label,status,created_at,due_at,generation,lease_token)
      VALUES ('sibling','github','sibling','connected','2026-01-01',0,3,'lease')`);
    const guard = {...job,connectionId:'sibling'};
    await f.save(account(first,'2',resource),points,{guard});
    assert.equal((await readSkus(f.db,[row]))?.[0]?.[0]?.rate,'1');
    const legacyUpdate = f.sql.prepare("UPDATE github_cost_product_receipts SET details=? WHERE connection_id='sibling'");
    legacyUpdate.run('[]');
    assert.equal(await readSkus(f.db,[row]),null);
    legacyUpdate.run(JSON.stringify([['product/actions','Actions','2']]));
    await f.save(account(first,'2',resource),[skuPoint('Actions','linux','2',{rate:'2'},resource)],{guard});
    assert.equal(await readSkus(f.db,[row]),null);
    assert.deepEqual(await f.read(row),[[{id:'product/actions',label:'Actions',amount:'2'}]]);
    const updated = await f.save(account(second,'2',resource),points);
    assert.equal((await readSkus(f.db,[updated]))?.[0]?.[0]?.rate,'1');
  }
});
