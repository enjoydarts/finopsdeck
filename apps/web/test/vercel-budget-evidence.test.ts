import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { test } from 'node:test';
import { pacificDay } from '../../../packages/plugin-sdk/src/time.ts';
import { accountKey } from '../../../packages/providers/src/cost-mapping.ts';
import { loadVercelBudgetEvidence, vercelBudgetMonth, vercelBudgetProofCtes, vercelBudgetProofCurrent } from '../src/lib/server/vercel-budget-evidence.ts';
import { vercelBilledMetric, vercelChargeDocs } from '../src/lib/server/vercel-billing-coverage.ts';

const team = 'team/team_fixture';
const march = '2026-03-09T08:00:00.000Z';

function fixture() {
  const sql = new DatabaseSync(':memory:');
  const directory = new URL('../../../packages/db/migrations/',import.meta.url);
  for (const name of readdirSync(directory).filter(name=>name.endsWith('.sql')).sort()) {
    sql.exec(readFileSync(new URL(name,directory),'utf8'));
  }
  sql.limits.exprDepth=100;
  const totals={reads:0,batches:0,bytes:0};
  const db = {prepare(query:string) {
    return {bind(...args:SQLInputValue[]) {return {all() {
      totals.reads++;
      const results=sql.prepare(query).all(...args);
      totals.bytes+=Buffer.byteLength(JSON.stringify(results));
      return {results};
    }};}};
  },batch(statements:Array<{all():unknown}>) {
    totals.batches++;
    return statements.map(statement=>statement.all());
  }} as unknown as D1Database;
  sql.exec("INSERT INTO connections(id,provider_id,label,status,created_at,due_at) VALUES ('one','vercel','A','connected','2026-01-01',0),('two','vercel','B','paused','2026-01-01',0),('other','openai','C','connected','2026-01-01',0)");
  async function charge(date:string,amount:string,{id='one',resource=team,observed}: {id?:string;resource?:string;observed?:string}={}) {
    const {periodStart,periodEnd} = pacificDay(date);
    const payer = await accountKey('vercel',resource.startsWith('team/') ? resource : resource.slice('organization/'.length));
    const key = JSON.stringify([vercelBilledMetric,resource,'USD',periodStart,periodEnd]);
    sql.prepare(`INSERT INTO cost_records(connection_id,source_record_key,mapping_version,source_type,source_ref,focus_input_version,
      billing_account_key,billing_currency,charge_period_start,charge_period_end,reported_date,billed_cost,metric_id,
      grain,scope,completeness,observed_at) VALUES (?,?,'vercel/2','native_focus',?,'1.3',?,'USD',?,?,?,?,?,'daily','account','complete',?)
      ON CONFLICT(connection_id,source_record_key) DO UPDATE SET billed_cost=excluded.billed_cost,observed_at=excluded.observed_at`)
      .run(id,key,vercelChargeDocs,payer,periodStart,periodEnd,date,amount,vercelBilledMetric,observed ?? periodEnd);
  }
  const load=(at=march,ids?:string[])=>loadVercelBudgetEvidence(db,new Date(at),ids);
  const own=async(at=march)=>(await load(at,['one'])).get('one')!;
  const valid=(proof:string)=>sql.prepare(`WITH ${vercelBudgetProofCtes("'one'",'?1')} SELECT ${vercelBudgetProofCurrent('?1')} AS valid`)
    .get(proof)?.valid===1;
  return {sql,charge,own,valid,load,totals,[Symbol.dispose]:()=>sql.close()};
}

test('the Pacific calendar month rolls over at its own midnight and uses native month-end offsets',()=>{
  assert.deepEqual(vercelBudgetMonth(new Date('2026-12-01T07:59:59.999Z')),{
    periodStart:'2026-11-01T07:00:00.000Z',periodEnd:'2026-12-01T08:00:00.000Z',through:'2026-11-30T08:00:00.000Z'
  });
  assert.deepEqual(vercelBudgetMonth(new Date('2026-12-01T08:00:00.000Z')),{
    periodStart:'2026-12-01T08:00:00.000Z',periodEnd:'2027-01-01T08:00:00.000Z',through:'2026-12-01T08:00:00.000Z'
  });
});

