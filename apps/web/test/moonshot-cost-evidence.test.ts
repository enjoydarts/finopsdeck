import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { test } from 'node:test';
import { moonshotReportingDay } from '../../../packages/plugin-sdk/src/ai-account-reads.ts';
import { loadMoonshotCostEvidence } from '../src/lib/server/moonshot-cost-evidence.ts';

const range = {start:'2026-11-30',end:'2026-12-03',observedThrough:'2026-12-03T05:00:00.000Z'};
const metric = 'moonshot.daily_billed_fee';
const payer = 'b'.repeat(64);
const bill = 'https://platform.kimi.ai/docs/admin-api/billing-daily-bills';
const mainlandBill = 'https://platform.kimi.com/docs/admin-api/billing-daily-bills';

function fixture() {
  const sql = new DatabaseSync(':memory:');
  const migrations = new URL('../../../packages/db/migrations/',import.meta.url);
  for (const file of readdirSync(migrations).filter(name=>name.endsWith('.sql')).sort()) {
    sql.exec(readFileSync(new URL(file,migrations),'utf8'));
  }
  const plans:string[] = [];
  const db = {prepare:(query:string) => ({bind:(...args:SQLInputValue[]) => ({all:() => {
    plans.push(sql.prepare('EXPLAIN QUERY PLAN '+query).all(...args).map(row=>row.detail).join('\n'));
    return {results:sql.prepare(query).all(...args)};
  }})})} as unknown as D1Database;
  const connect = (id:string,provider='moonshot') => sql.prepare(`INSERT INTO connections
    (id,provider_id,label,status,created_at,due_at) VALUES (?,?,?,'connected','2026-01-01',0)`).run(id,provider,id);
  function receipt(id:string,date:string,amount:string|null,options:{
    currency?:'CNY'|'USD'; payer?:string; observedAt?:string; key?:string
  }={}) {
    const {currency='USD',payer:account=payer} = options;
    const {periodStart,periodEnd,readyAt} = moonshotReportingDay(date);
    sql.prepare(`INSERT OR REPLACE INTO cost_records(connection_id,source_record_key,mapping_version,source_type,source_ref,
      billing_account_key,billing_currency,charge_period_start,charge_period_end,reported_date,reported_cost,
      metric_id,grain,scope,completeness,observed_at) VALUES (?,?,?,'provider_api',?,?,?,?,?,?,?,?,'daily','account',?,?)`)
      .run(id,options.key ?? JSON.stringify([metric,account,date]),amount===null?'moonshot/empty_daily_bill':'moonshot/1',
        currency==='CNY'?mainlandBill:bill,account,currency,periodStart,periodEnd,date,amount,metric,
        amount===null?'unknown':'complete',options.observedAt ?? readyAt);
  }
  return {sql,db,plans,connect,receipt,[Symbol.dispose]:()=>sql.close()};
}

test('Kimi uses Shanghai report dates, exact native totals, and indexed account-day and peer lookups',async () => {
  using f = fixture();
  f.connect('one');
  const options = {currency:'CNY'} as const;
  f.receipt('one','2026-11-29','42',options);
  f.receipt('one','2026-11-30','92233720368547.75807',options);
  f.receipt('one','2026-12-01','7',options);
  f.receipt('one','2026-12-02','0',options);
  const report = await loadMoonshotCostEvidence(f.db,{...range,exclude:{start:'2026-12-01',end:'2026-12-02'}});
  assert.equal(report.state,'ready');
  assert.deepEqual(report.connection,{id:'one',label:'one'});
  assert.deepEqual(report.currencies,['CNY']);
  assert.deepEqual(report.rows.map(r=>[r.date,r.amount,r.chargeStart,r.chargeEnd,r.observedAt,r.projects]),[
    ['2026-11-30','92233720368547.75807','2026-11-29T16:00:00.000Z','2026-11-30T16:00:00.000Z','2026-11-30T23:00:00.000Z',[]],
    ['2026-12-02','0','2026-12-01T16:00:00.000Z','2026-12-02T16:00:00.000Z','2026-12-02T23:00:00.000Z',[]]
  ]);
  assert.equal(report.rows[0]?.sourceRecordKey,JSON.stringify([metric,payer,'2026-11-30']));
  assert.equal(f.plans.length,1);
  assert.match(f.plans[0]!,/SEARCH m USING (?:COVERING )?INDEX moonshot_bill_observation \(connection_id=\? AND reported_date>\? AND reported_date<\?\)/);
  assert.match(f.plans[0]!,/SEARCH peer USING INDEX moonshot_bill_peer_revision \(source_record_key=\? AND observed_at>\? AND observed_at<\?\)/);
});

