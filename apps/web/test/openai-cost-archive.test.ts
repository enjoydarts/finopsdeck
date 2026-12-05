import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { test } from 'node:test';
import type { OpenAiCostBreakdown, OpenAiCostDay, OpenAiCostGrouping } from '../../../packages/providers/openai/cost-breakdown.ts';
import { listOpenAiCostArchives, readOpenAiCostArchive, saveOpenAiCostArchive } from '../src/lib/server/openai-cost-archive.ts';
import type { SavedCostReconciliation } from '../src/lib/server/openai-saved-cost-reconciliation.ts';

const guard = {generation:1,encrypted:'credential-v1'};
const from = '2026-12-01', to = '2026-12-03', readAt = '2026-12-04T08:00:00.000Z';
const observedAt = '2026-12-04T06:00:00.000Z';

function fixture() {
  const sql = new DatabaseSync(':memory:');
  const migrations = new URL('../../../packages/db/migrations/',import.meta.url);
  for (const file of readdirSync(migrations).filter(name=>name.endsWith('.sql')).sort()) {
    sql.exec(readFileSync(new URL(file,migrations),'utf8'));
  }
  sql.exec(`INSERT INTO connections (id,provider_id,label,status,generation,created_at,due_at) VALUES
      ('one','openai','One','connected',1,'2026-01-01',0),('other','openai','Other','connected',1,'2026-01-01',0),
      ('wrong','github','Wrong','connected',1,'2026-01-01',0);
    INSERT INTO credentials VALUES ('one','credential-v1'),('other','credential-v1'),('wrong','credential-v1')`);
  function prepare(query:string,args:SQLInputValue[]=[]) {
    return {bind:(...values:SQLInputValue[])=>prepare(query,values),first:()=>sql.prepare(query).get(...args)??null,
      all:()=>({results:sql.prepare(query).all(...args).map(row=>({...row}))}),run:()=>({meta:sql.prepare(query).run(...args)})};
  }
  const db = {prepare,batch(statements:ReturnType<typeof prepare>[]) {
    sql.exec('BEGIN');
    try {
      const result = statements.map(statement=>statement.all());
      sql.exec('COMMIT');
      return result;
    } catch (error) {
      sql.exec('ROLLBACK');
      throw error;
    }
  }} as unknown as D1Database;
  return {sql,db,[Symbol.dispose]:()=>sql.close()};
}

function liveRow(currency:string,total:string): OpenAiCostDay {
  return {currency,total,groupedTotal:total,difference:'0',status:'matched',
    groups:[{name:'read operation',amount:total,quantity:null,quantityUnit:null}]};
}

function receipt(day:string,currency:string,total:string): Extract<SavedCostReconciliation,{state:'ready'}>['rows'][number] {
  return {day,currency,liveTotal:total,savedTotal:total,savedObservedAt:observedAt,difference:'0',status:'matched'};
}

function evidence(at = readAt,grouping:OpenAiCostGrouping = 'line_item') {
  const credit = '-0.000000000000000011';
  const report:OpenAiCostBreakdown = {from,to,readAt:at,grouping,breakdownError:null,days:[
    {day:from,currencies:[liveRow('EUR',credit),liveRow('GBP','2')]},
    {day:'2026-12-02',currencies:[{...liveRow('USD','1'),groupedTotal:'2',difference:'-1',status:'different'}]},
    {day:to,currencies:[liveRow('JPY','0'),liveRow('USD','1')]}
  ]};
  const saved:Extract<SavedCostReconciliation,{state:'ready'}> = {state:'ready',rows:[
    receipt(from,'EUR',credit),{...receipt(from,'GBP','2'),savedTotal:'5',difference:'-3',status:'different'},
    receipt('2026-12-02','USD','1'),{...receipt(to,'JPY','0'),savedTotal:'0.00'},
    {...receipt(to,'USD','1'),savedTotal:null,savedObservedAt:null,difference:null,status:'missing-saved'}
  ]};
  return {report,saved};
}

test('stores only doubly matched signed and zero amounts and retains every requested UTC day and ledger timestamp',async()=>{
  using f = fixture();
  const {report,saved} = evidence();
  const result = await saveOpenAiCostArchive(f.db,'one',guard,report,saved);
  assert.equal(result.state,'saved');
  const archive = await readOpenAiCostArchive(f.db,'one',result.archiveId);
  assert.ok(archive);
  assert.deepEqual(archive.summary,{id:result.archiveId,from,to,readAt,grouping:'line_item',matchedCount:2});
  assert.deepEqual(archive.report,{...report,days:report.days.map(({day,currencies})=>({day,
    currencies:currencies.filter(row=>row.currency==='EUR'||row.currency==='JPY')}))});
  assert.deepEqual(archive.savedReconciliation,{state:'ready',rows:[saved.rows[0],saved.rows[3]]});
  assert.deepEqual(await listOpenAiCostArchives(f.db,'one'),[archive.summary]);
  assert.equal(await readOpenAiCostArchive(f.db,'other',result.archiveId),null);
  assert.deepEqual(await listOpenAiCostArchives(f.db,'other'),[]);
  assert.deepEqual(await saveOpenAiCostArchive(f.db,'wrong',guard,report,saved),{state:'unavailable'});
  assert.deepEqual(await saveOpenAiCostArchive(f.db,'one',guard,report,{state:'ready',rows:[]}),{state:'no_match'});
  assert.deepEqual(await saveOpenAiCostArchive(f.db,'one',guard,report,{state:'unavailable'}),{state:'unavailable'});
});