test('signed native FOCUS amounts, including zero and unclassified receipts, count once per closed Pacific date',async()=>{
  using f=fixture();
  f.sql.exec('DROP TABLE vercel_daily_charge_provenance');
  for (const dd of ['01','02','03','04','05','06']) await f.charge('2026-03-'+dd,'0');
  await f.charge('2026-03-07','9007199254740993.000000000000000019');
  await f.charge('2026-03-08','-0.000000000000000003');
  const scope=await f.own();
  assert.ok(scope.available);
  assert.equal(scope.paused,false);
  assert.equal(scope.periodStart,'2026-03-01T08:00:00.000Z');
  assert.equal(scope.periodEnd,'2026-04-01T07:00:00.000Z');
  assert.equal(scope.through,'2026-03-09T07:00:00.000Z');
  assert.equal(scope.latestReceiptAt,'2026-03-09T07:00:00.000Z');
  assert.deepEqual(scope.assessment,{amount:'9007199254740993.000000000000000016',observedAt:scope.latestReceiptAt,
    lastDay:{periodStart:'2026-03-08T08:00:00.000Z',periodEnd:'2026-03-09T07:00:00.000Z',amount:'-0.000000000000000003'}});
  assert.ok(f.valid(scope.proof));
  assert.equal(f.totals.reads,1);
  f.sql.exec("DELETE FROM cost_records WHERE reported_date='2026-03-01'");
  assert.equal(f.valid(scope.proof),false);
  assert.equal((await f.own()).assessment,null);
  assert.ok((await f.own()).available);
});

test('guarded writes observe a newer peer conflict, resolution, and a correction to an earlier local day',async()=>{
  using f=fixture();
  const now='2026-11-03T08:01:00.000Z';
  await f.charge('2026-11-01','1');
  await f.charge('2026-11-02','2');
  const base=await f.own(now);
  assert.equal(base.assessment?.amount,'3');
  await f.charge('2026-11-01','99',{id:'two',resource:'organization/org_different'});
  assert.ok(f.valid(base.proof));
  await f.charge('2026-11-01','0',{id:'two',observed:'2026-11-03T08:02:00.000Z'});
  assert.equal(f.valid(base.proof),false);
  const gap=await f.own('2026-11-03T08:03:00.000Z');
  assert.equal(gap.assessment,null);
  assert.ok(gap.available && f.valid(gap.proof));
  await f.charge('2026-11-01','1',{id:'two',observed:'2026-11-03T08:04:00.000Z'});
  assert.equal(f.valid(gap.proof),false);
  const resolved=await f.own('2026-11-03T08:05:00.000Z');
  assert.equal(resolved.assessment?.amount,'3');
  await f.charge('2026-11-01','-5',{observed:'2026-11-03T08:06:00.000Z'});
  assert.equal(f.valid(resolved.proof),false);
  assert.equal((await f.own('2026-11-03T08:07:00.000Z')).assessment?.amount,'-3');
});

test('bounded discovery skips absent selections, batches accounts, and rejects mixing payers',async()=>{
  using f=fixture();
  assert.equal((await f.load(march,[])).size,0);
  assert.equal(f.totals.reads,0);
  await f.charge('2026-03-01','0');
  await f.charge('2026-03-02','0',{resource:'organization/org_different'});
  const all=await f.load();
  assert.deepEqual([...all.keys()].sort(),['one','two']);
  assert.equal(f.totals.batches,1);
  assert.ok(all.get('two')!.paused);
  assert.equal(all.get('one')!.available,false);
  assert.equal(all.get('one')!.assessment,null);
  assert.equal(all.get('one')!.proof,'');
  assert.ok(f.valid((await f.own()).proof));
});