test('a Kimi connection accepts peer vetoes and restoration without borrowing a peer-only receipt',async () => {
  using f = fixture();
  f.connect('other','openai');
  assert.equal((await loadMoonshotCostEvidence(f.db,range)).state,'no_connection');
  f.connect('one'); f.connect('peer');
  const read = (observedThrough=range.observedThrough) => loadMoonshotCostEvidence(f.db,{...range,observedThrough,connectionId:'one'});
  assert.equal((await loadMoonshotCostEvidence(f.db,range)).state,'no_connection');
  assert.equal((await loadMoonshotCostEvidence(f.db,{...range,connectionId:'other'})).state,'no_connection');
  assert.equal((await loadMoonshotCostEvidence(f.db,{...range,connectionId:'unknown'})).state,'no_connection');
  f.receipt('one','2026-12-01','1.23456');
  f.receipt('peer','2026-11-30','9');
  f.receipt('peer','2026-12-01','1.23456');
  assert.equal((await loadMoonshotCostEvidence(f.db,range)).state,'ambiguous_scope');
  assert.deepEqual((await read()).rows.map(r=>r.amount),['1.23456']);
  f.receipt('peer','2026-12-01','2.1');
  assert.deepEqual((await read()).rows,[]);
  const after = '2026-12-02T01:00:00.000Z';
  f.receipt('peer','2026-12-01',null,{observedAt:after});
  assert.deepEqual((await read('2026-12-02T00:59:59.999Z')).rows.map(r=>r.amount),['1.23456']);
  assert.deepEqual((await read(after)).rows,[]);
  f.receipt('one','2026-12-01','0',{observedAt:'2026-12-02T02:00:00.000Z'});
  assert.deepEqual((await read()).rows.map(r=>r.amount),['0']);
  f.receipt('one','2026-12-01',null,{observedAt:'2026-12-02T03:00:00.000Z'});
  const withdrawn = await read();
  assert.equal(withdrawn.state,'ready');
  assert.deepEqual(withdrawn.rows,[]);
  assert.deepEqual(withdrawn.currencies,['USD']);
});

test('mixed Kimi payers and regions in the requested dates withhold the report, including verified empty days',async () => {
  using f = fixture();
  f.connect('one');
  f.receipt('one','2026-11-30','3');
  f.receipt('one','2026-12-01',null,{payer:'c'.repeat(64)});
  assert.equal((await loadMoonshotCostEvidence(f.db,range)).state,'ambiguous_scope');
  assert.equal((await loadMoonshotCostEvidence(f.db,{...range,exclude:{start:'2026-12-01',end:'2026-12-02'}})).state,'ready');
  f.sql.exec("DELETE FROM cost_records WHERE reported_date='2026-12-01'");
  f.receipt('one','2026-12-02','4',{currency:'CNY'});
  assert.equal((await loadMoonshotCostEvidence(f.db,range)).state,'ambiguous_scope');
});

test('Kimi excludes malformed provenance, times, finance axes, and amounts outside the provider milli-unit domain',async () => {
  using f = fixture();
  f.connect('one');
  f.receipt('one','2026-12-01','0.00001');
  const read = () => loadMoonshotCostEvidence(f.db,range);
  assert.deepEqual((await read()).rows.map(r=>r.amount),['0.00001']);
  for (const change of [
    "source_ref='"+mainlandBill+"'", "billing_account_key='invalid'", "source_record_key='other'", "scope='resource'",
    "source_type='estimate'", "resource_id='account'", "billing_currency='EUR'", "mapping_version='moonshot/old'",
    "grain='month_to_date'", "metric_id='moonshot.daily_product_fee'", "completeness='partial'",
    "reported_date='2026-12-02'", "charge_period_start='2026-12-01T00:00:00.000Z'",
    "charge_period_end='2026-12-02T00:00:00.000Z'", "observed_at='2026-12-01T22:59:59.999Z'",
    "observed_at='2026-12-01T23:00:00.001Zextra'", "observed_at='2026-12-03T05:00:00.001Z'",
    "billing_period_start='2026-12-01'", "source_revision='2026-12-03T00:00:00.000Z'", "billed_cost='1'", "effective_cost='2'",
    "estimated_cost='3'", "manual_cost='4'", "contracted_cost='1'", "list_cost='5'", "focus_input_version='1.3'",
    "reported_cost=x'30'", "billing_account_key=CAST(billing_account_key AS BLOB)"
  ]) {
    f.sql.exec('SAVEPOINT invalid');
    f.sql.exec('UPDATE cost_records SET '+change);
    assert.deepEqual((await read()).rows,[],change);
    f.sql.exec('ROLLBACK TO invalid; RELEASE invalid');
  }
  for (const amount of ['1e1','-1','-0','0\n','01','0.10','1.000001','92233720368547.75808','9'.repeat(1000)]) {
    f.sql.prepare('UPDATE cost_records SET reported_cost=?').run(amount);
    assert.deepEqual((await read()).rows,[],JSON.stringify(amount));
  }
});