test('retries reuse the immutable snapshot and keep only the latest two read times in each grouping',async()=>{
  using f = fixture();
  async function save(time:string,grouping:OpenAiCostGrouping) {
    const {report,saved} = evidence(time,grouping);
    return saveOpenAiCostArchive(f.db,'one',guard,report,saved);
  }
  const later = '2026-12-04T09:00:00.000Z', earliest = '2026-12-04T07:00:00.000Z';
  const first = await save(earliest,'line_item');
  assert.equal(first.state,'saved');
  const recent = await save(later,'line_item');
  assert.deepEqual(await save(later,'line_item'),recent);
  const overlapping = evidence(later);
  overlapping.report.days[0]!.currencies[0]!.groups[0]!.name = 'a different live group';
  assert.deepEqual(await saveOpenAiCostArchive(f.db,'one',guard,overlapping.report,overlapping.saved),{state:'unavailable'});
  assert.equal((await save(earliest,'project_id')).state,'saved');
  assert.equal((await save(readAt,'line_item')).state,'saved');
  assert.deepEqual((await listOpenAiCostArchives(f.db,'one')).map(row=>row.readAt),[later,readAt,earliest]);
  assert.equal(await readOpenAiCostArchive(f.db,'one',first.archiveId),null);
  assert.deepEqual(await save(earliest,'line_item'),{state:'unavailable'});
});

test('the active credential and generation guard gates every insert and prune, including duplicate retries',async()=>{
  using f = fixture();
  const {report,saved} = evidence();
  const save = ()=>saveOpenAiCostArchive(f.db,'one',guard,report,saved);
  const result = await save();
  assert.equal(result.state,'saved');
  f.sql.exec("UPDATE credentials SET encrypted='rotated' WHERE connection_id='one'");
  assert.deepEqual(await save(),{state:'unavailable'});
  assert.deepEqual(await saveOpenAiCostArchive(f.db,'one',guard,{...report,readAt:'2026-12-04T09:00:00.000Z'},saved),
    {state:'unavailable'});
  assert.equal(f.sql.prepare('SELECT count(*) AS n FROM openai_cost_breakdown_archives').get()?.n,1);
  f.sql.exec("UPDATE connections SET generation=2 WHERE id='one'");
  assert.deepEqual(await listOpenAiCostArchives(f.db,'one'),[]);
  assert.equal(await readOpenAiCostArchive(f.db,'one',result.archiveId),null);
  assert.equal(f.sql.prepare('SELECT count(*) AS n FROM openai_cost_breakdown_archives').get()?.n,1);
  const newGuard = {generation:2,encrypted:'rotated'};
  for (const at of ['2026-12-04T09:00:00.000Z','2026-12-04T10:00:00.000Z']) {
    assert.equal((await saveOpenAiCostArchive(f.db,'one',newGuard,{...report,readAt:at},saved)).state,'saved');
  }
  assert.equal(f.sql.prepare('SELECT count(*) AS n FROM openai_cost_breakdown_archives').get()?.n,2);
  assert.equal(f.sql.prepare('SELECT 1 FROM openai_cost_breakdown_archives WHERE id=?').get(result.archiveId),undefined);
  f.sql.exec("UPDATE connections SET status='paused' WHERE id='one'");
  assert.deepEqual(await saveOpenAiCostArchive(f.db,'one',{generation:2,encrypted:'rotated'},report,saved),
    {state:'unavailable'});
});

test('oversized UTF-8 content does not replace or prune existing snapshots',async()=>{
  using f = fixture();
  const {report,saved} = evidence();
  const result = await saveOpenAiCostArchive(f.db,'one',guard,report,saved);
  assert.equal(result.state,'saved');
  const row = report.days[0]!.currencies[0]!;
  row.groups = Array.from({length:150},(_,i)=>({...row.groups[0]!,name:'東'.repeat(310)+i,amount:i?'0':row.total!}));
  assert.deepEqual(await saveOpenAiCostArchive(f.db,'one',guard,{...report,readAt:'2026-12-04T09:00:00.000Z'},saved),
    {state:'too_large'});
  assert.deepEqual((await listOpenAiCostArchives(f.db,'one')).map(row=>row.id),[result.archiveId]);
});

test('rejects corrupt stored evidence and invalid time cutoffs before returning detail',async()=>{
  using f = fixture();
  const {report,saved} = evidence();
  const result = await saveOpenAiCostArchive(f.db,'one',guard,report,saved);
  assert.equal(result.state,'saved');
  const replace = (path:string,value:string)=>f.sql.prepare(
    'UPDATE openai_cost_breakdown_archives SET snapshot=json_set(snapshot,?,?) WHERE id=?').run(path,value,result.archiveId);
  for (const [path,value] of [
    ['$[0].savedTotal','999'],['$[0].groups[0].amount','88'],['$[0].day','2026-11-01'],
    ['$[0].savedObservedAt','2026-12-05T00:00:00.000Z'],['$[0].groups[0].quantity','invalid'],
    ['$[0].groups[0].quantityUnit','invented_unit']
  ] as const) {
    f.sql.exec('SAVEPOINT damage');
    replace(path,value);
    assert.equal(await readOpenAiCostArchive(f.db,'one',result.archiveId),null);
    f.sql.exec('ROLLBACK TO damage; RELEASE damage');
  }
  f.sql.exec('PRAGMA ignore_check_constraints=ON');
  f.sql.prepare('UPDATE openai_cost_breakdown_archives SET snapshot=snapshot || ? WHERE id=?')
    .run(' '.repeat(128*1024),result.archiveId);
  assert.equal(await readOpenAiCostArchive(f.db,'one',result.archiveId),null);
  f.sql.exec("UPDATE connections SET status='paused' WHERE id='one'");
  assert.deepEqual(await listOpenAiCostArchives(f.db,'one'),[]);
  assert.equal(await readOpenAiCostArchive(f.db,'one',result.archiveId),null);
});