test('bulk discovery compacts same-payer confirmations and preserves divergent latest amounts',async()=>{
  using f=fixture();
  const ids=['one','two',...Array.from({length:198},(_,i)=>'fixture-peer-'+i)];
  const create=f.sql.prepare(`INSERT INTO connections(id,provider_id,label,status,created_at,due_at)
    VALUES (?,'vercel',?,'connected','2026-01-01',0)`);
  for (const id of ids) {
    if (id!=='one' && id!=='two') create.run(id,id);
    await f.charge('2026-03-01','0',{id});
    await f.charge('2026-03-02','2.125000000000000001',{id});
  }
  const now='2026-03-03T08:03:00.000Z';
  const verified=await f.load(now);
  assert.equal(verified.size,200);
  assert.ok([...verified.values()].every(scope=>scope.assessment?.amount==='2.125000000000000001'));
  assert.ok(f.totals.bytes<2*1024*1024);
  await f.charge('2026-03-02','3',{id:'two',observed:'2026-03-03T08:01:00.000Z'});
  const conflict=await f.load(now);
  assert.equal(conflict.get('one')?.assessment,null);
  assert.equal(conflict.get('two')?.assessment?.amount,'3');
  assert.equal((await f.own(now)).assessment,null);
});

test('an unchanged empty receipt snapshot can retire a stale assessment until a missing receipt arrives',async()=>{
  using f=fixture();
  const gap=await f.own();
  assert.equal(gap.available,false);
  assert.ok(f.valid(gap.proof));
  await f.charge('2026-03-01','0');
  assert.equal(f.valid(gap.proof),false);
  const monthStart=await f.own('2026-04-01T07:00:00.000Z');
  assert.equal(monthStart.latestReceiptAt,null);
  assert.equal(monthStart.assessment,null);
  assert.ok(f.valid(monthStart.proof));
});

test('an empty report withdraws a 25-hour day until another explicit charge confirms it',async()=>{
  using f=fixture();
  const day='2026-11-01', now='2026-11-02T10:00:00.000Z';
  await f.charge(day,'0');
  const initial=await f.own(now);
  assert.deepEqual(initial.assessment?.lastDay,{periodStart:'2026-11-01T07:00:00.000Z',periodEnd:'2026-11-02T08:00:00.000Z',amount:'0'});
  const payer=await accountKey('vercel',team);
  const withdrawn='2026-11-02T09:00:00.000Z', {periodStart,periodEnd}=pacificDay(day);
  f.sql.prepare(`INSERT INTO cost_records(connection_id,source_record_key,mapping_version,source_type,source_ref,billing_account_key,
    billing_currency,charge_period_start,charge_period_end,resource_id,metric_id,grain,scope,completeness,observed_at)
    VALUES ('two',?,'vercel/empty-report','provider_api',?,?,'USD',?,?,?,?,'daily','account','unknown',?)`)
    .run(JSON.stringify(['vercel/empty-report',payer,periodStart,withdrawn]),vercelChargeDocs,payer,periodStart,periodEnd,team,vercelBilledMetric,withdrawn);
  assert.equal(f.valid(initial.proof),false);
  assert.equal((await f.own(now)).available,false);
  await f.charge(day,'0',{observed:now});
  assert.equal((await f.own(now)).assessment?.amount,'0');
  f.sql.exec("UPDATE cost_records SET charge_period_end='2026-11-02T07:00:00.000Z' WHERE connection_id='one'");
  assert.equal((await f.own(now)).assessment,null);
});

test('excessive receipt input discards the entire assessment and invalidates its proof when the bounded window recovers',async()=>{
  using f=fixture();
  const day='2026-11-01', now='2026-11-02T10:00:00.000Z';
  await f.charge(day,'2');
  const good=await f.own(now);
  for (let n=0;n<512;n++) await f.charge(day,'0',{resource:'team/team_extra'+n});
  const overflow=await f.own(now);
  assert.equal(overflow.assessment,null);
  assert.equal(overflow.available,false);
  assert.ok(overflow.proof.length<1000);
  assert.ok(!f.valid(good.proof) && f.valid(overflow.proof));
  f.sql.exec("DELETE FROM cost_records WHERE source_record_key LIKE '%team/team_extra%'");
  assert.ok(!f.valid(overflow.proof) && f.valid(good.proof));
});