test('Kimi bounds the number of dated inputs before resolving payer scope and peer revisions',async () => {
  using f = fixture();
  f.connect('one');
  for (let i=0;i<513;i++) f.receipt('one','2026-12-01','12',{payer:i.toString(16).padStart(64,'0')});
  assert.equal((await loadMoonshotCostEvidence(f.db,range)).state,'too_many');
});

test('Kimi automatically selects the evidenced organization alongside inference-only and malformed connections',async () => {
  using f = fixture();
  f.connect('inference');
  assert.deepEqual((await loadMoonshotCostEvidence(f.db,range)).connection,{id:'inference',label:'inference'});
  f.connect('organization'); f.connect('damaged'); f.connect('historic');
  f.receipt('organization','2026-12-01',null);
  f.receipt('damaged','2026-12-01','9',{payer:'plain-organization'});
  f.receipt('historic','2026-11-28','4');
  const report = await loadMoonshotCostEvidence(f.db,range);
  assert.equal(report.state,'ready');
  assert.deepEqual(report.connection,{id:'organization',label:'organization'});
  assert.deepEqual(report.rows,[]);
  assert.deepEqual(report.currencies,['USD']);
  f.receipt('historic','2026-12-02','0');
  assert.equal((await loadMoonshotCostEvidence(f.db,range)).state,'ambiguous_scope');
  const named = await loadMoonshotCostEvidence(f.db,{...range,connectionId:'inference'});
  assert.deepEqual(named.connection,{id:'inference',label:'inference'});
  assert.deepEqual(named.rows,[]);
});

test('Kimi automatic discovery bounds registered connections and leaves explicit reads available',async () => {
  using f = fixture();
  for (let i=0;i<33;i++) f.connect('account-'+i);
  f.receipt('account-2','2026-12-01','5');
  assert.equal((await loadMoonshotCostEvidence(f.db,range)).state,'too_many');
  assert.deepEqual((await loadMoonshotCostEvidence(f.db,{...range,connectionId:'account-2'})).rows.map(r=>r.amount),['5']);
});

test('only a canonical Moonshot revision can invalidate the selected credential’s same-day bill',async () => {
  using f = fixture();
  f.connect('one'); f.connect('peer');
  const day = '2026-12-01';
  const selected = async () => (await loadMoonshotCostEvidence(f.db,{...range,connectionId:'one'})).rows.map(r=>r.amount);
  f.receipt('one',day,'3.00001');
  for (const amount of ['bad','0.10','1e2','01','-0.00001','1.000001','92233720368547.75808',
    '00','0\n','0\u0000','1.','1..1','.01']) {
    f.receipt('peer',day,amount);
    assert.deepEqual(await selected(),['3.00001'],JSON.stringify(amount));
  }
  for (const amount of ['0','0.00001','9.1','92233720368547.75807']) {
    f.receipt('peer',day,amount);
    assert.deepEqual(await selected(),[],amount);
  }
  f.receipt('peer',day,null);
  assert.deepEqual(await selected(),[]);
  for (const change of [
    "observed_at='2026-12-01T23:00:00.001Zextra'","effective_cost='1'","billed_cost='0'",
    "source_revision='2026-12-01T23:00:00.000Z'","billing_period_start='2026-12-01'","service_name='model'",
    "source_type='manual'","reported_cost='1'","completeness='partial'","mapping_version='moonshot/1'"
  ]) {
    f.sql.exec('SAVEPOINT disputed');
    f.sql.exec("UPDATE cost_records SET "+change+" WHERE connection_id='peer'");
    assert.deepEqual(await selected(),['3.00001'],change);
    f.sql.exec('ROLLBACK TO disputed; RELEASE disputed');
  }
  f.sql.exec("UPDATE connections SET provider_id='openai' WHERE id='peer'");
  assert.deepEqual(await selected(),['3.00001']);
  f.sql.exec("UPDATE connections SET provider_id='moonshot' WHERE id='peer'");
  f.receipt('one',day,'2.99999',{observedAt:'2026-12-02T00:00:00.000Z'});
  assert.deepEqual(await selected(),['2.99999']);
});
